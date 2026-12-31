import assert from 'node:assert/strict';
import {
  mkdir,
  readFile,
  readlink,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { onTestFinished, test, vi } from 'vitest';
import { holdBranchAbsence } from '../../../src/core/repository/branch-hold.js';
import {
  branchExists,
  branchTip,
} from '../../../src/core/repository/branch-refs.js';
import { gitIn, refBusy } from '../../../src/core/repository/checkout-git.js';
import * as commands from '../../../src/core/repository/command.js';
import { RetryHeadLookup } from '../../../src/core/repository/head-retention.js';
import { git, refFormat } from '../../fixtures/git.js';
import {
  configureGitEnvironment,
  execute,
} from '../../fixtures/merged-environment.js';
import { scratch } from '../../fixtures/scratch.js';
import { appears, exists, within, written } from '../../fixtures/within.js';
import { quote } from '../../../src/shell.js';

configureGitEnvironment();

/** a repository with one commit, in `format` when given and supported. */
async function repository(format?: 'files' | 'reftable') {
  if (format) {
    vi.stubEnv('GIT_DEFAULT_REF_FORMAT', format);
    onTestFinished(() => void vi.unstubAllEnvs());
  }

  const root = await scratch('witch-hold-');
  await git(root, 'init');
  await git(root, 'commit', '--allow-empty', '-m', 'base');

  return {
    root,
    tip: await git(root, 'rev-parse', 'HEAD'),
    format: await refFormat(root),
  };
}

/** a write that gives up at once on a held lock, as an ordinary `git branch` would after its short wait. */
const write = (root: string, ...args: string[]) =>
  git(
    root,
    '-c',
    'core.filesRefLockTimeout=0',
    '-c',
    'reftable.lockTimeout=0',
    'update-ref',
    '--no-deref',
    ...args,
  );

/** holds feat/x, checking inside the hold that it can't be created, and returns the work's own result. */
async function blocked(root: string, tip: string) {
  return holdBranchAbsence(gitIn(root), 'feat/x', async (held) => {
    await assert.rejects(write(root, 'refs/heads/feat/x', tip));

    return held.cwd;
  });
}

test('a held branch cannot be created until the hold ends', async () => {
  const { root, tip } = await repository();
  assert.equal(await blocked(root, tip), root);
  await write(root, 'refs/heads/feat/x', tip);
});

for (const [name, setUp] of [
  [
    'a branch',
    (root: string, tip: string) => write(root, 'refs/heads/feat/x', tip),
  ],
  [
    'a dangling symbolic ref',
    (root: string) =>
      git(root, 'symbolic-ref', 'refs/heads/feat/x', 'refs/heads/gone'),
  ],
] as const)
  test(`${name} already at the name is reported present without running the work`, async () => {
    const { root, tip } = await repository();
    await setUp(root, tip);

    assert.equal(
      await holdBranchAbsence(gitIn(root), 'feat/x', () =>
        Promise.reject(new Error('the work ran')),
      ),
      'present',
    );
  });

test('a tag named like the branch ref is not the branch', async () => {
  const { root, tip } = await repository();
  await git(root, 'tag', 'refs/heads/feat/x', tip);
  assert.equal(await blocked(root, tip), root);
});

test('a promised tip counts as present without either branch read fetching it', async () => {
  const { root, tip } = await repository('files');
  const work = await scratch('witch-partial-');
  await git(root, 'config', 'uploadpack.allowFilter', 'true');
  await git(work, 'init');
  await git(work, 'remote', 'add', 'origin', root);
  await git(work, 'config', 'remote.origin.promisor', 'true');
  // update-ref refuses to write a tip that only the promisor has
  await writeFile(join(work, '.git/refs/heads/promised'), `${tip}\n`);
  const local = gitIn(work);
  assert.equal(await branchExists(local, 'promised'), true);
  await assert.rejects(branchTip(local, 'promised'), { code: 128 });

  // the ordinary lookup can fetch the same object
  assert.equal(
    await git(work, 'show-ref', '--verify', '--hash', 'refs/heads/promised'),
    tip,
  );
});

for (const format of ['files', 'reftable'] as const)
  for (const blocker of ['refs/heads/feat', 'refs/heads/feat/x/y'])
    test(`the hold locks and preserves ${blocker} while it blocks feat/x with ${format} refs`, async (t) => {
      const { root, tip, format: actual } = await repository(format);

      if (actual !== format) t.skip('requires reftable support');

      await write(root, blocker, tip);

      assert.equal(
        await holdBranchAbsence(gitIn(root), 'feat/x', async () => {
          await assert.rejects(write(root, '-d', blocker), /lock/);
          await assert.rejects(write(root, 'refs/heads/feat/x', tip));

          return 'held';
        }),
        'held',
      );

      assert.equal(await git(root, 'rev-parse', blocker), tip);
      await write(root, '-d', blocker);
      await write(root, 'refs/heads/feat/x', tip);
    });

test('a symlink parent stays locked even when Git names only the failed directory', async (t) => {
  const { root, tip, format } = await repository('files');

  if (format !== 'files') t.skip('requires loose refs');

  const parent = 'refs/heads/feat';
  const link = join(root, '.git', parent);
  await symlink('refs/heads/main', link);

  assert.equal(
    await holdBranchAbsence(gitIn(root), 'feat/x', async () => {
      await assert.rejects(write(root, '-d', parent), /lock/);

      return 'held';
    }),
    'held',
  );

  assert.equal(await readlink(link), 'refs/heads/main');
  await write(root, '-d', parent);
  await write(root, 'refs/heads/feat/x', tip);
});

test('a case-folded packed child cannot stand in for the exact name’s lock', async (t) => {
  const { root, tip, format } = await repository('files');

  if (format !== 'files') t.skip('requires loose refs');

  const child = 'refs/heads/feat/x/topic';
  await git(root, 'config', 'core.ignoreCase', 'true');

  await git(
    root,
    '-c',
    'core.logAllRefUpdates=false',
    'update-ref',
    child,
    tip,
  );

  await git(root, 'pack-refs', '--all');

  const create = () =>
    git(
      root,
      '-c',
      'core.ignoreCase=false',
      '-c',
      'core.filesRefLockTimeout=0',
      'update-ref',
      'refs/heads/feat/X',
      tip,
    );

  assert.equal(
    await holdBranchAbsence(gitIn(root), 'feat/X', async () => {
      await assert.rejects(create(), /lock/);

      return 'held';
    }),
    'held',
  );

  assert.equal(await git(root, 'rev-parse', child), tip);
  await create();
});

test('a dangling child that disappears before prepare no longer protects the name', async () => {
  const { root, tip } = await repository();
  const child = 'refs/heads/feat/x/y';
  await git(root, 'symbolic-ref', child, 'refs/heads/gone');
  const run = commands.runCommand;
  let attempts = 0;

  vi.spyOn(commands, 'runCommand').mockImplementation(
    async (command, args, options, input) => {
      if (input && ++attempts === 2) await write(root, '-d', child);

      return run(command, args, options, input);
    },
  );

  await assert.rejects(
    holdBranchAbsence(gitIn(root), 'feat/x', async () =>
      assert.fail('the work ran'),
    ),
    RetryHeadLookup,
  );

  await write(root, 'refs/heads/feat/x', tip);
});

test('a packed-refs lock defers a dangling blocker but leaves an ordinary blocker available', async (t) => {
  const { root, tip, format } = await repository('files');

  if (format !== 'files') t.skip('requires loose refs');

  const child = 'refs/heads/feat/x/y';
  await write(root, child, tip);
  await git(root, 'pack-refs', '--all');
  await git(root, 'symbolic-ref', 'refs/heads/other', 'refs/heads/gone');
  await writeFile(join(root, '.git/packed-refs.lock'), '');
  assert.equal(await blocked(root, tip), root);

  await assert.rejects(
    holdBranchAbsence(gitIn(root), 'other/x', async () =>
      assert.fail('the work ran'),
    ),
    RetryHeadLookup,
  );

  assert.equal(await git(root, 'rev-parse', child), tip);

  assert.equal(
    await git(root, 'symbolic-ref', 'refs/heads/other'),
    'refs/heads/gone',
  );
});

/** a files-backend lock at `path` under `.git`, which defers the hold. */
async function locked(path: string) {
  const { root, tip, format } = await repository('files');
  const lock = join(root, '.git', path);
  await mkdir(join(lock, '..'), { recursive: true });
  await writeFile(lock, '');

  return { root, tip, format, lock };
}

test("the branch's own lock defers the hold without running the work", async (t) => {
  const { root, format } = await locked('refs/heads/feat/x.lock');

  if (format !== 'files') t.skip('requires loose refs');

  await assert.rejects(
    holdBranchAbsence(gitIn(root), 'feat/x', () =>
      Promise.reject(new Error('the work ran')),
    ),
    RetryHeadLookup,
  );
});

test('a locked branch ref defers the hold in a checkout whose path holds a newline', async (t) => {
  const { root, format } = await repository('files');

  if (format !== 'files') t.skip('requires loose refs');

  const checkout = join(root, 'line\nbreak');
  await git(root, 'clone', '-q', root, checkout);
  await mkdir(join(checkout, '.git/refs/heads/feat'), { recursive: true });
  await writeFile(join(checkout, '.git/refs/heads/feat/x.lock'), '');

  await assert.rejects(
    holdBranchAbsence(gitIn(checkout), 'feat/x', () =>
      Promise.reject(new Error('the work ran')),
    ),
    RetryHeadLookup,
  );
});

test('a lock error inside the checkout path cannot hide a permission error', () => {
  const path =
    "/tmp/\nexample.lock': File exists.\ncheckout/.git/refs/heads/x.lock";

  const failure = `fatal: prepare: cannot lock ref 'refs/heads/x': Unable to create '${path}': Permission denied\n`;
  assert.equal(refBusy(128, failure), false);
});

test('a preparing hook’s lock error cannot mask reftable contention', () => {
  const hook =
    "fatal: prepare: cannot lock ref 'refs/heads/x': Unable to create '/repo/.git/refs/heads/x.lock': Permission denied\n";

  assert.equal(refBusy(128, hook), false);

  assert.equal(
    refBusy(128, hook + 'fatal: prepare: cannot lock references\n'),
    true,
  );
});

test('the hold runs no reference-transaction hook, from the hooks directory or from config', async () => {
  const { root, tip } = await repository();
  const ran = join(root, 'ran');

  await writeFile(
    join(root, '.git/hooks/reference-transaction'),
    `#!/bin/sh\necho file >> ${quote(ran)}\n`,
    { mode: 0o755 },
  );

  await git(root, 'config', 'hook.audit.event', 'reference-transaction');

  await git(
    root,
    'config',
    'hook.audit.command',
    `echo config >> ${quote(ran)}`,
  );

  assert.equal(
    await holdBranchAbsence(gitIn(root), 'feat/x', async () => 'held'),
    'held',
  );

  assert.equal(await exists(ran), false);
  // both hooks run for an ordinary ref write, the configured one with the phase appended
  await write(root, 'refs/heads/feat/x', tip);
  const log = await readFile(ran, 'utf8');
  assert.match(log, /^file$/m);

  // Git before configured hooks ignores hook.audit.event and has no `hook list`
  const configured = await git(
    root,
    'hook',
    'list',
    'reference-transaction',
  ).catch((error: { code: number }) => {
    if (error.code !== 129) throw error;

    return '';
  });

  if (configured) assert.match(log, /^config prepared$/m);
});

test("config larger than a command's output buffer does not stop the hold", async () => {
  const { root, tip } = await repository();
  const value = 'x'.repeat(1 << 10);

  await writeFile(
    join(root, '.git/config'),
    Array.from(
      { length: 1200 },
      (_, i) => `[unrelated "s${i}"]\n\tvalue = ${value}\n`,
    ).join(''),
    { flag: 'a' },
  );

  assert.equal(await blocked(root, tip), root);
});

/** records the pid of each `update-ref --stdin` the hold starts, which `exec` keeps as Git's own or `holder`'s. */
async function recordingHolder(root: string, holder?: string) {
  const real = (await execute('/usr/bin/which', ['git'])).stdout.trim();
  const bin = join(root, 'bin');
  const pid = join(root, 'holder.pid');
  await mkdir(bin);

  await writeFile(
    join(bin, 'git'),
    `#!/bin/sh\ncase " $* " in *" update-ref --stdin "*) echo $$ > ${quote(pid)} ${holder ? `; exec ${holder}` : ''} ;; esac\nexec ${quote(real)} "$@"\n`,
    { mode: 0o755 },
  );

  vi.stubEnv('PATH', `${bin}:${process.env.PATH}`);
  onTestFinished(() => void vi.unstubAllEnvs());

  return pid;
}

test('a configured lock wait without end still defers the hold', async (t) => {
  const { root, format } = await locked('refs/heads/feat/x.lock');

  if (format !== 'files') t.skip('requires loose refs');

  await git(root, 'config', 'core.filesRefLockTimeout', '-1');

  await assert.rejects(
    holdBranchAbsence(gitIn(root), 'feat/x', () =>
      Promise.reject(new Error('the work ran')),
    ),
    RetryHeadLookup,
  );
});

test('cancelling before Git prepares the hold rejects with the caller’s reason and runs no work', async () => {
  const { root } = await repository();
  // a holder that never prepares, so the abort comes first
  const holder = await recordingHolder(root, 'sleep 60');
  const controller = new AbortController();
  let ran = false;

  const hold = holdBranchAbsence(
    gitIn(root, controller.signal),
    'feat/x',
    async () => void (ran = true),
  );

  await appears(holder);
  controller.abort();
  await assert.rejects(hold, (error) => error === controller.signal.reason);
  assert.equal(ran, false);
});

test('a prepare acknowledgment delivered after timeout admits no work', async () => {
  const { root } = await repository();
  const run = commands.runCommand;
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

  vi.spyOn(commands, 'runCommand').mockImplementation(
    async (command, args, options, input) => {
      if (!input) return run(command, args, options);

      const stdout = new PassThrough();
      const sent = input(new PassThrough(), stdout);
      vi.advanceTimersByTime(60_000);
      assert.ok(options.signal?.aborted);
      stdout.write('prepare: ok\nabort: ok\n');
      await sent;

      throw options.signal.reason;
    },
  );

  const work = vi.fn(async () => 'ran');

  await assert.rejects(
    holdBranchAbsence(gitIn(root), 'feat/x', work),
    /Timed out preparing the branch hold/,
  );

  assert.equal(work.mock.calls.length, 0);
});

test('cancelling during the work stops it, rejects with the caller’s reason and releases the hold', async () => {
  const { root, tip } = await repository();
  const controller = new AbortController();

  const hold = holdBranchAbsence(
    gitIn(root, controller.signal),
    'feat/x',
    async (held) => {
      controller.abort();
      await held('rev-parse', 'HEAD');
    },
  );

  await assert.rejects(hold, (error) => error === controller.signal.reason);
  await write(root, 'refs/heads/feat/x', tip);
});

test('cancelling a stalled release stops the holder with the caller’s reason', async ({
  signal,
}) => {
  const { root } = await repository();
  const controller = new AbortController();
  const releasing = join(root, 'releasing');
  await writeFile(releasing, '');

  const stall = `while read -r line; do
  case "$line" in
    prepare) echo 'prepare: ok' ;;
    abort) echo ready > ${quote(releasing)} ;;
  esac
done`;

  await recordingHolder(root, `sh -c ${quote(stall)}`);

  const hold = holdBranchAbsence(
    gitIn(root, controller.signal),
    'feat/x',
    async () => 'done',
  );

  try {
    await written(
      releasing,
      async () => !!(await readFile(releasing, 'utf8')),
      signal,
    );
  } finally {
    controller.abort();
  }

  await assert.rejects(
    within(hold, 5000, 'stopping the holder'),
    (error) => error === controller.signal.reason,
  );
});

test('the work stops and the hold fails when Git stops holding the branch', async () => {
  const { root } = await repository();
  const holder = await recordingHolder(root);
  let stopped: unknown;

  const hold = holdBranchAbsence(gitIn(root), 'feat/x', async (held) => {
    process.kill(Number(await readFile(holder, 'utf8')), 'SIGKILL');

    await new Promise<void>((resolve) =>
      held.signal!.addEventListener('abort', () => resolve(), { once: true }),
    );

    stopped = held.signal!.reason;
  });

  await assert.rejects(hold, /update-ref --stdin/);
  assert.match(String(stopped), /stopped holding/);
});

for (const [kind, create, remove] of [
  [
    'branch',
    'update-ref refs/heads/feat/x HEAD',
    'update-ref -d refs/heads/feat/x',
  ],
  [
    'dangling symbolic ref',
    'symbolic-ref refs/heads/feat/x refs/heads/gone',
    'symbolic-ref --delete refs/heads/feat/x',
  ],
] as const)
  test(`a ${kind} seen at prepare prevents removal even if gone by the next read`, async () => {
    const { root } = await repository();

    const real = quote(
      (await execute('/usr/bin/which', ['git'])).stdout.trim(),
    );

    const bin = join(root, 'bin');
    const once = quote(join(root, 'once'));
    await mkdir(bin);

    await writeFile(
      join(bin, 'git'),
      `#!/bin/sh
case " $* " in *" update-ref --stdin "*)
  [ -e ${once} ] && exec ${real} "$@"
  touch ${once} || exit 1
  ${real} ${create} || exit 1
  ${real} "$@"
  status=$?
  ${real} ${remove} || exit 1
  exit $status ;;
esac
exec ${real} "$@"
`,
      { mode: 0o755 },
    );

    vi.stubEnv('PATH', `${bin}:${process.env.PATH}`);
    onTestFinished(() => void vi.unstubAllEnvs());

    assert.equal(
      await holdBranchAbsence(gitIn(root), 'feat/x', async () =>
        assert.fail('the work ran'),
      ),
      'present',
    );

    assert.equal(await branchExists(gitIn(root), 'feat/x'), false);
  });

test('an exact ref read finds a decomposed dangling symbolic branch in reftable', async (t) => {
  const { root, format } = await repository('reftable');

  if (format !== 'reftable') t.skip('requires reftable support');

  const name = 'cafe\u0301';
  await git(root, 'config', 'core.precomposeUnicode', 'true');

  await git(
    root,
    '-c',
    'core.precomposeUnicode=false',
    'symbolic-ref',
    `refs/heads/${name}`,
    'refs/heads/gone',
  );

  assert.equal(await branchExists(gitIn(root), name), true);
});

test('exact branch reads preserve decomposed names when Git precomposes arguments', async () => {
  const { root, tip } = await repository();
  const name = 'cafe\u0301';
  await git(root, 'config', 'core.precomposeUnicode', 'true');
  assert.equal(await branchTip(gitIn(root), name), undefined);

  // a loose ref can also resolve under the composed spelling on APFS
  await git(
    root,
    '-c',
    'core.precomposeUnicode=false',
    'update-ref',
    `refs/heads/${name}`,
    tip,
  );

  await git(root, '-c', 'core.precomposeUnicode=false', 'pack-refs', '--all');
  assert.equal(await branchExists(gitIn(root), name), true);
  assert.equal(await branchTip(gitIn(root), name), tip);
});

test('a missing branch reads as absent when a warning precedes Git’s diagnostic', async () => {
  const { root } = await repository();
  const real = (await execute('/usr/bin/which', ['git'])).stdout.trim();
  const bin = join(root, 'bin');
  await mkdir(bin);

  await writeFile(
    join(bin, 'git'),
    `#!/bin/sh\necho 'warning: launcher note' >&2\nexec ${quote(real)} "$@"\n`,
    { mode: 0o755 },
  );

  vi.stubEnv('PATH', `${bin}:${process.env.PATH}`);
  onTestFinished(() => void vi.unstubAllEnvs());
  assert.equal(await branchTip(gitIn(root), 'feat/x'), undefined);
});
