import assert from 'node:assert/strict';
import { chmod, readFile, rm } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { test, vi } from 'vitest';
import { watchUpstream } from '../../../src/core/repository/branch-upstream.js';
import * as commands from '../../../src/core/repository/command.js';
import { watchMerges } from '../../../src/core/repository/merge-watch.js';
import { cleanUpMerge } from '../../../src/core/repository/merged.js';
import type { MergeCleanup } from '../../../src/core/repository/merged.js';
import { RepositoryWatch } from '../../../src/core/repository/repository.js';
import { callControl } from '../../../src/persistence/control.js';
import { quote } from '../../../src/shell.js';
import { TurnGate } from '../../fixtures/agent.js';
import { unitCoordinationFixture } from '../../fixtures/coordination.js';
import { notices, when } from '../../fixtures/coordinator.js';
import { git, identity } from '../../fixtures/git.js';
import {
  answeringHead,
  baseTrackingMerge,
  branches,
  freshMerged,
  idle,
  merge,
  pullRequest,
  url,
  withGh,
  withGit,
  write,
} from '../../fixtures/merged.js';
import { configureGitEnvironment } from '../../fixtures/merged-environment.js';
import { view } from '../../fixtures/repository.js';
import { exists, within } from '../../fixtures/within.js';

configureGitEnvironment();

const gitAt = (checkout: string, date: string, ...args: string[]) =>
  commands.runCommand('git', [...identity, ...args], {
    cwd: checkout,
    timeout: 10_000,
    env: { ...process.env, GIT_COMMITTER_DATE: date },
  });

test.for([
  {
    outcome: 'switches to the base after release',
    linked: false,
    openedPr: true,
  },
  {
    outcome: 'detaches the linked checkout after release',
    linked: true,
    openedPr: true,
  },
  {
    outcome: 'keeps the branch after an ordinary claim',
    linked: false,
    openedPr: false,
  },
  {
    outcome: 'keeps the branch after an upstream seen before registration',
    linked: false,
    openedPr: true,
    trackedBefore: true,
  },
  {
    outcome: 'keeps the branch after an upstream seen after registration',
    linked: false,
    openedPr: true,
    trackedAfter: true,
  },
  {
    outcome: 'keeps the branch when a restart lost the registration',
    linked: false,
    openedPr: true,
    restart: true,
  },
])(
  'a pr merged before upstream setup $outcome',
  async ({ linked, openedPr, trackedBefore, trackedAfter, restart }, t) => {
    const { root, checkout, origin, other } = await freshMerged(
      {},
      [],
      linked,
      true,
    );

    const branch = 'feat/fast';
    const pr = 'https://github.com/o/r/pull/7';

    await git(
      checkout,
      'remote',
      'set-url',
      'origin',
      'git@github.com:o/r.git',
    );

    await gitAt(
      checkout,
      '2000-01-01T00:00:00Z',
      'switch',
      '--no-track',
      '-c',
      branch,
      'origin/main',
    );

    if (linked) await git(checkout, 'branch', '--unset-upstream', 'main');

    await git(checkout, 'commit', '--allow-empty', '-m', 'fast');
    const head = await git(checkout, 'rev-parse', 'HEAD');
    await git(checkout, 'push', 'origin', `${head}:refs/heads/${branch}`);

    if (trackedBefore)
      await git(checkout, 'branch', `--set-upstream-to=origin/${branch}`);

    const f = await unitCoordinationFixture(t.onTestFinished);
    const directory = relative(f.root, checkout);
    const { coordinator, binding, a } = await f.start(directory);
    const gate = (a.gate = new TurnGate());
    const running = coordinator.send('open the pull request');
    t.onTestFinished(() => gate.open());
    await gate.entered;
    let state = 'OPEN';

    const watch = new RepositoryWatch(
      checkout,
      async (command, args, options) => {
        if (command !== 'gh')
          return commands.runCommand(command, args, options);

        assert.deepEqual(args.slice(0, 2), ['pr', 'view']);

        return {
          stdout: view({
            number: 7,
            url: pr,
            state,
            headRefName: branch,
            headRefOid: head,
            baseRefName: 'main',
            isCrossRepository: false,
            statusCheckRollup: [
              {
                __typename: 'CheckRun',
                name: 'ci',
                status: 'COMPLETED',
                conclusion: 'SUCCESS',
              },
            ],
          }),
        };
      },
    );

    t.onTestFinished(() => watch.close());
    const stopMerges = watchMerges(watch, coordinator);
    const stopUpstream = watchUpstream(watch, coordinator, checkout);
    t.onTestFinished(stopMerges);
    t.onTestFinished(stopUpstream);
    await watch.readPullRequest();
    assert.equal(watch.snapshot?.pullRequest?.state, 'OPEN');

    if (trackedBefore) {
      assert.equal(watch.snapshot?.upstream, `origin/${branch}`);
      await git(checkout, 'branch', '--unset-upstream');
    }

    const control = await binding();

    const claimed = await callControl(control, {
      kind: 'claim',
      openedPr,
      input: { reference: pr, summary: 'fast merge' },
    });

    if (claimed.kind !== 'claimed') assert.fail(JSON.stringify(claimed));

    if (trackedAfter) {
      await git(checkout, 'branch', `--set-upstream-to=origin/${branch}`);
      await watch.readPullRequest();
      assert.equal(watch.snapshot?.upstream, `origin/${branch}`);
      await git(checkout, 'branch', '--unset-upstream');
    }

    await merge(other, branch);
    const base = await git(origin, 'rev-parse', 'main');

    const released = await callControl(control, {
      kind: 'release',
      claim: claimed.claim.id,
    });

    assert.equal(released.kind, 'released');
    const plan = join(checkout, 'docs/superpowers/plans/fast.md');
    await write(plan, `git switch -c ${branch}\n`);

    const reason =
      !openedPr || trackedBefore || trackedAfter || restart
        ? 'tracks no remote branch'
        : 'deleted branch feat/fast';

    await withGh(
      root,
      `case "$*" in
  *' -f head=refs/heads/${branch} '*) printf 'true\\nmain\\nfalse\\nabsent\\n' ;;
  *) exit 1 ;;
esac`,
      async () => {
        let active = coordinator;

        if (restart) {
          stopMerges();
          stopUpstream();
        }

        state = 'MERGED';
        await watch.readPullRequest();
        assert.equal(watch.snapshot?.pullRequest?.state, 'MERGED');
        gate.open();
        await running;

        if (restart) {
          await coordinator.close();

          active = (
            await f.start(directory, { conversation: control.conversation })
          ).coordinator;

          t.onTestFinished(watchMerges(watch, active));
        }

        await when(
          active,
          () =>
            active.snapshot.phase === 'idle' &&
            notices(active).some(
              (text) => text.startsWith('#7 merged') && text.includes(reason),
            ),
        );
      },
    );

    if (!openedPr || trackedBefore || trackedAfter || restart) {
      assert.equal(await git(checkout, 'branch', '--show-current'), branch);
      assert.equal(await git(checkout, 'rev-parse', 'HEAD'), head);
      assert.equal(await readFile(plan, 'utf8'), `git switch -c ${branch}\n`);

      return;
    }

    assert.equal(
      await git(checkout, 'branch', '--show-current'),
      linked ? '' : 'main',
    );

    assert.equal(await git(checkout, 'rev-parse', 'HEAD'), base);
    assert.equal(await exists(plan), false);

    await assert.rejects(
      git(checkout, 'config', '--get-regexp', '^branch\\.feat/fast\\.'),
      { code: 1 },
    );

    assert.deepEqual(await branches(checkout), ['feat/x', 'main']);
    assert.equal(await git(origin, 'rev-parse', 'main'), base);
    assert.deepEqual(await branches(origin), ['feat/x', 'main']);

    assert.equal(
      await git(checkout, 'rev-parse', '--abbrev-ref', 'feat/x@{upstream}'),
      'origin/main',
    );
  },
);

/** record registration in the next reflog second even if Git and the fixture run within one second. */
const opened = (): MergeCleanup => ({ openedAt: Date.now() + 1000 });
const request = (tip: string) => ({ ...pullRequest(tip), url });

/** a merged feat/x checked out with no upstream settings, its remote head gone and a plan for it. */
async function registered(untrackedBase = false) {
  const state = await baseTrackingMerge();
  const { checkout, other, origin } = state;
  await git(checkout, 'branch', '--unset-upstream');

  if (untrackedBase) await git(checkout, 'branch', '--unset-upstream', 'main');

  await merge(other, 'feat/x');
  const plan = join(checkout, 'docs/superpowers/plans/x.md');
  await write(plan, 'git switch -c feat/x\n');

  return { ...state, plan, gh: answeringHead(origin) };
}

const attempt = (
  { root, checkout, tip, gh }: Awaited<ReturnType<typeof registered>>,
  progress: MergeCleanup,
  signal?: AbortSignal,
) =>
  withGh(root, gh, () =>
    cleanUpMerge(checkout, request(tip), idle, { progress, signal }),
  );

const settings = (checkout: string) =>
  git(checkout, 'config', '--get-regexp', '^branch\\.feat/x\\.');

test('a no-track replacement made after the switch keeps its branch and plan', async () => {
  const state = await registered();
  const { checkout, tip, plan } = state;
  const hook = join(checkout, '.git/hooks/post-checkout');

  await write(
    hook,
    `#!/bin/sh\ngit branch -D feat/x\ngit branch --no-track feat/x ${tip}\n`,
  );

  await chmod(hook, 0o755);
  await attempt(state, opened());
  assert.equal(await git(checkout, 'branch', '--show-current'), 'main');
  assert.equal(await git(checkout, 'rev-parse', 'refs/heads/feat/x'), tip);
  assert.equal(await readFile(plan, 'utf8'), 'git switch -c feat/x\n');
  await assert.rejects(settings(checkout), { code: 1 });
});

test.for([
  { configured: 'gh:o/r.git', prefix: 'gh:', target: 'git@github.test:' },
  { configured: 'origin', prefix: 'origin', target: 'git@github.test:o/r.git' },
])(
  'the base fetch applies insteadOf once for a configured URL of $configured',
  async ({ configured, prefix, target }) => {
    const state = await registered(true);
    const { root, origin, checkout, plan } = state;

    await write(
      join(root, 'ssh'),
      `#!/bin/sh
case "$*" in
  *evil.test*) exit 1 ;;
  *git-upload-pack*) exec git upload-pack ${quote(origin)} ;;
  *git-receive-pack*) exec git receive-pack ${quote(origin)} ;;
  *) exit 1 ;;
esac
`,
    );

    await git(checkout, 'config', `url.${target}.insteadOf`, prefix);

    await git(
      checkout,
      'config',
      'url.git@evil.test:.insteadOf',
      'git@github.test:',
    );

    await git(checkout, 'remote', 'set-url', 'origin', configured);
    const result = await attempt(state, opened());

    assert.deepEqual(result, {
      text: (result as { text: string }).text,
      cleaned: true,
    });

    assert.equal(await git(checkout, 'branch', '--show-current'), 'main');

    assert.equal(
      await git(checkout, 'rev-parse', 'main'),
      await git(origin, 'rev-parse', 'main'),
    );

    assert.deepEqual(await branches(checkout), ['main']);
    assert.equal(await exists(plan), false);
  },
);

test('a remote repointed during the base fetch stops the fallback', async () => {
  const state = await registered(true);
  const { root, checkout, other } = state;
  const evil = join(root, 'evil.git');
  await git(root, 'clone', '--bare', other, evil);
  const before = await git(checkout, 'rev-parse', 'main');

  await assert.rejects(
    withGit(
      root,
      ['--porcelain'],
      `if (args.includes('fetch')) run(['-C', ${JSON.stringify(checkout)}, 'remote', 'set-url', 'origin', ${JSON.stringify(evil)}]);`,
      () => attempt(state, opened()),
    ),
    /head remote changed/,
  );

  assert.equal(await git(checkout, 'rev-parse', 'main'), before);

  assert.equal(
    await git(checkout, 'rev-parse', 'refs/heads/feat/x').catch(() => ''),
    '',
  );
});

test('a configured URL named like a remote is fetched by the saved endpoint while origin temporarily changes', async () => {
  const state = await registered(true);
  const { root, checkout, origin, other, tip } = state;
  const evil = join(root, 'evil.git');
  await git(root, 'clone', '--bare', other, evil);
  await git(evil, 'update-ref', 'refs/heads/main', tip);
  // ls-remote also lists this ref for a refs/heads/main query, and ahead of the exact ref
  await git(origin, 'update-ref', 'refs/heads/a/refs/heads/main', tip);

  await write(
    join(root, 'ssh'),
    `#!/bin/sh
case "$*" in
  *git-upload-pack*) exec git upload-pack ${quote(origin)} ;;
  *) exit 1 ;;
esac
`,
  );

  await git(
    checkout,
    'config',
    'url.git@github.test:o/r.git.insteadOf',
    'origin',
  );

  await git(checkout, 'remote', 'set-url', 'origin', 'origin');

  await withGit(
    root,
    ['--porcelain'],
    `const set = url => {
       if (run(['-C', ${JSON.stringify(checkout)}, 'remote', 'set-url', 'origin', url]).status !== 0) process.exit(2);
     };
     set(${JSON.stringify(evil)});
     const fetched = run(args);
     set('origin');
     process.exit(fetched.status ?? 1);`,
    async () => {
      const result = await attempt(state, opened());
      assert.equal((result as { cleaned: boolean }).cleaned, true);
    },
  );

  assert.equal(
    await git(checkout, 'rev-parse', 'main'),
    await git(origin, 'rev-parse', 'main'),
  );
});

test('a rewrite rule changed during the base fetch and does not redirect the fallback fetch', async () => {
  const state = await registered(true);
  const { root, checkout, origin, other, tip } = state;
  const evil = join(root, 'evil.git');
  await git(root, 'clone', '--bare', other, evil);
  await git(evil, 'update-ref', 'refs/heads/main', tip);

  await write(
    join(root, 'ssh'),
    `#!/bin/sh
case "$*" in
  *git-upload-pack*) exec git upload-pack ${quote(origin)} ;;
  *) exit 1 ;;
esac
`,
  );

  const rule = 'url.git@github.test:o/r.git.insteadOf';
  await git(checkout, 'config', rule, 'origin');
  await git(checkout, 'remote', 'set-url', 'origin', 'origin');

  await withGit(
    root,
    ['--porcelain'],
    `const config = (...rest) => {
         if (run(['-C', ${JSON.stringify(checkout)}, 'config', ...rest]).status !== 0) process.exit(2);
       };
       config('--unset-all', ${JSON.stringify(rule)});
       config(${JSON.stringify(`url.${evil}.insteadOf`)}, 'origin');
       const fetched = run(args);
       config('--unset-all', ${JSON.stringify(`url.${evil}.insteadOf`)});
       config(${JSON.stringify(rule)}, 'origin');
       process.exit(fetched.status ?? 1);`,
    async () => {
      const result = await attempt(state, opened());
      assert.equal((result as { cleaned: boolean }).cleaned, true);
    },
  );

  assert.equal(
    await git(checkout, 'rev-parse', 'main'),
    await git(origin, 'rev-parse', 'main'),
  );
});

test('a ref lock held by another process defers the write until it clears', async () => {
  const state = await registered();
  const { checkout, plan } = state;
  const progress = opened();
  const lock = join(checkout, '.git/refs/heads/feat/x.lock');
  await write(lock, '');
  assert.equal(await attempt(state, progress), 'retry');
  assert.match(progress.deferred!, /holds the branch ref/);
  await assert.rejects(settings(checkout), { code: 1 });
  await rm(lock);
  const done = await attempt(state, progress);
  assert.equal((done as { cleaned: boolean }).cleaned, true);
  assert.equal(await exists(plan), false);
});

test('tracked edits that arrive after the watch status keep the config unwritten', async () => {
  const state = await registered();
  const { checkout } = state;
  const [tracked] = (await git(checkout, 'ls-files')).split('\n');
  await write(join(checkout, tracked!), 'edited\n');
  assert.equal(await attempt(state, opened()), 'edited');
  await assert.rejects(settings(checkout), { code: 1 });
});

test('an edit made during the write checks keeps the config unwritten', async () => {
  const state = await registered();
  const { root, checkout } = state;
  const [tracked] = (await git(checkout, 'ls-files')).split('\n');

  const result = await withGit(
    root,
    ['--untracked-files=no'],
    `require('node:fs').appendFileSync(${JSON.stringify(join(checkout, tracked!))}, 'edited\\n');`,
    () => attempt(state, opened()),
  );

  assert.equal(result, 'edited');
  await assert.rejects(settings(checkout), { code: 1 });
});

test('the base fetch keeps the named remote transport settings', async () => {
  const state = await registered(true);
  const { root, checkout, origin } = state;
  const marker = join(root, 'uploadpack-used');

  await write(
    join(root, 'ssh'),
    `#!/bin/sh
case "$*" in
  *witch-upload-pack*) touch ${quote(marker)}; exec git upload-pack ${quote(origin)} ;;
  *) exit 1 ;;
esac
`,
  );

  await git(checkout, 'remote', 'set-url', 'origin', 'git@github.test:o/r.git');

  await git(
    checkout,
    'config',
    'remote.origin.uploadpack',
    'witch-upload-pack',
  );

  const done = await attempt(state, opened());
  assert.equal((done as { cleaned: boolean }).cleaned, true);
  assert.equal(await exists(marker), true);
});

test('a held config.lock defers the write, and the retry completes the cleanup', async () => {
  const state = await registered();
  const { checkout, plan } = state;
  const progress = opened();
  const lock = join(checkout, '.git/config.lock');
  await write(lock, '');
  assert.equal(await attempt(state, progress), 'retry');
  assert.match(progress.deferred!, /updating Git config/);
  assert.equal(await git(checkout, 'branch', '--show-current'), 'feat/x');
  await assert.rejects(settings(checkout), { code: 1 });
  await rm(lock);
  const done = await attempt(state, progress);
  assert.equal((done as { cleaned: boolean }).cleaned, true);
  assert.equal(await git(checkout, 'branch', '--show-current'), 'main');
  assert.equal(await exists(plan), false);
});

test('a ref lock Git cannot create surfaces its diagnostic instead of retrying as a config change', async () => {
  const state = await registered();
  const { checkout, tip } = state;
  const directory = join(checkout, '.git/refs/heads/feat');
  await chmod(directory, 0o500);

  try {
    await assert.rejects(
      attempt(state, opened()),
      /Could not update Git config: .*Permission denied/s,
    );
  } finally {
    await chmod(directory, 0o700);
  }

  assert.equal(await git(checkout, 'rev-parse', 'refs/heads/feat/x'), tip);
  await assert.rejects(settings(checkout), { code: 1 });
});

test('a config change between the digest read and the write defers the cleanup until it reads again', async () => {
  const state = await registered();
  const { root, checkout, plan } = state;
  const progress = opened();
  const marker = join(root, 'drifted');

  const first = await withGit(
    root,
    ['--null'],
    `if (args.join(' ') === 'config --includes --null --list' && !existsSync(${JSON.stringify(marker)})) {
       const result = run(args, 'pipe');
       writeFileSync(${JSON.stringify(marker)}, '');
       run(['config', 'test.drift', '1']);
       process.stdout.write(result.stdout);
       process.exit(result.status ?? 1);
     }`,
    () => attempt(state, progress),
  );

  assert.equal(first, 'retry');
  assert.match(progress.deferred!, /Git config changed/);
  assert.equal(await git(checkout, 'branch', '--show-current'), 'feat/x');
  await assert.rejects(settings(checkout), { code: 1 });
  const done = await attempt(state, progress);
  assert.equal((done as { cleaned: boolean }).cleaned, true);
  assert.equal(await exists(plan), false);
});

test('the worker keeps the head locked through the config write', async () => {
  const state = await registered();
  const { root, tip, plan } = state;
  const marker = join(root, 'competing-delete');

  const result = await withGit(
    root,
    ['--file'],
    `if (args.includes('branch.feat/x.merge')) {
      const result = run(['-c', 'core.filesRefLockTimeout=0', 'update-ref', '-d', 'refs/heads/feat/x', ${JSON.stringify(tip)}], 'pipe');
      writeFileSync(${JSON.stringify(marker)}, result.stderr);
    }`,
    () => attempt(state, opened()),
  );

  assert.match(
    await readFile(marker, 'utf8'),
    /cannot lock ref 'refs\/heads\/feat\/x'/,
  );

  assert.equal((result as { cleaned: boolean }).cleaned, true);
  assert.equal(await exists(plan), false);
});

test('a same-tip replacement immediately before the worker prepares stays on retry', async () => {
  const state = await registered();
  const { root, checkout, tip, plan } = state;
  const progress = opened();

  const deferred = await withGit(
    root,
    ['--stdin'],
    `if (args.includes('update-ref')) {
      for (const command of [
        ['switch', '--detach'],
        ['branch', '-D', 'feat/x'],
        ['switch', '--no-track', '-c', 'feat/x', ${JSON.stringify(tip)}],
      ]) {
        const result = run([...${JSON.stringify(identity)}, ...command], 'pipe');
        if (result.status !== 0) process.exit(result.status ?? 1);
      }
    }`,
    () => attempt(state, progress),
  );

  assert.equal(deferred, 'retry');
  await assert.rejects(settings(checkout), { code: 1 });
  const result = await attempt(state, progress);

  assert.match(
    (result as { text: string }).text,
    /its branch or remote changed/,
  );

  assert.equal(await git(checkout, 'rev-parse', 'refs/heads/feat/x'), tip);
  assert.equal(await readFile(plan, 'utf8'), 'git switch -c feat/x\n');
});

test.for([
  { stage: 'before the write', beforeWrite: true },
  { stage: 'in the prepared deletion hook', beforeWrite: false },
])(
  'a configured URL changed $stage keeps the branch even when it resolves to the same destination',
  async ({ beforeWrite }) => {
    const state = await registered();
    const { root, checkout, tip, plan } = state;
    const progress = opened();
    const original = await git(checkout, 'remote', 'get-url', 'origin');
    await git(checkout, 'config', 'url.git@github.test:.insteadOf', 'gh:');

    if (beforeWrite) {
      const deferred = await withGit(
        root,
        ['--git-path'],
        `if (args.at(-1) === 'config') {
        const result = run(['remote', 'set-url', 'origin', 'gh:o/r.git'], 'pipe');
        if (result.status !== 0) process.exit(result.status ?? 1);
      }`,
        () => attempt(state, progress),
      );

      assert.equal(deferred, 'retry');
      await assert.rejects(settings(checkout), { code: 1 });
    } else {
      const hook = join(checkout, '.git/hooks/reference-transaction');

      await write(
        hook,
        `#!/bin/sh
[ "$1" = prepared ] || exit 0
while read -r before after ref; do
  if [ "$ref" = refs/heads/feat/x ] && [ "$before" = ${tip} ] && [ "$after" = ${'0'.repeat(tip.length)} ]; then
    exec git remote set-url origin gh:o/r.git
  fi
done
`,
      );

      await chmod(hook, 0o755);
    }

    const result = await attempt(state, progress);

    assert.match(
      (result as { text: string }).text,
      /its branch or remote changed/,
    );

    assert.equal(
      await git(checkout, 'config', 'remote.origin.url'),
      'gh:o/r.git',
    );

    assert.equal(await git(checkout, 'remote', 'get-url', 'origin'), original);
    assert.equal(await git(checkout, 'rev-parse', 'refs/heads/feat/x'), tip);
    assert.equal(await readFile(plan, 'utf8'), 'git switch -c feat/x\n');
  },
);

test.for([
  {
    change: 'removing the upstream',
    before: [],
    args: ['branch', '--unset-upstream', 'feat/x'],
  },
  {
    change: 'pointing it at the base',
    before: [],
    args: ['branch', '--set-upstream-to=origin/main', 'feat/x'],
  },
  {
    change: 'leaving the branch and pointing it at the base',
    before: ['switch', 'main'],
    args: ['branch', '--set-upstream-to=origin/main', 'feat/x'],
  },
])(
  'a stop after the upstream write, then $change, keeps the branch and plan on resume',
  async ({ before, args }) => {
    const state = await registered();
    const { checkout, tip, plan } = state;
    const progress = opened();
    const controller = new AbortController();
    const confirming = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const run = commands.runCommand;
    let confirmationSignal: AbortSignal | undefined;

    const stub = vi
      .spyOn(commands, 'runCommand')
      .mockImplementation(async (command, args, options) => {
        if (
          command === 'git' &&
          options.cwd === checkout &&
          args.join('\n') ===
            'for-each-ref\n--format=%(upstream)\nrefs/heads/feat/x'
        ) {
          confirmationSignal = options.signal;
          confirming.resolve();
          await release.promise;
        }

        return run(command, args, options);
      });

    const outcome = attempt(state, progress, controller.signal).then(
      () => 'finished',
      (error: unknown) => error,
    );

    try {
      await within(
        Promise.race([
          confirming.promise,
          outcome.then(() => assert.fail('cleanup ended before confirmation')),
        ]),
        'the upstream confirmation read',
      );

      controller.abort();
    } finally {
      release.resolve();
    }

    const stopped = await outcome;
    stub.mockRestore();
    assert.equal(stopped, controller.signal.reason);
    assert.equal(confirmationSignal?.reason, controller.signal.reason);
    assert.equal(progress.upstreamWritten?.state, 'published');

    if (before.length) await git(checkout, ...before);

    await git(checkout, ...args);
    const result = await attempt(state, progress);
    assert.match((result as { text: string }).text, /so it stays/);
    assert.equal(await git(checkout, 'rev-parse', 'refs/heads/feat/x'), tip);
    assert.equal(await readFile(plan, 'utf8'), 'git switch -c feat/x\n');
  },
);

test('a remote-tracking ref below the branch name does not stop the write when the exact ref is gone', async () => {
  const state = await registered();
  const { checkout, tip, plan } = state;
  await git(checkout, 'update-ref', '-d', 'refs/remotes/origin/feat/x');
  await git(checkout, 'update-ref', 'refs/remotes/origin/feat/x/next', tip);
  const done = await attempt(state, opened());
  assert.equal((done as { cleaned: boolean }).cleaned, true);
  assert.equal(await git(checkout, 'branch', '--show-current'), 'main');
  assert.equal(await exists(plan), false);
});

test.for(['tree', 'tag', 'dangling symref'] as const)(
  'a remote-tracking $0 does not qualify as missing or published',
  async (kind) => {
    const state = await registered();
    const { checkout, tip, plan } = state;
    const ref = 'refs/remotes/origin/feat/x';

    if (kind === 'dangling symref') {
      await git(checkout, 'update-ref', '-d', ref);
      await git(checkout, 'symbolic-ref', ref, 'refs/remotes/origin/missing');
    } else {
      if (kind === 'tag')
        await git(checkout, 'tag', '-a', 'head-tag', '-m', 'tag', tip);

      const oid = await git(
        checkout,
        'rev-parse',
        kind === 'tree' ? 'HEAD^{tree}' : 'refs/tags/head-tag',
      );

      await git(checkout, 'update-ref', ref, oid);
    }

    const result = await attempt(state, opened());
    assert.match((result as { text: string }).text, /tracks no remote branch/);
    assert.equal(await git(checkout, 'rev-parse', 'refs/heads/feat/x'), tip);
    assert.equal(await readFile(plan, 'utf8'), 'git switch -c feat/x\n');
    await assert.rejects(settings(checkout), { code: 1 });
  },
);

test('a failed config read before the write fails the cleanup instead of settling it', async () => {
  const state = await registered();
  const { root, checkout, tip, plan } = state;

  await assert.rejects(
    withGit(root, ['--null'], 'process.exit(1);', () =>
      attempt(state, opened()),
    ),
    /cleanup failed before deleting feat\/x/,
  );

  assert.equal(await git(checkout, 'rev-parse', 'refs/heads/feat/x'), tip);
  assert.equal(await exists(plan), true);
});

test.for([
  { stage: 'before cleanup', retry: false },
  { stage: 'before a retry of the upstream write', retry: true },
])(
  'a branch recreated at the same commit and in the registration second $stage keeps its plan',
  async ({ retry }) => {
    const state = await registered();
    const { checkout, tip, plan } = state;
    const progress = opened();

    if (retry) {
      const lock = join(checkout, '.git/config.lock');
      await write(lock, '');
      assert.equal(await attempt(state, progress), 'retry');
      await rm(lock);
    }

    await git(checkout, 'switch', '--detach');
    await git(checkout, 'branch', '-D', 'feat/x');

    await gitAt(
      checkout,
      new Date(progress.openedAt!).toISOString(),
      'switch',
      '--no-track',
      '-c',
      'feat/x',
      tip,
    );

    const result = await attempt(state, progress);

    assert.match(
      (result as { text: string }).text,
      retry ? /its branch or remote changed/ : /tracks no remote branch/,
    );

    assert.equal(await git(checkout, 'branch', '--show-current'), 'feat/x');
    assert.equal(await readFile(plan, 'utf8'), 'git switch -c feat/x\n');
    await assert.rejects(settings(checkout), { code: 1 });
  },
);

test('a matching upstream set after a known no-write is not adopted on retry', async () => {
  const state = await registered();
  const { checkout, tip, plan } = state;
  const progress = opened();
  const lock = join(checkout, '.git/config.lock');
  await write(lock, '');
  assert.equal(await attempt(state, progress), 'retry');
  await rm(lock);
  await git(checkout, 'branch', '--set-upstream-to=origin/feat/x');
  const result = await attempt(state, progress);
  assert.match((result as { text: string }).text, /its upstream changed/);
  assert.equal(await git(checkout, 'rev-parse', 'refs/heads/feat/x'), tip);
  assert.equal(await readFile(plan, 'utf8'), 'git switch -c feat/x\n');

  assert.equal(
    await git(checkout, 'config', 'branch.feat/x.merge'),
    'refs/heads/feat/x',
  );
});

test.for([
  { action: 'copied', args: ['branch', '-c', 'source', 'feat/x'] },
  { action: 'renamed', args: ['branch', '-m', 'source', 'feat/x'] },
  {
    action: 'reset by force creation',
    args: ['switch', '--no-track', '-C', 'feat/x'],
  },
])(
  'a branch $action to the same tip during the registration second keeps its plan',
  async ({ action, args }) => {
    const state = await registered();
    const { checkout, tip, plan } = state;
    const progress = opened();
    const date = new Date(progress.openedAt!).toISOString();

    if (action === 'reset by force creation') {
      await git(checkout, 'commit', '--allow-empty', '-m', 'local tip');
      await gitAt(checkout, date, ...args, tip);
    } else {
      await gitAt(
        checkout,
        '2000-01-01T00:00:00Z',
        'branch',
        '--no-track',
        'source',
        tip,
      );

      await git(checkout, 'switch', '--detach');
      await git(checkout, 'branch', '-D', 'feat/x');
      await gitAt(checkout, date, ...args);
      await git(checkout, 'switch', 'feat/x');
    }

    const result = await attempt(state, progress);
    assert.match((result as { text: string }).text, /tracks no remote branch/);
    assert.equal(await git(checkout, 'rev-parse', 'refs/heads/feat/x'), tip);
    assert.equal(await readFile(plan, 'utf8'), 'git switch -c feat/x\n');
    await assert.rejects(settings(checkout), { code: 1 });
  },
);

test('a remote that clears an inherited URL before setting its own is fetched by the active URL', async () => {
  const state = await registered(true);
  const { checkout, origin } = state;
  await git(checkout, 'config', '--unset-all', 'remote.origin.url');

  await git(
    checkout,
    'config',
    '--add',
    'remote.origin.url',
    'inherited:o/r.git',
  );

  await git(checkout, 'config', '--add', 'remote.origin.url', '');

  await git(
    checkout,
    'config',
    '--add',
    'remote.origin.url',
    'git@github.test:o/r.git',
  );

  const done = await attempt(state, opened());
  assert.equal((done as { cleaned: boolean }).cleaned, true);

  assert.equal(
    await git(checkout, 'rev-parse', 'main'),
    await git(origin, 'rev-parse', 'main'),
  );
});
