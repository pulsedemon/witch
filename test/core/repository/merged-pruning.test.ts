import assert from 'node:assert/strict';
import type { ChildProcess } from 'node:child_process';
import { subscribe, unsubscribe } from 'node:diagnostics_channel';
import { once } from 'node:events';
import { chmod, readFile, readlink, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test, vi } from 'vitest';
import type { TestContext } from 'vitest';
import { quote } from '../../../src/shell.js';
import * as operations from '../../../src/core/repository/branch-operations.js';
import { gitIn } from '../../../src/core/repository/checkout-git.js';
import * as commands from '../../../src/core/repository/command.js';
import { cleanUpMerge } from '../../../src/core/repository/merged.js';
import type { MergeCleanup } from '../../../src/core/repository/merged.js';
import {
  reconcilePruning,
  recordPruned,
} from '../../../src/core/repository/merged-pruning.js';
import { git } from '../../fixtures/git.js';
import { configureGitEnvironment } from '../../fixtures/merged-environment.js';
import {
  answering,
  branches,
  freshMerged,
  idle,
  merge,
  merged,
  pullRequest,
  url,
  withGh,
  withGit,
} from '../../fixtures/merged.js';
import { written } from '../../fixtures/within.js';

configureGitEnvironment();
const name = 'feat/old';

async function deletedSibling(branch = name, fixture = merged) {
  const { root, checkout } = await fixture();
  await git(checkout, 'switch', 'main');
  await git(checkout, 'branch', branch, 'main');
  await git(checkout, 'config', `branch.${branch}.remote`, 'origin');

  await git(
    checkout,
    'config',
    `branch.${branch}.merge`,
    `refs/heads/${branch}`,
  );

  await git(checkout, 'update-ref', '-d', `refs/heads/${branch}`);

  const progress: MergeCleanup = {
    deleted: [],
    failures: [],
    configured: [],
    pruned: [],
    pruning: { name: branch, retained: false },
  };

  return { root, checkout, progress };
}

function beforeConfigRemoval(probe: () => Promise<void>) {
  const run = commands.runCommand;

  vi.spyOn(commands, 'runCommand').mockImplementation(
    async (command, args, options, input) => {
      if (args[1] === '--remove-section') await probe();

      return run(command, args, options, input);
    },
  );
}

/** stops the Git process holding the branch ref and waits for it to close. */
function refHolder(t: TestContext, checkout: string) {
  let holder: ChildProcess | undefined;

  const observe = (event: unknown) => {
    const { process: child, options } = event as {
      process: ChildProcess;
      options: { cwd?: string };
    };

    if (options.cwd === checkout && child.spawnargs.includes('update-ref'))
      holder = child;
  };

  const channel = 'tracing:child_process.spawn:start';
  subscribe(channel, observe);

  t.onTestFinished(() => {
    unsubscribe(channel, observe);
  });

  return async () => {
    assert.ok(holder);
    const closed = once(holder, 'close');
    assert.ok(holder.kill('SIGTERM'));
    await closed;
  };
}

for (const resume of [false, true])
  test(`a replacement keeps its tracking when the ref holder exits during the worktree check ${resume ? 'on resume' : 'after deletion'}`, async (t) => {
    const { checkout, progress } = await deletedSibling();
    const real = gitIn(checkout, new AbortController().signal);
    const loseHold = refHolder(t, checkout);
    const check = operations.worktreeNames;

    vi.spyOn(operations, 'worktreeNames').mockImplementationOnce(
      async (...args) => {
        const occupied = await check(...args);
        await loseHold();
        await git(checkout, 'branch', '--track', name, 'main');

        return occupied;
      },
    );

    if (resume) await reconcilePruning(real, progress, 'resume');
    else await recordPruned(real, progress);

    assert.equal(
      await real('rev-parse', name),
      await real('rev-parse', 'main'),
    );

    assert.equal(
      await real('rev-parse', '--symbolic-full-name', name + '@{upstream}'),
      'refs/heads/main',
    );

    assert.deepEqual(progress.failures, [
      'branch feat/old was recreated, so config cleanup skipped it',
    ]);

    assert.deepEqual(progress.pruned, [name]);
    assert.equal(progress.pruning, undefined);
  });

test('a config removal already running when the ref hold is lost finishes and is not reported as left', async (t) => {
  const { root, checkout, progress } = await deletedSibling();
  const real = gitIn(checkout);
  const loseHold = refHolder(t, checkout);
  const marker = join(root, 'writing');
  const resume = join(root, 'resume');
  await writeFile(marker, '');

  await withGit(
    root,
    ['--remove-section'],
    `
writeFileSync(${JSON.stringify(marker)}, 'ready');
while (!existsSync(${JSON.stringify(resume)}))
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
`,
    async () => {
      const removal = recordPruned(real, progress);

      try {
        await written(
          marker,
          async () => (await readFile(marker, 'utf8')) === 'ready',
          t.signal,
        );

        await loseHold();
      } finally {
        await writeFile(resume, '');
        await removal;
      }
    },
  );

  await assert.rejects(real('config', `branch.${name}.merge`), { code: 1 });
  await real('config', 'witch.probe', 'written');
  assert.deepEqual(progress.configured, []);
  assert.equal(progress.failures!.length, 1);

  assert.match(
    progress.failures![0]!,
    /^could not confirm release of the ref lock for feat\/old/,
  );

  assert.deepEqual(progress.pruned, [name]);
  assert.equal(progress.pruning, undefined);
});

test('a config writer stopped by cancellation releases config.lock', async (t) => {
  const { root, checkout, progress } = await deletedSibling();
  const controller = new AbortController();
  const marker = join(root, 'writing');
  await writeFile(marker, '');

  // like Git, the writer removes its lock on SIGTERM
  await withGit(
    root,
    ['--remove-section'],
    `
const lock = ${JSON.stringify(join(checkout, '.git/config.lock'))};
writeFileSync(lock, '', { flag: 'wx' });
process.once('SIGTERM', () => {
  require('node:fs').rmSync(lock);
  process.exit(143);
});
writeFileSync(${JSON.stringify(marker)}, 'ready');
setInterval(() => {}, 1000);
return;
`,
    async () => {
      const removal = recordPruned(
        gitIn(checkout, controller.signal),
        progress,
      );

      try {
        await written(
          marker,
          async () => (await readFile(marker, 'utf8')) === 'ready',
          t.signal,
        );
      } finally {
        controller.abort();

        await assert.rejects(
          removal,
          (error: unknown) => error === controller.signal.reason,
        );
      }
    },
  );

  assert.ok(progress.pruning);
  await reconcilePruning(gitIn(checkout), progress, 'resume');

  await assert.rejects(git(checkout, 'config', `branch.${name}.merge`), {
    code: 1,
  });

  assert.deepEqual(progress.failures, []);
  assert.deepEqual(progress.configured, []);
  assert.deepEqual(progress.pruned, [name]);
});

for (const resume of [false, true])
  test(`a sibling recreated after the config read keeps its new tracking ${resume ? 'on resume' : 'after deletion'}`, async () => {
    const { checkout, progress } = await deletedSibling();
    const real = gitIn(checkout);

    const recreating = Object.assign(async (...args: string[]) => {
      const result = await real(...args);

      if (args[1] === '--get-regexp') {
        await git(checkout, 'branch', '--track', name, 'feat/x');

        if (resume) await git(checkout, 'pack-refs', '--all');
      }

      return result;
    }, real);

    if (resume) await reconcilePruning(recreating, progress, 'resume');
    else await recordPruned(recreating, progress);

    assert.equal(
      await real('rev-parse', name),
      await real('rev-parse', 'feat/x'),
    );

    assert.equal(await real('config', `branch.${name}.remote`), '.');

    assert.equal(
      await real('config', `branch.${name}.merge`),
      'refs/heads/feat/x',
    );

    assert.deepEqual(progress.configured, []);

    assert.deepEqual(progress.failures, [
      'branch feat/old was recreated, so config cleanup skipped it',
    ]);

    assert.deepEqual(progress.pruned, [name]);
    assert.equal(progress.pruning, undefined);
  });

test('interruption records the deletion despite a shadowing tag and leaves config cleanup for resume', async () => {
  const { checkout, progress } = await deletedSibling();
  const real = gitIn(checkout);
  await git(checkout, 'tag', `refs/heads/${name}`, 'main');
  await reconcilePruning(real, progress, 'interrupt');
  assert.deepEqual(progress.deleted, [name]);
  assert.ok(progress.pruning);

  assert.equal(
    await real('config', `branch.${name}.merge`),
    'refs/heads/feat/old',
  );

  await reconcilePruning(real, progress, 'resume');
  await assert.rejects(real('config', `branch.${name}.merge`), { code: 1 });
  assert.deepEqual(progress.deleted, [name]);
  assert.deepEqual(progress.pruned, [name]);
  assert.deepEqual(progress.failures, []);
  assert.equal(progress.pruning, undefined);
});

test('resume reports recreation after interruption confirmed the deletion', async () => {
  const { checkout, progress } = await deletedSibling();
  const real = gitIn(checkout);
  await reconcilePruning(real, progress, 'interrupt');
  await git(checkout, 'branch', '--track', name, 'feat/x');
  await reconcilePruning(real, progress, 'resume');
  assert.deepEqual(progress.deleted, [name]);

  assert.deepEqual(progress.failures, [
    'branch feat/old was recreated, so config cleanup skipped it',
  ]);

  assert.equal(
    await real('config', `branch.${name}.merge`),
    'refs/heads/feat/x',
  );

  assert.deepEqual(progress.pruned, [name]);
  assert.equal(progress.pruning, undefined);
});

test('resuming skips a replacement without claiming it has tracking', async () => {
  const { checkout, progress } = await deletedSibling();
  await git(checkout, 'config', '--remove-section', `branch.${name}`);
  await git(checkout, 'branch', '--no-track', name, 'main');
  await reconcilePruning(gitIn(checkout), progress, 'resume');

  assert.deepEqual(progress.failures, [
    'branch feat/old exists after interruption, so pruning skipped it',
  ]);

  assert.deepEqual(progress.pruned, [name]);
  assert.deepEqual(progress.deleted, []);
});

test('unrelated config larger than the buffer does not prevent cleanup with an included hook', async () => {
  const { root, checkout, progress } = await deletedSibling();
  const extra = join(root, 'extra');

  await writeFile(
    extra,
    `[other]\nsetting = ${'v'.repeat(1 << 20)}\n[hook "veto"]\nevent = reference-transaction\ncommand = false\n`,
  );

  await git(checkout, 'config', 'include.path', extra);
  await recordPruned(gitIn(checkout, new AbortController().signal), progress);

  await assert.rejects(git(checkout, 'config', `branch.${name}.merge`), {
    code: 1,
  });

  assert.deepEqual(progress.configured, []);
});

test('a hook configured at Git startup cannot run during the config hold', async (t) => {
  const { root, checkout, progress } = await deletedSibling();
  const marker = join(root, 'ran');

  const listed = await git(
    checkout,
    '-c',
    'hook.probe.event=reference-transaction',
    '-c',
    'hook.probe.command=false',
    'hook',
    'list',
    'reference-transaction',
  ).catch((error: { code: number }) => {
    if (error.code !== 129) throw error;

    return '';
  });

  if (!listed) t.skip('requires configured hooks');

  await withGit(
    root,
    ['update-ref'],
    `
if (run(['config', 'hook.veto.event', 'reference-transaction'], 'pipe').status !== 0 ||
    run(['config', 'hook.veto.command', ${JSON.stringify(`echo ran >${quote(marker)} && false`)}], 'pipe').status !== 0)
  process.exit(1);
`,
    () => recordPruned(gitIn(checkout), progress),
  );

  await assert.rejects(readFile(marker), { code: 'ENOENT' });

  await assert.rejects(git(checkout, 'config', `branch.${name}.merge`), {
    code: 1,
  });

  await assert.rejects(
    git(checkout, 'branch', name, 'main'),
    /reference-transaction/,
  );

  assert.equal(await readFile(marker, 'utf8'), 'ran\n');
});

test.for(['config removal', 'a worktree veto'])(
  'Escape interrupts a stalled release after %s',
  async (scenario, t) => {
    const { root, checkout, progress } = await deletedSibling();
    const orphan = scenario === 'a worktree veto';

    if (orphan) await git(checkout, 'switch', '--orphan', name);

    const marker = join(root, 'releasing');
    await writeFile(marker, '');
    const controller = new AbortController();

    await withGit(
      root,
      ['update-ref'],
      `
if (run(args).status !== 0) process.exit(1);
writeFileSync(${JSON.stringify(marker)}, 'ready');
Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
`,
      async () => {
        const removal = recordPruned(
          gitIn(checkout, controller.signal),
          progress,
        );

        try {
          await written(
            marker,
            async () => (await readFile(marker, 'utf8')) === 'ready',
            t.signal,
          );
        } finally {
          controller.abort();

          await assert.rejects(
            removal,
            (error: unknown) => error === controller.signal.reason,
          );
        }
      },
    );

    const tracking = () => git(checkout, 'config', `branch.${name}.merge`);
    assert.deepEqual(progress.failures, []);
    assert.ok(progress.pruning);

    if (orphan) {
      assert.equal(await tracking(), 'refs/heads/feat/old');
      await git(checkout, 'switch', 'main');
    } else await assert.rejects(tracking(), { code: 1 });

    await reconcilePruning(gitIn(checkout), progress, 'resume');
    await assert.rejects(tracking(), { code: 1 });
    assert.deepEqual(progress.pruned, [name]);
    assert.deepEqual(progress.failures, []);
  },
);

test('a late ref transaction failure does not undo the recorded config removal', async () => {
  const { root, checkout, progress } = await deletedSibling();

  await withGit(root, ['update-ref'], 'run(args); process.exit(23);', () =>
    recordPruned(gitIn(checkout), progress),
  );

  await assert.rejects(git(checkout, 'config', `branch.${name}.merge`), {
    code: 1,
  });

  assert.deepEqual(progress.configured, []);
  assert.equal(progress.failures!.length, 1);

  assert.match(
    progress.failures![0]!,
    /could not confirm release of the ref lock for feat\/old/,
  );

  assert.deepEqual(progress.pruned, [name]);
});

for (const failed of [false, true])
  test(`directory cleanup reports its own error after Git ${failed ? 'fails' : 'succeeds'}`, async (t) => {
    const { root, checkout, progress } = await deletedSibling();
    const marker = join(root, 'hold-directory');

    await withGit(
      root,
      ['update-ref'],
      `
if (run(args).status !== 0) process.exit(1);
const directory = args.find(arg => arg.startsWith('--git-dir=')).slice('--git-dir='.length);
writeFileSync(${JSON.stringify(marker)}, directory);
require('node:fs').chmodSync(directory, 0o500);
process.exit(${failed ? 23 : 0});
`,
      () => recordPruned(gitIn(checkout), progress),
    );

    const directory = await readFile(marker, 'utf8');
    t.onTestFinished(() => chmod(directory, 0o700));
    const failures = progress.failures!;
    assert.equal(failures.length, failed ? 2 : 1);

    assert.ok(
      failures.some((message) =>
        message.includes(
          `could not remove temporary Git directory ${directory}`,
        ),
      ),
    );

    assert.equal(
      failures.some((message) => message.includes('could not confirm release')),
      failed,
    );

    await assert.rejects(git(checkout, 'config', `branch.${name}.merge`), {
      code: 1,
    });
  });

test('resuming a pending deletion skips even a same-tip replacement eligible for retained pruning', async () => {
  const { root, checkout, other, tip } = await merged();
  await merge(other, 'feat/x');
  const progress: MergeCleanup = {};

  const clean = () =>
    cleanUpMerge(checkout, { ...pullRequest(tip), url }, idle, { progress });

  await withGh(root, answering('false\nmain\nfalse\n'), async () => {
    await clean();
    const head = await git(checkout, 'rev-parse', 'main');

    for (const branch of [name, 'feat/control']) {
      await git(checkout, 'branch', branch, 'main');
      await git(checkout, 'push', '-u', 'origin', branch);
    }

    // Git committed the deletion before cleanup recorded its result.
    delete progress.result;
    progress.pruning = { name, retained: true };
    await git(checkout, 'update-ref', '-d', `refs/heads/${name}`);
    await git(checkout, 'branch', '--track', name, `origin/${name}`);
    const result = await clean();
    assert.ok(typeof result === 'object' && result.cleaned);
    assert.match(result.text, /branch feat\/old exists after interruption/);
    assert.deepEqual(progress.deleted, ['feat/x', 'feat/control']);
    assert.deepEqual(await branches(checkout), [name, 'main']);
    assert.equal(await git(checkout, 'rev-parse', name), head);

    assert.equal(
      await git(
        checkout,
        'rev-parse',
        '--symbolic-full-name',
        name + '@{upstream}',
      ),
      'refs/remotes/origin/feat/old',
    );
  });
});

for (const { cancel, reftable } of [
  { cancel: false, reftable: false },
  { cancel: true, reftable: false },
  { cancel: true, reftable: true },
])
  test(`${reftable ? 'reftable' : 'files'} keeps the ref locked until config removal ${cancel ? 'stops on cancellation' : 'finishes'}`, async (t) => {
    if (reftable) {
      vi.stubEnv('GIT_DEFAULT_REF_FORMAT', 'reftable');

      t.onTestFinished(() => {
        vi.unstubAllEnvs();
      });
    }

    const { checkout, progress } = await deletedSibling(
      name,
      reftable ? freshMerged : merged,
    );

    if (
      reftable &&
      (await git(checkout, 'rev-parse', '--show-ref-format')) !== 'reftable'
    )
      t.skip('requires reftable support');

    await git(
      checkout,
      'config',
      reftable ? 'reftable.lockTimeout' : 'core.filesRefLockTimeout',
      '0',
    );

    const controller = new AbortController();
    const real = gitIn(checkout, controller.signal);
    const create = () => git(checkout, 'branch', '--track', name, 'feat/x');
    let blocked = false;

    beforeConfigRemoval(async () => {
      if (cancel) controller.abort();

      await assert.rejects(
        create(),
        reftable ? /cannot lock references/ : /cannot lock ref/,
      );

      blocked = true;
    });

    const removal = recordPruned(real, progress);

    if (cancel) {
      await assert.rejects(
        removal,
        (error: unknown) => error === controller.signal.reason,
      );

      assert.equal(
        await git(checkout, 'config', `branch.${name}.merge`),
        'refs/heads/feat/old',
      );

      await reconcilePruning(gitIn(checkout), progress, 'resume');
    } else await removal;

    assert.ok(blocked);

    await assert.rejects(git(checkout, 'config', `branch.${name}.merge`), {
      code: 1,
    });

    await create();
  });

for (const [parent, child] of [
  [name, 'feat/old/topic'],
  [name, 'feat/OLD/topic'],
  ['feat/test', 'feat/teſt/topic'],
] as const)
  test(`pruning removes stale config alongside ${child}`, async () => {
    const { checkout, progress } = await deletedSibling(parent);
    const real = gitIn(checkout);
    await git(checkout, 'branch', child, 'main');
    await recordPruned(real, progress);

    assert.equal(
      await real('rev-parse', child),
      await real('rev-parse', 'main'),
    );

    await assert.rejects(real('config', `branch.${parent}.merge`), { code: 1 });
  });

test('a symlink under a differently cased directory survives stale config removal', async () => {
  const { checkout, progress } = await deletedSibling();
  const child = 'refs/heads/feat/OLD/topic';

  await git(
    checkout,
    '-c',
    'core.preferSymlinkRefs=true',
    'symbolic-ref',
    child,
    'refs/heads/main',
  );

  await recordPruned(gitIn(checkout), progress);

  assert.equal(
    await readlink(join(checkout, '.git', child)),
    'refs/heads/main',
  );

  await assert.rejects(git(checkout, 'config', `branch.${name}.merge`), {
    code: 1,
  });
});

test('a hold recreates a shared ref directory with group write access', async () => {
  const { root, checkout, progress } = await deletedSibling('gone/old');
  const directory = join(checkout, '.git/refs/heads/gone');
  await assert.rejects(stat(directory), { code: 'ENOENT' });
  await git(checkout, 'config', 'core.sharedRepository', 'group');
  const real = gitIn(checkout);
  let mode: number | undefined;

  beforeConfigRemoval(async () => {
    mode = (await stat(directory)).mode;
  });

  await withGit(root, ['update-ref'], 'process.umask(0o022);', () =>
    recordPruned(real, progress),
  );

  assert.ok(mode && mode & 0o020);
  await assert.rejects(real('config', 'branch.gone/old.merge'), { code: 1 });
});

test('descendants larger than the command buffer do not prevent stale config removal', async () => {
  const { checkout, progress } = await deletedSibling();
  const head = await git(checkout, 'rev-parse', 'main');
  const prefix = `refs/heads/${name}/${'x'.repeat(160)}`;

  const packed = Array.from(
    { length: 6000 },
    (_, i) => `${head} ${prefix}${String(i).padStart(4, '0')}\n`,
  );

  await writeFile(join(checkout, '.git/packed-refs'), packed.join(''));
  await recordPruned(gitIn(checkout, new AbortController().signal), progress);

  await assert.rejects(git(checkout, 'config', `branch.${name}.merge`), {
    code: 1,
  });

  assert.equal(await git(checkout, 'rev-parse', prefix + '5999'), head);
});

test('a folded packed conflict still locks the missing branch during removal', async () => {
  const parent = 'feat/OLD';
  const child = 'feat/old/topic';
  const { checkout, progress } = await deletedSibling(parent);
  const real = gitIn(checkout);
  await git(checkout, 'config', 'core.ignoreCase', 'true');
  await git(checkout, 'config', 'core.filesRefLockTimeout', '0');

  await git(
    checkout,
    '-c',
    'core.logAllRefUpdates=false',
    'branch',
    child,
    'main',
  );

  await git(checkout, 'pack-refs', '--all');

  const create = () =>
    git(checkout, '-c', 'core.ignoreCase=false', 'branch', parent, 'main');

  let blocked = false;

  beforeConfigRemoval(async () => {
    await assert.rejects(create(), /refs\/heads\/feat\/OLD\.lock/);
    blocked = true;
  });

  await recordPruned(real, progress);
  assert.ok(blocked);
  await assert.rejects(real('config', `branch.${parent}.merge`), { code: 1 });
  assert.equal(await real('rev-parse', child), await real('rev-parse', 'main'));
  await create();
});

test('a packed descendant with Unicode whitespace still allows stale config removal', async () => {
  const { checkout, progress } = await deletedSibling();
  const child = "feat/old/topic\u00a0na'me";
  await git(checkout, 'branch', child, 'main');
  await git(checkout, 'pack-refs', '--all');
  await recordPruned(gitIn(checkout), progress);

  assert.equal(
    await git(checkout, 'rev-parse', child),
    await git(checkout, 'rev-parse', 'main'),
  );

  await assert.rejects(git(checkout, 'config', `branch.${name}.merge`), {
    code: 1,
  });
});

for (const blocker of ['refs/heads/prune', 'refs/heads/prune/old/topic'])
  test(`pruning removes stale config without changing dangling ${blocker}`, async () => {
    const { checkout, progress } = await deletedSibling('prune/old');
    await git(checkout, 'symbolic-ref', blocker, 'refs/heads/missing');
    await recordPruned(gitIn(checkout), progress);

    assert.equal(
      await git(checkout, 'symbolic-ref', blocker),
      'refs/heads/missing',
    );

    await assert.rejects(git(checkout, 'config', 'branch.prune/old.merge'), {
      code: 1,
    });

    assert.deepEqual(progress.configured, []);
  });

test('config stays if the blocking ref disappears before preparation', async () => {
  const { root, checkout, progress } = await deletedSibling();
  const blocker = 'refs/heads/feat/old/topic';
  await git(checkout, 'symbolic-ref', blocker, 'refs/heads/missing');

  await withGit(
    root,
    ['update-ref'],
    `
if (existsSync('first') && run(['symbolic-ref', '--delete', '${blocker}']).status !== 0)
  process.exit(1);
writeFileSync('first', '');
`,
    () => recordPruned(gitIn(checkout), progress),
  );

  await assert.rejects(git(checkout, 'symbolic-ref', blocker));

  assert.equal(
    await git(checkout, 'config', `branch.${name}.merge`),
    'refs/heads/feat/old',
  );

  assert.deepEqual(progress.configured, ['branch.feat/old']);
});

test('an orphan checkout uses the surviving tracking section', async () => {
  const { checkout, progress } = await deletedSibling();
  await git(checkout, 'switch', '--orphan', name);
  await recordPruned(gitIn(checkout), progress);
  await git(checkout, 'commit', '--allow-empty', '-m', 'root');
  await git(checkout, 'update-ref', 'refs/remotes/origin/feat/old', 'main');

  assert.equal(
    await git(checkout, 'rev-parse', '--symbolic-full-name', '@{upstream}'),
    'refs/remotes/origin/feat/old',
  );

  assert.deepEqual(progress.failures, [
    'a worktree holds branch feat/old, so its config stayed',
  ]);
});
