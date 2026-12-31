import assert from 'node:assert/strict';
import { chmod, readFile, rm, symlink } from 'node:fs/promises';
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
import {
  serveControlRequests,
  unitCoordinationFixture,
} from '../../fixtures/coordination.js';
import { notices, when } from '../../fixtures/coordinator.js';
import { git, identity } from '../../fixtures/git.js';
import {
  answeringHead,
  answeringOpenPulls,
  baseTrackingMerge,
  branches,
  freshMerged,
  idle,
  merge,
  pullRequest,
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

test.for(['expired', 'released'])(
  'the opener of a pr with %s ownership survives intervening work and a restart',
  async (kind, t) => {
    serveControlRequests();
    const f = await unitCoordinationFixture(t.onTestFinished);
    const initial = await f.start();
    const binding = await initial.binding();
    const { conversation } = binding;
    const reference = 'https://github.com/acme/app/pull/39';

    const registration = {
      kind: 'claim',
      openedPr: true,
      input: { reference, summary: 'open the pr' },
    } as const;

    const opened = await callControl(binding, registration);

    if (opened.kind !== 'claimed') assert.fail(JSON.stringify(opened));

    assert.ok(initial.coordination.work.registeredAt(conversation, reference));

    if (kind === 'released') {
      const result = await callControl(binding, {
        kind: 'release',
        claim: opened.claim.id,
      });

      assert.equal(result.kind, 'released');
    }

    await initial.coordinator.close();
    const intervening = await f.start('A', { conversation });

    const work = await intervening.claim(
      kind === 'released' ? reference : 'task:other',
    );

    assert.equal(work.kind, 'claimed');
    await intervening.coordinator.close();
    const current = await f.start('A', { conversation });
    const control = await current.binding();
    const repeated = await callControl(control, registration);
    assert.equal(repeated.kind, 'claimed');

    assert.equal(
      current.coordination.work.registeredAt(conversation, reference),
      undefined,
    );

    const fresh = 'https://github.com/acme/app/pull/40';

    const other = await callControl(control, {
      ...registration,
      input: { reference: fresh, summary: 'open another pr' },
      withClaim: reference,
    });

    assert.equal(other.kind, 'claimed');
    assert.ok(current.coordination.work.registeredAt(conversation, fresh));
  },
);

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

        for (const field of ['id', 'createdAt', 'headRepository'])
          assert.ok(args.at(-1)?.split(',').includes(field));

        return {
          stdout: view({
            id: 'PR_7',
            createdAt: '2002-01-01T00:00:00Z',
            headRepository: { id: 'R_1' },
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

        assert.deepEqual(watch.snapshot?.pullRequest?.creation, {
          repositoryId: 'R_1',
          second: 1_009_843_200,
        });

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

const request = (tip: string, number = 7) => ({
  ...pullRequest(tip),
  number,
  url: 'https://github.test/o/r/pull/' + number,
  nodeId: 'PR_' + number,
});

/** a merged feat/x checked out with no upstream settings and a plan for it. */
async function registered(mode?: 'untracked base' | 'retained head') {
  const retained = mode === 'retained head';
  const state = await baseTrackingMerge();
  const { checkout, other, origin } = state;
  await git(checkout, 'branch', '--unset-upstream');

  if (mode === 'untracked base')
    await git(checkout, 'branch', '--unset-upstream', 'main');

  await merge(other, 'feat/x', retained);
  const plan = join(checkout, 'docs/superpowers/plans/x.md');
  await write(plan, 'git switch -c feat/x\n');

  const gh = retained
    ? answeringOpenPulls(origin, { 'feat/x': 'echo 0' })
    : answeringHead(origin);

  return { ...state, plan, gh };
}

type Registered = Awaited<ReturnType<typeof registered>>;

const attempt = (
  { root, checkout, tip, gh }: Registered,
  progress: MergeCleanup,
  signal?: AbortSignal,
) =>
  withGh(root, gh, () =>
    cleanUpMerge(checkout, request(tip), idle, { progress, signal }),
  );

const settings = (checkout: string) =>
  git(checkout, 'config', '--get-regexp', '^branch\\.feat/x\\.');

async function deferAfterWrite({ root, checkout, tip, gh }: Registered) {
  const progress = opened();
  const busy = async () => progress.upstreamWritten?.state === 'published';

  const result = await withGh(root, gh, () =>
    cleanUpMerge(checkout, request(tip), busy, { progress }),
  );

  assert.equal(result, 'retry');

  assert.equal(
    await git(checkout, 'config', 'branch.feat/x.merge'),
    'refs/heads/feat/x',
  );

  assert.equal(await git(checkout, 'branch', '--show-current'), 'feat/x');
}

async function cleanSibling(
  { root, checkout, other, origin }: Registered,
  number: number,
) {
  const branch = `feat/prune-${number}`;
  await git(checkout, 'switch', '-c', branch, 'main');
  await git(checkout, 'commit', '--allow-empty', '-m', branch);
  const tip = await git(checkout, 'rev-parse', 'HEAD');
  await git(checkout, 'push', '-u', 'origin', branch);
  await merge(other, branch);

  const gh = answeringOpenPulls(origin, { 'feat/x': 'echo 0' }).replace(
    'number=7',
    `number=${number}`,
  );

  const result = await withGh(root, gh, () =>
    cleanUpMerge(checkout, { ...request(tip, number), branch }, idle),
  );

  assert.ok(typeof result === 'object' && result.cleaned);
  assert.ok(!(await branches(checkout)).includes(branch));

  return result.text;
}

async function replaceAtTip({ checkout, tip }: Registered) {
  await git(checkout, 'update-ref', '-d', 'refs/heads/feat/x', tip);

  await gitAt(
    checkout,
    '2000-01-01T00:00:00Z',
    'branch',
    '--no-track',
    'feat/x',
    tip,
  );
}

test('a same-tip replacement keeps the inherited upstream across fresh cleanup and gone sibling pruning', async () => {
  const state = await registered();
  const { checkout, tip, plan } = state;
  await deferAfterWrite(state);
  const before = await settings(checkout);
  await git(checkout, 'switch', 'main');
  await replaceAtTip(state);

  assert.equal(
    await git(
      checkout,
      'for-each-ref',
      '--format=%(upstream:track)',
      'refs/heads/feat/x',
    ),
    '[gone]',
  );

  const result = await attempt(state, {});
  assert.ok(typeof result === 'object' && !result.cleaned);

  assert.match(
    await cleanSibling(state, 8),
    /feat\/x stayed: its branch or remote changed/,
  );

  assert.equal(await git(checkout, 'rev-parse', 'refs/heads/feat/x'), tip);
  assert.equal(await settings(checkout), before);
  assert.equal(await readFile(plan, 'utf8'), 'git switch -c feat/x\n');
});

test('a local upstream after publication keeps the branch with a reason', async () => {
  const state = await registered();
  const { checkout, tip } = state;
  await deferAfterWrite(state);
  await git(checkout, 'branch', '--set-upstream-to=main', 'feat/x');
  const result = await attempt(state, {});
  assert.ok(typeof result === 'object' && !result.cleaned);
  assert.match(result.text, /branch or remote changed/);
  assert.equal(await git(checkout, 'rev-parse', 'feat/x'), tip);
  assert.equal(await git(checkout, 'config', 'branch.feat/x.remote'), '.');
});

test.for(['original', 'replacement'])(
  'a linked checkout publishes during cleanup of the %s branch',
  async (kind) => {
    const state = await registered('untracked base');
    const { checkout, root, origin, tip } = state;
    const peer = join(root, 'peer');
    await git(checkout, 'worktree', 'add', peer, 'main');
    const plan = join(peer, 'docs/superpowers/plans/x.md');
    await write(plan, 'git switch -c feat/x\n');
    const run = commands.runCommand;
    let published: string | undefined;
    let redirected = false;

    vi.spyOn(commands, 'runCommand').mockImplementation(
      async (command, args, options, input) => {
        if (command !== 'git' || options.cwd !== peer)
          return run(command, args, options, input);

        // the first status follows the initial proof lookup.
        if (!published && args.includes('status')) {
          await deferAfterWrite(state);
          published = await settings(checkout);
          await git(checkout, 'switch', '--detach');

          if (kind === 'replacement') await replaceAtTip(state);
        }

        if (kind !== 'original' || !args.includes('--refmap='))
          return run(command, args, options, input);

        const original = await git(peer, 'remote', 'get-url', 'origin');

        const set = (url: string) =>
          git(peer, 'remote', 'set-url', 'origin', url);

        await set(join(root, 'unreachable.git'));
        redirected = true;

        try {
          return await run(command, args, options, input);
        } finally {
          await set(original);
        }
      },
    );

    const result = await attempt({ ...state, checkout: peer }, {});
    assert.ok(published);
    assert.ok(typeof result === 'object');

    if (kind === 'replacement') {
      assert.equal(result.cleaned, false);
      assert.match(result.text, /branch or remote changed/);
      assert.equal(await git(peer, 'rev-parse', 'feat/x'), tip);
      assert.equal(await settings(peer), published);
      assert.equal(await readFile(plan, 'utf8'), 'git switch -c feat/x\n');

      return;
    }

    assert.ok(result.cleaned, result.text);
    assert.ok(redirected);
    assert.deepEqual(await branches(peer), ['main']);

    assert.equal(
      await git(peer, 'rev-parse', 'main'),
      await git(origin, 'rev-parse', 'main'),
    );
  },
);

test('retained pruning leaves the proof for a later cleanup of the recreated head', async () => {
  const state = await registered('retained head');
  const { checkout, tip, plan } = state;
  await deferAfterWrite(state);
  await cleanSibling(state, 8);
  assert.deepEqual(await branches(checkout), ['main']);
  await assert.rejects(settings(checkout), { code: 1 });
  await git(checkout, 'branch', '--track', 'feat/x', 'origin/feat/x');
  const before = await settings(checkout);
  await git(checkout, 'switch', 'feat/x');
  const result = await attempt(state, {});
  assert.ok(typeof result === 'object' && !result.cleaned);
  assert.equal(await git(checkout, 'branch', '--show-current'), 'feat/x');

  assert.match(
    await cleanSibling(state, 9),
    /feat\/x stayed: its branch or remote changed/,
  );

  assert.equal(await git(checkout, 'rev-parse', 'refs/heads/feat/x'), tip);
  assert.equal(await settings(checkout), before);
  assert.equal(await readFile(plan, 'utf8'), 'git switch -c feat/x\n');
});

test('a later merged commit on the same branch has its own eligibility', async () => {
  const state = await registered();
  const { checkout, other, root, gh } = state;
  await deferAfterWrite(state);
  await git(checkout, 'commit', '--allow-empty', '-m', 'successor');
  const next = await git(checkout, 'rev-parse', 'HEAD');
  await git(checkout, 'push', 'origin', 'feat/x');
  await merge(other, 'feat/x');

  const result = await withGh(root, gh, () =>
    cleanUpMerge(checkout, request(next, 8), idle),
  );

  assert.ok(typeof result === 'object' && result.cleaned);
  assert.deepEqual(await branches(checkout), ['main']);
});

test.for(['2001-01-01', '2001-01-02', '2001-01-03'])(
  'a pr merged on %s can clean a head shared with a pr merged on 2001-01-02',
  async (day, t) => {
    t.onTestFinished(() => void vi.unstubAllEnvs());
    vi.stubEnv('GIT_COMMITTER_DATE', '2000-01-01T00:00:00Z');

    const { root, checkout, origin, tip, gh } =
      await registered('retained head');

    const open = answeringOpenPulls(origin, { 'feat/x': 'echo 1' });
    const first = { ...request(tip), mergedAt: '2001-01-02T00:00:00Z' };

    const kept = await withGh(root, open, () =>
      cleanUpMerge(checkout, first, idle, {
        progress: { openedAt: Date.parse('2000-12-31T00:00:00Z') },
      }),
    );

    assert.ok(typeof kept === 'object' && !kept.cleaned);
    assert.match(kept.text, /still heads an open pull request/);

    assert.equal(
      await git(checkout, 'config', 'branch.feat/x.merge'),
      'refs/heads/feat/x',
    );

    await git(checkout, 'push', 'origin', tip + ':refs/heads/release');
    const mergedAt = day + 'T00:00:00Z';
    const pr = { ...request(tip, 8), base: 'release', mergedAt };

    const result = await withGh(root, gh.replace('number=7', 'number=8'), () =>
      cleanUpMerge(checkout, pr, idle),
    );

    assert.ok(typeof result === 'object' && result.cleaned);
    assert.deepEqual(await branches(checkout), ['main', 'release']);
  },
);

test('a failed archive or config rename leaves the prior proof and permits a fresh retry', async () => {
  const state = await registered();
  const { checkout, tip } = state;
  await deferAfterWrite(state);
  const current = () => git(checkout, 'config', '--local', 'witch.mergeproof');
  const prior = await current();
  await git(checkout, 'branch', '--unset-upstream');
  const run = commands.runCommand;
  const occupied = join(state.root, 'occupied');
  await write(occupied, 'occupied');
  let file: string | undefined;

  const stub = vi
    .spyOn(commands, 'runCommand')
    .mockImplementation(async (command, args, options, input) => {
      if (command === process.execPath && args[0] === '-e') {
        if (!file) {
          const proof = JSON.parse(args.at(-1)!) as {
            archive: { file: string };
          };

          file = proof.archive.file;
          await symlink(occupied, file);
        } else {
          const program = args[1]!.replace(
            'fs.renameSync(lock, target)',
            'fs.renameSync(lock, target + "/missing")',
          );

          args = [args[0], program, ...args.slice(2)];
        }
      }

      return run(command, args, options, input);
    });

  const next = () =>
    withGh(state.root, state.gh, () =>
      cleanUpMerge(checkout, request(tip, 8), idle, { progress: opened() }),
    );

  await assert.rejects(next(), /Could not record the merged branch identity/);
  assert.ok(file);
  assert.equal(await readFile(file, 'utf8'), 'occupied');
  await assert.rejects(settings(checkout), { code: 1 });
  await rm(file);
  await write(file, 'occupied');
  await assert.rejects(next(), /Incomplete merged branch history/);
  assert.equal(await readFile(file, 'utf8'), 'occupied');
  await rm(file);
  await assert.rejects(next(), /Could not update Git config/);
  stub.mockRestore();
  assert.equal(await readFile(file, 'utf8'), prior + '\n');
  assert.equal(await current(), prior);
  await assert.rejects(settings(checkout), { code: 1 });
  const done = await next();
  assert.ok(typeof done === 'object' && done.cleaned);
  assert.deepEqual(await branches(checkout), ['main']);
  assert.equal(await readFile(file, 'utf8'), prior + '\n');
});

test.for(['head', 'base'])(
  'fresh cleanup on the %s pins the base despite a whole-URL rewrite',
  async (where) => {
    const state = await registered('untracked base');
    const { root, checkout, origin } = state;
    const transport = join(root, 'transport');

    await write(
      join(root, 'ssh'),
      `#!/bin/sh
echo "$@" >> ${quote(transport)}
case "$*" in
  *evil.test*) exit 1 ;;
  *git-upload-pack*) exec git upload-pack ${quote(origin)} ;;
  *) exit 1 ;;
esac
`,
    );

    await git(
      checkout,
      'config',
      'url.git@evil.test:o/other.git.insteadOf',
      'git@github.test:o/r.git',
    );

    await git(checkout, 'config', 'url.git@github.test:.insteadOf', 'gh:');
    await git(checkout, 'remote', 'set-url', 'origin', 'gh:o/r.git');
    await deferAfterWrite(state);

    if (where === 'base') await git(checkout, 'switch', 'main');

    const result = await withGit(
      root,
      ['--refmap='],
      `const set = url => {
         if (run(['remote', 'set-url', 'origin', url]).status !== 0) process.exit(2);
       };
       set('git@evil.test:o/other.git');
       const fetched = run(args);
       set('gh:o/r.git');
       process.exit(fetched.status ?? 1);`,
      () => attempt(state, {}),
    );

    assert.ok(typeof result === 'object' && result.cleaned);
    const log = await readFile(transport, 'utf8');
    assert.match(log, /git@github\.test .*o\/r\.git/);
    assert.doesNotMatch(log, /evil\.test/);

    assert.equal(
      await git(checkout, 'rev-parse', 'main'),
      await git(origin, 'rev-parse', 'main'),
    );

    assert.deepEqual(await branches(checkout), ['main']);
  },
);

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
    const state = await registered('untracked base');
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
  const state = await registered('untracked base');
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
  const state = await registered('untracked base');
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
  const state = await registered('untracked base');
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
  const progress = opened();
  const [tracked] = (await git(checkout, 'ls-files')).split('\n');

  const result = await withGit(
    join(root, 'editor'),
    ['--untracked-files=no'],
    `require('node:fs').appendFileSync(${JSON.stringify(join(checkout, tracked!))}, 'edited\\n');`,
    () => attempt(state, progress),
  );

  assert.equal(result, 'edited');
  await assert.rejects(settings(checkout), { code: 1 });
  await git(checkout, 'restore', tracked!);
  const retried = await attempt(state, progress);
  assert.ok(typeof retried === 'object' && retried.cleaned);
});

test('the base fetch keeps the named remote transport settings', async () => {
  const state = await registered('untracked base');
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
  assert.match(progress.deferred!, /Git config or merge proof history changed/);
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
  const state = await registered('untracked base');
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
