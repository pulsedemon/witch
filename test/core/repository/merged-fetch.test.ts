import assert from 'node:assert/strict';
import { watch } from 'node:fs';
import { chmod, open, readFile, symlink } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { test, vi } from 'vitest';
import { Memory } from '../../../src/memory/memory.js';
import { StateStore } from '../../../src/persistence/store.js';
import { isFetchRefConflict } from '../../../src/core/repository/checkout-git.js';
import * as commands from '../../../src/core/repository/command.js';
import {
  installNotices,
  refreshInstall,
} from '../../../src/core/repository/install-refresh.js';
import { runMergeCleanup } from '../../../src/core/repository/merged.js';
import type { MergeCleanup } from '../../../src/core/repository/merged.js';
import type { PullRequest } from '../../../src/core/repository/pull-requests.js';
import { record } from '../../fixtures/store.js';
import { git } from '../../fixtures/git.js';
import {
  answering,
  answeringHead,
  baseTrackingMerge,
  branches,
  merge,
  merged,
  pullRequest,
  refreshStep,
  url,
  withGh,
  withGit,
  write,
} from '../../fixtures/merged.js';
import {
  configureGitEnvironment,
  execute,
} from '../../fixtures/merged-environment.js';
import { exists, unlessAborted, within } from '../../fixtures/within.js';
import { quote } from '../../../src/shell.js';

configureGitEnvironment();

async function operation(root: string, cwd: string, install?: string) {
  const store = await StateStore.open(join(root, 'state'));
  const memory = new Memory(join(root, 'memory.git'));
  const notices: string[] = [];
  const notice = (text: string) => notices.push(text);
  const installNotice = installNotices(notice);

  return {
    notices,
    run: (
      request: PullRequest,
      progress: MergeCleanup = {},
      signal = new AbortController().signal,
    ) =>
      runMergeCleanup(request, progress, {
        store,
        memory,
        conversation: record('c', cwd),
        install,
        signal,
        notice,
        installNotice,
      }),
  };
}

const mismatch = (ref = 'refs/remotes/origin/main') =>
  `error: cannot lock ref '${ref}': is at ${'a'.repeat(40)} but expected ${'b'.repeat(40)}\n`;

const batchedMismatch = (ref = 'refs/remotes/origin/main') =>
  `error: fetching ref ${ref} failed: incorrect old value provided\n`;

test('a late remote-tracking ref change explains why the upstream write retries', async (t) => {
  vi.stubEnv('GIT_DEFAULT_REF_FORMAT', 'files');
  t.onTestFinished(() => void vi.unstubAllEnvs());
  const { root, checkout, other, origin, tip } = await baseTrackingMerge();
  await git(checkout, 'branch', '--unset-upstream');
  await merge(other, 'feat/x');
  const progress: MergeCleanup = { openedAt: Date.now() + 1000 };
  const cleanup = await operation(root, checkout);
  const config = join(checkout, '.git/config');
  const before = await readFile(config);
  const base = await git(checkout, 'rev-parse', 'main');

  const result = await withGh(root, answeringHead(origin), () =>
    withGit(
      root,
      ['--file'],
      `
      if (args.includes('branch.feat/x.merge')) {
        const moved = run(['update-ref', 'refs/remotes/origin/feat/x', ${JSON.stringify(base)}]);
        if (moved.status !== 0) process.exit(1);
      }
    `,
      () => cleanup.run({ ...pullRequest(tip), url, nodeId: 'PR_7' }, progress),
    ),
  );

  assert.equal(result, 'retry');
  assert.match(progress.deferred!, /remote-tracking ref/);

  assert.equal(
    await git(checkout, 'rev-parse', 'refs/remotes/origin/feat/x'),
    base,
  );

  assert.deepEqual(await readFile(config), before);
});

test.for([
  'archive',
  'ref prepare',
  'ref prepare interrupted',
  'ref release interrupted',
  'config rename',
  'config unlock',
  'missing receipt',
  'missing exit code',
] as const)(
  'interruption after %s preserves the upstream write certainty',
  async (failure) => {
    const { root, checkout, other, origin, tip } = await baseTrackingMerge();
    await git(checkout, 'branch', '--unset-upstream');
    await merge(other, 'feat/x');
    const progress: MergeCleanup = { openedAt: Date.now() + 1000 };
    const cleanup = await operation(root, checkout);
    const controller = new AbortController();
    const config = join(checkout, '.git/config');
    const before = await readFile(config);
    const archive = join(root, 'proof-archive');
    await symlink(config, archive);
    const run = commands.runCommand;

    const renameDenied =
      failure === 'config rename' ||
      failure === 'config unlock' ||
      failure === 'ref release interrupted';

    const prepareDenied = !renameDenied && failure !== 'archive';

    const worker = vi
      .spyOn(commands, 'runCommand')
      .mockImplementation(async (command, args, options, input) => {
        if (
          command !== process.execPath ||
          args[0] !== '-e' ||
          !args[1]?.includes('Branch ref not held:')
        )
          return run(command, args, options, input);

        if (failure === 'archive') {
          const proof = JSON.parse(args.at(-1)!);

          args = [
            ...args.slice(0, -1),
            JSON.stringify({ ...proof, archive: { file: archive } }),
          ];
        } else if (renameDenied) {
          const denied =
            "throw Object.assign(new Error('Permission denied'), { code: 'EACCES' });";

          let program = args[1].replace('fs.renameSync(lock, target);', denied);

          if (failure === 'config unlock')
            program = program.replace(
              'if (!published) fs.unlinkSync(lock);',
              `if (!published) { ${denied} }`,
            );

          if (failure === 'ref release interrupted')
            program = program.replace(
              "if (alive()) child.stdin.end('abort\\n');",
              "if (alive()) child.kill('SIGKILL');",
            );

          args = [args[0], program, ...args.slice(2)];
        } else {
          const prepare =
            "process.stderr.write('Permission denied'); " +
            (failure === 'ref prepare interrupted'
              ? "process.kill(process.pid, 'SIGKILL');"
              : 'process.exitCode = 128;');

          const program = args[1].replace(
            "spawn('git', [...guard.hooks, ...guard.spelling, 'update-ref', '--stdin'], {",
            `spawn(process.execPath, ['-e', ${JSON.stringify(prepare)}], {`,
          );

          args = [args[0], program, ...args.slice(2)];
        }

        try {
          return await run(command, args, options, input);
        } catch (error) {
          assert.ok(
            error instanceof Error &&
              'stderr' in error &&
              typeof error.stderr === 'string',
          );

          assert.match(
            error.stderr,
            prepareDenied
              ? /^Branch ref not held:.*Permission denied/s
              : failure === 'archive'
                ? /^Could not record the merged branch identity:/
                : /^Could not update Git config$/,
          );

          controller.abort();

          if (failure === 'missing receipt')
            throw Object.assign(error, { stdout: '' });

          if (failure === 'missing exit code')
            throw Object.assign(error, { code: undefined });

          throw error;
        }
      });

    const request = { ...pullRequest(tip), url, nodeId: 'PR_7' };

    const result = await withGh(root, answeringHead(origin), () =>
      cleanup.run(request, progress, controller.signal),
    ).finally(() => worker.mockRestore());

    assert.deepEqual(await readFile(config), before);
    assert.equal(await exists(config + '.lock'), failure === 'config unlock');

    if (
      failure === 'config unlock' ||
      failure === 'ref prepare interrupted' ||
      failure === 'ref release interrupted' ||
      failure === 'missing receipt' ||
      failure === 'missing exit code'
    ) {
      assert.equal(result, true);
      assert.match(cleanup.notices.join('\n'), /won't resume/);
    } else {
      assert.equal(result, 'interrupted');
      assert.equal(progress.upstreamWritten?.state, 'declined');

      assert.equal(
        await withGh(root, answeringHead(origin), () =>
          cleanup.run(request, progress),
        ),
        true,
      );

      assert.equal(await git(checkout, 'branch', '--show-current'), 'main');
    }
  },
);

test('a cleanup losing a real fetch race retries after the sibling cleanup and removes both branches and plans', async (t) => {
  const { root, origin, launcher, checkout, other, tip } = await merged(
    {},
    [],
    true,
  );

  const peer = join(root, 'peer');
  await git(launcher, 'worktree', 'add', '-b', 'feat/y', peer, 'main');
  await git(peer, 'commit', '--allow-empty', '-m', 'y');
  const peerTip = await git(peer, 'rev-parse', 'HEAD');
  await git(peer, 'push', '-u', 'origin', 'feat/y');
  const held = await git(launcher, 'rev-parse', 'HEAD');
  const plan = (cwd: string) => join(cwd, 'docs/superpowers/plans/branch.md');
  await write(plan(checkout), 'git switch -c feat/x\n');
  await write(plan(peer), 'git switch -c feat/y\n');
  await merge(other, 'feat/x');
  await merge(other, 'feat/y');
  const expected = await git(origin, 'rev-parse', 'main');
  const entered = join(root, 'entered');
  const release = join(root, 'release');
  await execute('mkfifo', [release]);
  await write(entered, '');
  const ready = Promise.withResolvers<void>();

  const watcher = watch(entered, () => ready.resolve()).on(
    'error',
    ready.reject,
  );

  t.onTestFinished(() => watcher.close());
  const resume = await open(release, 'r+');
  t.onTestFinished(() => resume.close());
  const once = join(root, 'once');
  const output = join(root, 'fetch.json');
  const upload = join(root, 'upload.mjs');

  await write(
    upload,
    `#!${process.execPath}
import { openSync, readSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
const child = spawn('git', ['upload-pack', ...process.argv.slice(2)], { stdio: ['pipe', 'inherit', 'inherit'] });
child.on('exit', (code) => process.exit(code ?? 1));
let held = false;
for await (const bytes of process.stdin) {
  if (!held && bytes.includes('want ')) {
    held = true;
    writeFileSync(${JSON.stringify(entered)}, '1');
    readSync(openSync(${JSON.stringify(release)}, 'r'), Buffer.alloc(1));
  }
  child.stdin.write(bytes);
}
child.stdin.end();
`,
  );

  await chmod(upload, 0o755);
  const first = await operation(root, checkout);
  const second = await operation(root, peer);
  const progress: MergeCleanup = {};
  const controller = new AbortController();

  await withGit(
    root,
    ['fetch'],
    `
if (process.cwd() === ${JSON.stringify(checkout)} && args.includes('fetch') && !existsSync(${JSON.stringify(once)})) {
  writeFileSync(${JSON.stringify(once)}, '');
  const result = run(['-c', 'protocol.version=0', '-c', ${JSON.stringify(`remote.origin.uploadpack=${upload}`)}, ...args], 'pipe');
  writeFileSync(${JSON.stringify(output)}, JSON.stringify({ code: result.status, stderr: result.stderr.toString() }));
  process.stdout.write(result.stdout);
  process.stderr.write(result.stderr);
  process.exit(result.status ?? 1);
}
`,
    async () => {
      const pending = first.run(pullRequest(tip), progress, controller.signal);

      try {
        await within(
          Promise.race([
            ready.promise,
            pending.then(() =>
              assert.fail('the first fetch ended before the peer started'),
            ),
          ]),
          5000,
          'the first fetch asking for its objects',
        );

        assert.equal(
          await second.run({
            ...pullRequest(peerTip),
            number: 8,
            url: 'https://x.test/8',
            branch: 'feat/y',
          }),
          true,
        );

        assert.equal(await git(checkout, 'rev-parse', 'origin/main'), expected);
        await resume.write('1');
        assert.equal(await pending, 'retry');
        assert.deepEqual(first.notices, []);
        assert.equal(await exists(plan(checkout)), true);
        assert.equal(await git(checkout, 'branch', '--show-current'), 'feat/x');

        const failure = JSON.parse(await readFile(output, 'utf8')) as {
          code: number;
          stderr: string;
        };

        assert.equal(failure.code, 1);

        assert.match(
          failure.stderr,
          /cannot lock ref.*is at .*but expected|fetching ref refs\/remotes\/origin\/main failed: incorrect old value provided/,
        );

        assert.equal(await first.run(pullRequest(tip), progress), true);
      } finally {
        // an assertion can fail while the uploader is still waiting for its byte
        await resume.write('1');
        controller.abort();
        await pending.catch(() => {});
      }
    },
  );

  assert.deepEqual(await branches(checkout), ['main']);
  assert.equal(await git(checkout, 'rev-parse', 'HEAD'), expected);
  assert.equal(await git(peer, 'rev-parse', 'HEAD'), expected);
  await assert.rejects(git(checkout, 'symbolic-ref', '-q', 'HEAD'));
  await assert.rejects(git(peer, 'symbolic-ref', '-q', 'HEAD'));
  assert.equal(await git(launcher, 'rev-parse', 'HEAD'), held);
  assert.equal(await exists(plan(checkout)), false);
  assert.equal(await exists(plan(peer)), false);
  assert.equal(first.notices.length, 1);
  assert.equal(second.notices.length, 1);
});

for (const [phase, format, diagnostic] of [
  ['base fetch', 'detailed', mismatch("refs/remotes/origin/it's\u00a0fixed")],
  ['base fetch', 'batched', batchedMismatch()],
  ['retained refresh', 'detailed', mismatch()],
  ['off-branch base fetch', 'detailed', mismatch()],
] as const)
  test(`a ${format} conflict during ${phase} retains completed deletion and finishes on retry`, async () => {
    const { root, origin, checkout, other, tip } = await merged();
    const plan = join(checkout, 'docs/superpowers/plans/x.md');
    await write(plan, 'git switch -c feat/x\n');

    if (phase === 'off-branch base fetch')
      await git(checkout, 'switch', 'main');

    if (phase === 'retained refresh') {
      await git(checkout, 'switch', '-c', 'feat/old', 'main');
      await git(checkout, 'commit', '--allow-empty', '-m', 'old');
      await git(checkout, 'push', '-u', 'origin', 'feat/old');
      await merge(other, 'feat/old', true);
      await git(checkout, 'switch', 'feat/x');
    }

    await merge(other, 'feat/x');
    const expected = await git(origin, 'rev-parse', 'main');
    const once = join(root, 'once');
    const deleted = join(root, 'deleted');
    const hook = join(checkout, '.git/hooks/reference-transaction');

    await write(
      hook,
      `#!/bin/sh
[ "$1" = committed ] || exit 0
while read -r old new ref; do
  case "$new:$ref" in
    ${'0'.repeat(40)}:refs/heads/*) printf '%s\\n' "$ref" >> ${quote(deleted)} ;;
  esac
done
`,
    );

    await chmod(hook, 0o755);
    const operationIn = await operation(root, checkout);
    const progress: MergeCleanup = {};
    const request = { ...pullRequest(tip), url };

    await withGit(
      root,
      ['fetch'],
      `
if (args.includes('fetch') && args.includes('--no-all') === ${phase !== 'retained refresh'} && !args.includes('--prune') && !existsSync(${JSON.stringify(once)})) {
  writeFileSync(${JSON.stringify(once)}, '');
  process.stderr.write(${JSON.stringify(diagnostic)});
  process.exit(1);
}
`,
      () =>
        withGh(root, answering('false\nmain\nfalse\n'), async () => {
          assert.equal(await operationIn.run(request, progress), 'retry');
          assert.deepEqual(progress.deleted, ['feat/x']);
          assert.equal(progress.plans?.done, true);
          assert.equal(await exists(plan), false);
          assert.deepEqual(operationIn.notices, []);
          const removed = progress.deleted;
          const plans = progress.plans;
          assert.equal(await operationIn.run(request, progress), true);
          assert.equal(progress.deleted, removed);
          assert.equal(progress.plans, plans);
        }),
    );

    assert.equal(await git(checkout, 'rev-parse', 'HEAD'), expected);
    assert.deepEqual(await branches(checkout), ['main']);
    assert.equal(operationIn.notices.length, 1);

    assert.deepEqual(
      (await readFile(deleted, 'utf8')).trim().split('\n'),
      phase === 'retained refresh'
        ? ['refs/heads/feat/x', 'refs/heads/feat/old']
        : ['refs/heads/feat/x'],
    );
  });

test('a caller joining a failed fetch recognizes the same retryable ref conflict as its builder', async (t) => {
  const { root, launcher } = await merged({}, [], true);
  const entered = Promise.withResolvers<void>();
  const joined = Promise.withResolvers<void>();

  await withGit(
    root,
    ['fetch'],
    `process.stderr.write(${JSON.stringify(mismatch())}); process.exit(1);`,
    async () => {
      const run = async () => assert.fail('a failed fetch must not start pnpm');

      const builder = refreshInstall(launcher, 'main', run, {
        held: async () => {
          entered.resolve();
          await unlessAborted(joined.promise, t.signal);

          return undefined;
        },
      });

      const failed = assert.rejects(builder, isFetchRefConflict);
      await Promise.race([entered.promise, failed]);
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      syncBuiltinESMExports();

      try {
        const waiter = refreshInstall(launcher, 'main', run, {
          notice: () => joined.resolve(),
        });

        await Promise.all([
          failed.then(() => vi.advanceTimersToNextTimerAsync()),
          assert.rejects(waiter, isFetchRefConflict),
        ]);
      } finally {
        vi.useRealTimers();
        syncBuiltinESMExports();
      }
    },
  );
});

test('an install ref conflict retains cleanup and rebuilds once on retry', async () => {
  const { root, origin, launcher, checkout, other, tip } = await merged(
    {},
    [],
    true,
  );

  await merge(other, 'feat/x');
  const expected = await git(origin, 'rev-parse', 'main');
  const once = join(root, 'once');
  const commands = join(root, 'pnpm-calls');

  await write(
    join(root, 'bin/pnpm'),
    `#!${process.execPath}
require('node:fs').appendFileSync(${JSON.stringify(commands)}, JSON.stringify(process.argv.slice(2)) + '\\n');
`,
  );

  await chmod(join(root, 'bin/pnpm'), 0o755);
  const operationIn = await operation(root, checkout, launcher);
  const progress: MergeCleanup = {};
  const request = pullRequest(tip);

  await withGit(
    root,
    ['fetch'],
    `
if (process.cwd() === ${JSON.stringify(launcher)} && args.includes('fetch') && !existsSync(${JSON.stringify(once)})) {
  writeFileSync(${JSON.stringify(once)}, '');
  process.stderr.write(${JSON.stringify(mismatch())});
  process.exit(1);
}
`,
    async () => {
      assert.equal(await operationIn.run(request, progress), 'retry');
      assert.equal(operationIn.notices.length, 1);
      assert.deepEqual(progress.deleted, ['feat/x']);
      assert.ok(progress.result);
      assert.ok(progress.install);
      assert.equal(progress.install.result, undefined);
      assert.equal(await exists(commands), false);
      const completed = progress.result;
      assert.equal(await operationIn.run(request, progress), true);
      assert.equal(progress.result, completed);
    },
  );

  assert.equal(await git(launcher, 'rev-parse', 'HEAD'), expected);
  assert.equal(operationIn.notices.length, 2);
  assert.match(operationIn.notices[1]!, /^Rebuilt Witch at /);

  assert.deepEqual(
    (await readFile(commands, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => refreshStep(JSON.parse(line) as string[])),
    ['install', 'build'],
  );
});

for (const [name, code, stderr] of [
  ['wrong exit status', 128, mismatch()],
  [
    'a lock file collision',
    1,
    "error: cannot lock ref 'refs/remotes/origin/main': File exists\n",
  ],
  ['a local head mismatch', 1, mismatch('refs/heads/main')],
  ['a batched local head mismatch', 1, batchedMismatch('refs/heads/main')],
  ['a mixed fatal failure', 1, `${mismatch()}fatal: transport failed\n`],
  ['a mixed remote failure', 1, `${mismatch()}remote: error: rejected\n`],
] as const)
  test(`${name} remains a terminal cleanup failure with its diagnostic`, async () => {
    const { root, checkout, other, tip } = await merged();
    await merge(other, 'feat/x');
    const operationIn = await operation(root, checkout);

    await withGit(
      root,
      ['fetch'],
      `
if (args.includes('fetch')) {
  process.stderr.write(${JSON.stringify(stderr)});
  process.exit(${code});
}
`,
      () =>
        assert.rejects(operationIn.run(pullRequest(tip)), (error: unknown) => {
          assert.ok(error instanceof Error);
          assert.ok(error.message.includes(stderr.trim()));

          return true;
        }),
    );

    assert.equal(operationIn.notices.length, 1);
    assert.ok(operationIn.notices[0]!.includes(stderr.trim()));
    assert.deepEqual(await branches(checkout), ['feat/x', 'main']);
  });
