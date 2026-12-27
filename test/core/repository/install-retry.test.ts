import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { constants, promises as files } from 'node:fs';
import {
  mkdir,
  readdir,
  readFile,
  rename,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import timers from 'node:timers/promises';
import { onTestFinished, test, vi } from 'vitest';
import { NativeStop } from '../../../src/agents/shutdown.js';
import {
  gitIn,
  guardBuild,
} from '../../../src/core/repository/checkout-git.js';
import * as staging from '../../../src/core/review/expanded-review.js';
import { runCommand } from '../../../src/core/repository/command.js';
import * as locks from '../../../src/persistence/lock.js';
import { quote } from '../../../src/shell.js';
import {
  clearDeletedBases,
  type InstallProgress,
  pendingRefreshNotice,
  refreshInstall,
  retryDue,
  retryRefresh,
} from '../../../src/core/repository/install-refresh.js';
import type { Run } from '../../../src/core/repository/repository.js';
import { scratch } from '../../fixtures/scratch.js';
import { merge, merged, refreshStep, withGit } from '../../fixtures/merged.js';
import { git } from '../../fixtures/git.js';
import { configureGitEnvironment } from '../../fixtures/merged-environment.js';
import {
  endMembers,
  memberScript,
  watchGuard,
} from '../../fixtures/lock-guard.js';
import {
  exists,
  unlessAborted,
  within,
  written,
} from '../../fixtures/within.js';

configureGitEnvironment();

async function installed() {
  const { root, origin, other } = await merged({ 'a.txt': 'a\n' });
  const install = join(root, 'install');
  await git(root, 'clone', origin, install);
  const calls: string[] = [];

  const run: Run = async (_, args) => {
    calls.push(refreshStep(args));

    return { stdout: '' };
  };

  const recorded = async () => {
    const directory = join(install, '.git');

    const names = (await readdir(directory)).filter((name) =>
      name.startsWith('witch-refresh-pending.'),
    );

    return Promise.all(
      names.map(
        async (name) =>
          (await readFile(join(directory, name), 'utf8')).split('\n')[0],
      ),
    ).then((bases) => bases.sort());
  };

  const rebuilt = async () =>
    `Rebuilt Witch at ${await git(install, 'rev-parse', '--short', 'HEAD')}, for its next start.`;

  return { root, origin, other, install, calls, run, recorded, rebuilt };
}

const skipped = (install: string, base = 'main') =>
  `Witch's checkout at ${install} isn't clean on ${base}, so it wasn't rebuilt. Witch rebuilds it once it is clean on ${base}.`;

test('prepared and committed hooks see the new index and a failing post-merge hook still allows the build', async () => {
  const { install, other, run, calls, rebuilt } = await installed();
  await merge(other, 'feat/x');
  const hooks = join(install, '.git/hooks');
  await git(install, 'config', 'core.hooksPath', hooks);

  await writeFile(
    join(hooks, 'reference-transaction'),
    `#!/bin/sh
set -e
while read -r old new ref; do
  [ "$ref" = refs/heads/main ] || continue
  case "$1" in
    prepared) git diff --cached --quiet "$new"; git diff --quiet ;;
    committed)
      unset GIT_INDEX_FILE
      test "$(git rev-parse HEAD)" = "$new"
      git diff --cached --quiet HEAD ;;
    *) continue ;;
  esac
  echo "$1" >> observed
done
`,
    { mode: 0o755 },
  );

  await writeFile(
    join(hooks, 'post-merge'),
    '#!/bin/sh\necho "$1" >> calls\nexit 7\n',
    { mode: 0o755 },
  );

  assert.equal(await refreshInstall(install, 'main', run), await rebuilt());

  assert.equal(
    await readFile(join(install, 'observed'), 'utf8'),
    'prepared\ncommitted\n',
  );

  assert.equal(await readFile(join(install, 'calls'), 'utf8'), '0\n');
  assert.deepEqual(calls, ['install', 'build']);
});

test('a configured post-merge hook runs once on the published checkout', async (t) => {
  const { install, other, run, rebuilt } = await installed();
  await merge(other, 'feat/x');
  await git(install, 'config', 'hook.record.event', 'post-merge');

  await git(
    install,
    'config',
    'hook.record.command',
    `sh -ec 'head=$(git rev-parse HEAD); tree=$(git write-tree); echo "$1 $head $tree" >> calls' hook`,
  );

  const listed = await git(install, 'hook', 'list', 'post-merge').catch(
    (error: { code: number }) => {
      if (error.code !== 129) throw error;

      return '';
    },
  );

  if (!listed) t.skip('requires configured Git hooks');

  assert.equal(await refreshInstall(install, 'main', run), await rebuilt());
  const head = await git(other, 'rev-parse', 'HEAD');
  const tree = await git(other, 'rev-parse', 'HEAD^{tree}');

  assert.equal(
    await readFile(join(install, 'calls'), 'utf8'),
    `0 ${head} ${tree}\n`,
  );
});

test('a post-merge hook leaving a pending merge with a clean index blocks the build', async () => {
  const { install, other, run, calls, recorded } = await installed();
  await merge(other, 'feat/x');
  const hooks = join(install, '.git/hooks');
  await git(install, 'config', 'core.hooksPath', hooks);

  await writeFile(
    join(hooks, 'post-merge'),
    '#!/bin/sh\ngit rev-parse HEAD > .git/MERGE_HEAD\n',
    { mode: 0o755 },
  );

  assert.equal(await refreshInstall(install, 'main', run), skipped(install));
  assert.equal(await git(install, 'status', '--short'), '');
  assert.deepEqual(calls, []);
  assert.deepEqual(await recorded(), ['main']);
  assert.equal(await retried(install, run), undefined);
  assert.deepEqual(calls, []);
  assert.deepEqual(await recorded(), ['main']);

  await rename(
    join(install, '.git/MERGE_HEAD'),
    join(install, '.git/finished'),
  );

  assert.equal(await retried(install, run), undefined);
  assert.deepEqual(calls, ['install', 'build']);
  assert.deepEqual(await recorded(), []);
});

test('a committed hook can stage a generated file and prevent a rebuild', async () => {
  const { install, other, run, calls, recorded } = await installed();
  await merge(other, 'feat/x');
  const hooks = join(install, '.git/hooks');
  await git(install, 'config', 'core.hooksPath', hooks);

  await writeFile(
    join(hooks, 'reference-transaction'),
    '#!/bin/sh\nif [ "$1" = committed ] && grep -q " refs/heads/main$"; then echo generated > generated; git add generated; fi\n',
    { mode: 0o755 },
  );

  assert.equal(await refreshInstall(install, 'main', run), skipped(install));
  assert.equal(await git(install, 'show', ':generated'), 'generated');
  assert.deepEqual(calls, []);
  assert.deepEqual(await recorded(), ['main']);
});

test.each(['timer', 'resume', 'superseded'])(
  '%s after publication dispatches the missed hook once and checks its result',
  async (stage) => {
    const { install, other, run, calls } = await installed();
    await merge(other, 'feat/x');
    const hooks = join(install, '.git/hooks');
    await git(install, 'config', 'core.hooksPath', hooks);

    await writeFile(
      join(hooks, 'post-merge'),
      '#!/bin/sh\necho ran >> events\ngit rev-parse HEAD > .git/MERGE_HEAD\n',
      { mode: 0o755 },
    );

    const abort = new AbortController();

    const progress: InstallProgress = {
      checkout: new Proxy(
        {},
        {
          set(target, key, value) {
            if (key === 'phase' && value === 'published') abort.abort();

            return Reflect.set(target, key, value);
          },
        },
      ),
    };

    await assert.rejects(
      refreshInstall(install, 'main', run, { progress, signal: abort.signal }),
      (error) => error === abort.signal.reason,
    );

    assert.equal(progress.checkout?.done, undefined);

    assert.equal(
      await git(install, 'rev-parse', 'HEAD'),
      await git(other, 'rev-parse', 'HEAD'),
    );

    if (stage === 'superseded') {
      const signal = AbortSignal.abort();

      await assert.rejects(
        refreshInstall(install, 'main', run, { signal }),
        (error) => error === signal.reason,
      );
    }

    if (stage !== 'resume')
      assert.equal(await retried(install, run), undefined);
    else
      assert.equal(
        await refreshInstall(install, 'main', run, { progress }),
        skipped(install),
      );

    assert.equal(await readFile(join(install, 'events'), 'utf8'), 'ran\n');
    assert.deepEqual(calls, []);
  },
);

test.each(['index.lock', 'HEAD.lock'])(
  'an existing %s before a same-tip refresh preserves the request until retry',
  async (name) => {
    const { install, run, calls, recorded } = await installed();
    const lock = join(install, '.git', name);
    await writeFile(lock, 'owner');
    assert.match(await refreshInstall(install, 'main', run), /busy/);
    assert.deepEqual(calls, []);
    assert.equal(await readFile(lock, 'utf8'), 'owner');
    assert.deepEqual(await recorded(), ['main']);
    await rename(lock, lock + '.done');
    assert.equal(await retried(install, run), undefined);
    assert.deepEqual(calls, ['install', 'build']);
    assert.deepEqual(await recorded(), []);
  },
);

test.each(['index.lock', 'HEAD.lock', 'MERGE_HEAD', 'switch'])(
  'the build stays pending when the checkout changes or locks during install (%s)',
  async (change) => {
    const { install, recorded, run, calls, rebuilt } = await installed();
    const progress: InstallProgress = {};
    const file = join(install, '.git', change);
    const busy = change.endsWith('.lock');

    const result = await refreshInstall(
      install,
      'main',
      async (...args) => {
        if (change === 'switch') await git(install, 'switch', '-c', 'other');
        else
          await writeFile(
            file,
            (await git(install, 'rev-parse', 'HEAD')) + '\n',
          );

        return run(...args);
      },
      { progress },
    );

    assert.deepEqual(calls, ['install']);
    assert.deepEqual(await recorded(), ['main']);

    if (busy) assert.match(result, /busy/);
    else assert.equal(result, skipped(install));

    if (change === 'MERGE_HEAD') {
      assert.equal(
        await refreshInstall(install, 'main', run, { progress }),
        skipped(install),
      );

      assert.deepEqual(calls, ['install']);
    }

    if (change === 'switch') await git(install, 'switch', 'main');
    else await rename(file, file + '.done');

    assert.equal(
      await refreshInstall(install, 'main', run, { progress }),
      await rebuilt(),
    );

    assert.deepEqual(
      calls,
      busy ? ['install', 'build'] : ['install', 'install', 'build'],
    );

    assert.deepEqual(await recorded(), []);
  },
);

test('a post-merge switch leaves the refresh pending without running install or build', async () => {
  const { install, other, run, calls, recorded } = await installed();
  await merge(other, 'feat/x');
  const hooks = join(install, '.git/hooks');
  await git(install, 'config', 'core.hooksPath', hooks);

  await writeFile(
    join(hooks, 'post-merge'),
    '#!/bin/sh\ngit switch -c elsewhere\n',
    { mode: 0o755 },
  );

  const progress: InstallProgress = {};

  assert.equal(
    await refreshInstall(install, 'main', run, { progress }),
    skipped(install),
  );

  assert.equal(await git(install, 'branch', '--show-current'), 'elsewhere');

  assert.equal(
    await git(install, 'rev-parse', 'main'),
    await git(other, 'rev-parse', 'HEAD'),
  );

  assert.equal(progress.checkout?.done, undefined);
  assert.deepEqual(calls, []);
  assert.deepEqual(await recorded(), ['main']);
});

test('a skipped refresh is recorded, comes due once the checkout is clean on its base, and a retry that builds clears it', async () => {
  const { install, calls, run, recorded, rebuilt } = await installed();
  assert.equal(await retryDue(install), undefined);
  await writeFile(join(install, 'a.txt'), 'changed\n');
  assert.equal(await refreshInstall(install, 'main', run), skipped(install));
  assert.deepEqual(await recorded(), ['main']);
  assert.equal(await retryDue(install), undefined, 'a changed checkout');
  await git(install, 'checkout', '--', 'a.txt');
  await git(install, 'switch', '-c', 'elsewhere');
  assert.equal(await retryDue(install), undefined, 'off the base');
  await git(install, 'switch', 'main');
  assert.equal(await retryDue(install), 'main');
  assert.deepEqual(calls, []);
  const posted: string[] = [];
  const { signal } = new AbortController();

  assert.equal(
    await retryRefresh(install, 'main', signal, (text) => posted.push(text), {
      run,
    }),
    undefined,
  );

  assert.deepEqual(posted, [await rebuilt()]);
  assert.deepEqual(calls, ['install', 'build']);
  assert.deepEqual(await recorded(), []);
  assert.equal(await retryDue(install), undefined);
});

test('a start beside a refresh recorded for its branch is told the rebuild is pending, while the refresh waits and while it builds', async () => {
  const { install, run } = await installed();
  const stale = `A rebuild of Witch's checkout at ${install} is pending, so this Witch can be running the build from before it. If that rebuild changes Witch, UPDATE AVAILABLE shows in the top row; run /restart again then.`;
  assert.equal(await pendingRefreshNotice(install), undefined);
  await git(install, 'switch', '-c', 'elsewhere');
  await refreshInstall(install, 'main', run);
  assert.equal(await pendingRefreshNotice(install), undefined, 'off its base');
  await git(install, 'switch', 'main');
  assert.equal(await pendingRefreshNotice(install), stale);
  const during: (string | undefined)[] = [];

  const building: Run = async (command, args, options) => {
    during.push(await pendingRefreshNotice(install));

    return run(command, args, options);
  };

  assert.equal(
    await retryRefresh(
      install,
      'main',
      new AbortController().signal,
      () => {},
      { run: building },
    ),
    undefined,
  );

  assert.deepEqual(during, [stale, stale]);
  assert.equal(await pendingRefreshNotice(install), undefined);
});

test('a retry that finds the checkout changed again posts nothing and stays recorded', async () => {
  const { install, calls, run, recorded } = await installed();
  await writeFile(join(install, 'a.txt'), 'changed\n');
  await refreshInstall(install, 'main', run);
  const posted: string[] = [];
  const { signal } = new AbortController();

  assert.equal(
    await retryRefresh(install, 'main', signal, (text) => posted.push(text), {
      run,
    }),
    undefined,
  );

  assert.deepEqual(posted, []);
  assert.deepEqual(calls, []);
  assert.deepEqual(await recorded(), ['main']);
});

test('without a record the probe runs no git command', async () => {
  const root = await scratch('witch-retry-probe-');
  // not a repository, so any git command there fails
  await mkdir(join(root, '.git'));
  assert.equal(await retryDue(root), undefined);
  await writeFile(join(root, '.git', 'witch-refresh-pending.0.tmp'), 'partial');
  assert.equal(await retryDue(root), undefined);
  await writeFile(join(root, '.git', 'witch-refresh-pending.0'), 'main');
  await assert.rejects(retryDue(root));
});

test('the next request cleans up only interrupted writes for its base', async () => {
  const { install, run } = await installed();
  await git(install, 'switch', '-c', 'elsewhere');
  await refreshInstall(install, 'main', run);
  const directory = join(install, '.git');

  const pending = (await readdir(directory)).find((name) =>
    name.startsWith('witch-refresh-pending.'),
  );

  assert.ok(pending);
  const abandoned = join(directory, `${pending}.${randomUUID()}.tmp`);
  const unrelated = join(directory, `${pending}.note.tmp`);
  await writeFile(abandoned, 'partial');
  await writeFile(unrelated, 'keep');
  await refreshInstall(install, 'release', run);
  assert.equal(await readFile(abandoned, 'utf8'), 'partial');
  await refreshInstall(install, 'main', run);
  await assert.rejects(readFile(abandoned), { code: 'ENOENT' });
  assert.equal(await readFile(unrelated, 'utf8'), 'keep');
});

test('the retry uses the configured Git directory with or without a local .git entry', async (t) => {
  const { install, run, calls } = await installed();
  const directory = join(install, '..', 'admin');
  const local = join(install, '.git');
  await rename(local, directory);

  t.onTestFinished(() => {
    vi.unstubAllEnvs();
  });

  vi.stubEnv('GIT_DIR', directory);
  vi.stubEnv('GIT_WORK_TREE', install);
  await git(install, 'switch', '-c', 'elsewhere');
  assert.equal(await refreshInstall(install, 'main', run), skipped(install));
  await git(install, 'switch', 'main');
  assert.equal(await retryDue(install), 'main');
  await mkdir(local);
  assert.equal(await retryDue(install), 'main');
  await retried(install, run);
  assert.deepEqual(calls, ['install', 'build']);
  assert.deepEqual(await readdir(local), []);
  assert.equal(await retryDue(install), undefined);
});

test('the locked refresh distinguishes a clean filtered file from an actual edit', async () => {
  const { install, run, calls, recorded } = await installed();
  await git(install, 'switch', '-c', 'elsewhere');
  await refreshInstall(install, 'main', run);
  await git(install, 'switch', 'main');
  const marker = join(install, '.git', 'filtered');

  await writeFile(
    join(install, '.git/info/attributes'),
    'a.txt filter=probe\n',
  );

  await git(
    install,
    'config',
    'filter.probe.clean',
    `echo ran > ${quote(marker)} && tr A a`,
  );

  const file = join(install, 'a.txt');
  // keep the size and change the timestamp so git checks the contents
  await writeFile(file, 'b\n');
  await utimes(file, 100000, 100000);
  assert.equal(await retryDue(install), 'main');
  await assert.rejects(readFile(marker), { code: 'ENOENT' });
  await retried(install, run);
  assert.equal(await readFile(marker, 'utf8'), 'ran\n');
  assert.deepEqual(calls, []);
  assert.deepEqual(await recorded(), ['main']);
  await writeFile(file, 'A\n');
  await utimes(file, 200000, 200000);
  assert.equal(await retryDue(install), 'main');
  await retried(install, run);
  assert.deepEqual(calls, ['install', 'build']);
  assert.deepEqual(await recorded(), []);
});

test('each base keeps its own record, and a build clears only the base it built', async () => {
  const { install, run, recorded, rebuilt } = await installed();
  await git(install, 'push', 'origin', 'main:release');
  await git(install, 'fetch');
  await git(install, 'switch', '-c', 'elsewhere');
  assert.equal(await refreshInstall(install, 'main', run), skipped(install));

  assert.equal(
    await refreshInstall(install, 'release', run),
    skipped(install, 'release'),
  );

  assert.deepEqual(await recorded(), ['main', 'release']);
  await git(install, 'switch', 'release');
  assert.equal(await retryDue(install), 'release');
  assert.equal(await refreshInstall(install, 'release', run), await rebuilt());
  assert.deepEqual(await recorded(), ['main']);
  assert.equal(await retryDue(install), undefined);
  await git(install, 'switch', 'main');
  assert.equal(await retryDue(install), 'main');
});

const pullRequest = (at = 'github.com/o/r') => `https://${at}/pull/7`;

/** answers GitHub's branch lookups after `during` sees the ref, from `origin` for o/r and from `others` by `host/owner/name`. */
const lookups =
  (
    origin: string,
    others: Record<string, string> = {},
    during?: (ref: string) => Promise<unknown>,
  ): Run =>
  async (_, args) => {
    const field = (name: string) =>
      args.find((arg) => arg.startsWith(name))!.slice(name.length);

    const key = `${args[args.indexOf('--hostname') + 1]}/${field('owner=')}/${field('name=')}`;
    const repository = { ...others, 'github.com/o/r': origin }[key];
    assert.ok(repository, key);
    await during?.(field('ref='));
    const refs = await git(repository, 'for-each-ref', '--format=%(refname)');

    return { stdout: `${refs.split('\n').includes(field('ref='))}\n` };
  };

test("a pass clears records whose base their pull request's repository deleted", async () => {
  const { root, install, origin, other, run, recorded } = await installed();
  const fork = join(root, 'fork.git');
  await git(root, 'init', '--bare', fork);
  // each differs from o/r in one part, and only the fork has its base
  const forked = ['ghe.example/o/r', 'github.com/p/r', 'github.com/o/s'];
  const others = Object.fromEntries(forked.map((key) => [key, fork]));
  await git(other, 'push', fork, 'main:host', 'main:owner', 'main:name');
  await git(other, 'push', 'origin', 'main:live', 'main:gone', 'main:old');
  const bases = ['host', 'owner', 'name', 'live', 'gone'];

  for (const [index, base] of bases.entries()) {
    const at = forked[index];
    await refreshInstall(install, base, run, { pullRequest: pullRequest(at) });
  }

  // a record without its pull request names no repository
  await refreshInstall(install, 'old', run);
  await git(other, 'push', 'origin', '--delete', 'gone', 'old');
  await clearDeletedBases(install, lookups(origin, others));
  assert.deepEqual(await recorded(), ['host', 'live', 'name', 'old', 'owner']);
});

test('a newer request or a local branch made during the lookup keeps its record', async () => {
  const { install, origin, other, run, recorded } = await installed();
  const directory = join(install, '.git');
  await git(other, 'push', 'origin', 'main:newer', 'main:local');
  await refreshInstall(install, 'newer', run, { pullRequest: pullRequest() });

  const [newer] = (await readdir(directory)).filter((name) =>
    name.startsWith('witch-refresh-pending.'),
  );

  await refreshInstall(install, 'local', run, { pullRequest: pullRequest() });
  await git(other, 'push', 'origin', '--delete', 'newer', 'local');

  // a fresh generation on every lookup, so it postdates the read whichever record comes first
  const lookup = lookups(origin, {}, async () => {
    await writeFile(
      join(directory, newer!),
      `newer\n${randomUUID()}\n${pullRequest()}`,
    );

    // a branch whose symbolic target doesn't exist yet still counts
    await git(install, 'symbolic-ref', 'refs/heads/local', 'refs/heads/none');
  });

  await clearDeletedBases(install, lookup);
  assert.deepEqual(await recorded(), ['local', 'newer']);
});

test('a failed lookup keeps its record and rejects the pass once the others are cleared', async () => {
  const { install, origin, other, run, recorded } = await installed();
  await git(other, 'push', 'origin', 'main:a', 'main:b', 'main:c');

  for (const base of ['a', 'b', 'c'])
    await refreshInstall(install, base, run, { pullRequest: pullRequest() });

  await git(other, 'push', 'origin', '--delete', 'a', 'b', 'c');
  let failed: string | undefined;

  // only the first lookup fails, whichever record it reads
  const failing = lookups(origin, {}, async (ref) => {
    if (failed) return;

    failed = ref.slice('refs/heads/'.length);

    throw Object.assign(new Error('Command failed: gh api graphql'), {
      stderr: 'gh: Bad credentials (HTTP 401)\n',
    });
  });

  await assert.rejects(clearDeletedBases(install, failing), {
    message: 'gh: Bad credentials (HTTP 401)',
  });

  assert.deepEqual(await recorded(), [failed]);
});

test('a pass leaves a file that only shares the record prefix', async () => {
  const { install, origin } = await installed();
  const stray = join(install, '.git', 'witch-refresh-pending.gone.bak');
  const text = `gone\n${randomUUID()}\n${pullRequest()}`;
  await writeFile(stray, text);
  await clearDeletedBases(install, lookups(origin));
  assert.equal(await readFile(stray, 'utf8'), text);
});

/** wake a waiting refresh when the builder publishes, without waiting out its poll interval. */
function pollAfterPublication(builder: Promise<string>) {
  const delay = timers.setTimeout;

  const poll = vi
    .spyOn(timers, 'setTimeout')
    .mockImplementation((ms, value, options) =>
      ms === 100 ? builder.then(() => value) : delay(ms, value, options),
    );

  syncBuiltinESMExports();

  onTestFinished(() => {
    poll.mockRestore();
    syncBuiltinESMExports();
  });
}

test("a refresh that joins another base's rebuild keeps its own base recorded", async () => {
  const { install, recorded, rebuilt } = await installed();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();

  const building = refreshInstall(install, 'main', async () => {
    entered.resolve();
    await release.promise;

    return { stdout: '' };
  });

  await entered.promise;
  pollAfterPublication(building);
  const waiting = Promise.withResolvers<void>();

  const joining = refreshInstall(
    install,
    'release',
    () => Promise.reject(new Error('the joiner ran its own build')),
    { notice: () => waiting.resolve() },
  );

  try {
    const first = await within(
      Promise.race([waiting.promise, joining]),
      5000,
      "the joiner's waiting notice",
    );

    assert.equal(first, undefined, 'the joiner finished without waiting');
  } finally {
    release.resolve();
    await Promise.allSettled([building, joining]);
  }

  assert.equal(await building, await rebuilt());
  assert.equal(await joining, await rebuilt());
  assert.deepEqual(await recorded(), ['release']);
});

test('a retry whose build fails after its install returns the failure, posts nothing and is not recorded again', async () => {
  const { install, recorded } = await installed();
  await git(install, 'switch', '-c', 'elsewhere');

  await refreshInstall(install, 'main', () =>
    Promise.reject(new Error('unused')),
  );

  await git(install, 'switch', 'main');
  const posted: string[] = [];

  assert.equal(
    await retryRefresh(
      install,
      'main',
      new AbortController().signal,
      (text) => posted.push(text),
      {
        run: (_, args) =>
          args[2] === 'exec'
            ? Promise.reject(new Error('Command failed: pnpm build'))
            : Promise.resolve({ stdout: '' }),
      },
    ),
    `Witch's checkout at ${install} wasn't rebuilt: Command failed: pnpm build`,
  );

  assert.deepEqual(posted, []);
  assert.deepEqual(await recorded(), []);
});

test('an interrupted retry returns nothing, posts nothing and stays recorded', async () => {
  const { install, run, recorded } = await installed();
  await git(install, 'switch', '-c', 'elsewhere');
  await refreshInstall(install, 'main', run);
  await git(install, 'switch', 'main');
  const abort = new AbortController();
  const entered = Promise.withResolvers<void>();
  const posted: string[] = [];

  const retry = retryRefresh(
    install,
    'main',
    abort.signal,
    (text) => posted.push(text),
    {
      run: () => {
        entered.resolve();

        return new Promise((_, reject) =>
          abort.signal.addEventListener('abort', () =>
            reject(abort.signal.reason as Error),
          ),
        );
      },
    },
  );

  await entered.promise;
  abort.abort();
  assert.equal(await retry, undefined);
  assert.deepEqual(posted, []);
  assert.deepEqual(await recorded(), ['main']);
  assert.equal(await retryDue(install), 'main');
});

const retried = (install: string, run: Run, posted: string[] = []) =>
  retryRefresh(
    install,
    'main',
    new AbortController().signal,
    (text) => posted.push(text),
    { run },
  );

test('a retry of a record another Witch already settled runs nothing and records nothing', async () => {
  const { install, calls, run, recorded } = await installed();
  const posted: string[] = [];
  assert.equal(await retried(install, run, posted), undefined);
  assert.deepEqual(posted, []);
  assert.deepEqual(calls, []);
  assert.deepEqual(await recorded(), []);
});

test('a retry whose fetch fails stays recorded, and one whose fast-forward fails does not', async () => {
  const { origin, other, install, calls, run, recorded } = await installed();
  await git(install, 'switch', '-c', 'elsewhere');
  await refreshInstall(install, 'main', run);
  await git(install, 'switch', 'main');
  await git(install, 'remote', 'set-url', 'origin', join(install, 'absent'));

  assert.match(
    (await retried(install, run)) ?? '',
    /^Witch's checkout at .* wasn't rebuilt:/,
  );

  assert.deepEqual(await recorded(), ['main']);
  await git(install, 'remote', 'set-url', 'origin', origin);
  // a local commit the base doesn't have, beside one it gained, so the checkout can't fast-forward
  await git(install, 'commit', '--allow-empty', '-m', 'local');
  await git(other, 'commit', '--allow-empty', '-m', 'remote');
  await git(other, 'push');

  assert.match(
    (await retried(install, run)) ?? '',
    /^Witch's checkout at .* wasn't rebuilt:/,
  );

  assert.deepEqual(await recorded(), []);
  assert.deepEqual(calls, []);
});

test('a refresh stopped before it starts is still recorded', async () => {
  const { install, run, recorded } = await installed();
  const abort = new AbortController();
  abort.abort();

  await assert.rejects(
    refreshInstall(install, 'main', run, { signal: abort.signal }),
    (error) => error === abort.signal.reason,
  );

  assert.deepEqual(await recorded(), ['main']);
});

test('a resumed refresh whose record another Witch settled reports that without building', async () => {
  const { install, calls, run, recorded } = await installed();
  const progress: InstallProgress = { recorded: true };
  const text = await refreshInstall(install, 'main', run, { progress });

  assert.equal(
    text,
    `The recorded rebuild of Witch's checkout at ${install} was already attempted.`,
  );

  assert.deepEqual(progress, { recorded: true, result: text });
  assert.deepEqual(calls, []);
  assert.deepEqual(await recorded(), []);
});

test('an untracked base stays pending without repeated fetches until it has an upstream', async () => {
  const { install, calls, run, recorded } = await installed();
  await git(install, 'branch', '--unset-upstream');

  assert.match(
    await refreshInstall(install, 'main', run),
    /once main has an upstream/,
  );

  assert.deepEqual(await recorded(), ['main']);
  assert.equal(await retryDue(install), undefined);
  await git(install, 'config', 'branch.main.remote', 'origin');
  await git(install, 'config', 'branch.main.merge', 'refs/heads/gone');
  assert.equal(await retryDue(install), undefined, 'configured but missing');

  assert.match(
    await refreshInstall(install, 'main', run),
    /once main has an upstream commit/,
  );

  assert.deepEqual(await recorded(), ['main']);
  await git(install, 'branch', '--set-upstream-to', 'origin/main');
  assert.equal(await retryDue(install), 'main');
  await retried(install, run);
  assert.deepEqual(calls, ['install', 'build']);
  assert.deepEqual(await recorded(), []);
});

test('a turn starting during the fetch prevents both the fast-forward and the build', async () => {
  const { install, other, run, calls } = await installed();
  const before = await git(install, 'rev-parse', 'HEAD');
  await git(other, 'commit', '--allow-empty', '-m', 'ahead');
  await git(other, 'push');
  const ahead = await git(other, 'rev-parse', 'HEAD');

  const text = await refreshInstall(install, 'main', run, {
    held: async () =>
      (await git(install, 'rev-parse', 'origin/main')) === ahead
        ? 'peer active'
        : undefined,
  });

  assert.match(text, /peer active/);
  assert.equal(await git(install, 'rev-parse', 'origin/main'), ahead);
  assert.equal(await git(install, 'rev-parse', 'HEAD'), before);
  assert.deepEqual(calls, []);
  assert.equal(await retryDue(install), 'main');
});

test.each(['branch', 'url', 'source ref'])(
  'an upstream %s change during the peer check requires a fresh fetch',
  async (change) => {
    const { install, other, run, calls, recorded } = await installed();
    const before = await git(install, 'rev-parse', 'HEAD');
    await git(other, 'push', 'origin', 'HEAD:alternate');
    await git(other, 'commit', '--allow-empty', '-m', 'old upstream');
    await git(other, 'push');
    const old = await git(other, 'rev-parse', 'HEAD');
    let changed = false;

    const text = await refreshInstall(install, 'main', run, {
      held: async () => {
        if ((await git(install, 'rev-parse', 'origin/main')) !== old)
          return undefined;

        if (change === 'branch')
          await git(install, 'branch', '--set-upstream-to', 'origin/alternate');
        else if (change === 'source ref') {
          await git(
            install,
            'config',
            'branch.main.merge',
            'refs/heads/alternate',
          );

          await git(
            install,
            'config',
            'remote.origin.fetch',
            '+refs/heads/alternate:refs/remotes/origin/main',
          );

          assert.equal(
            await git(
              install,
              'rev-parse',
              '--symbolic-full-name',
              '@{upstream}',
            ),
            'refs/remotes/origin/main',
          );
        } else await git(install, 'remote', 'set-url', 'origin', other);

        changed = true;

        return undefined;
      },
    });

    assert.ok(changed);
    assert.match(text, /upstream of main changed/);
    assert.equal(await git(install, 'rev-parse', 'HEAD'), before);
    assert.deepEqual(calls, []);
    assert.deepEqual(await recorded(), ['main']);
    await git(other, 'commit', '--allow-empty', '-m', 'new upstream');

    if (change !== 'url') await git(other, 'push', 'origin', 'HEAD:alternate');

    await retried(install, run);

    assert.equal(
      await git(install, 'rev-parse', 'HEAD'),
      await git(other, 'rev-parse', 'HEAD'),
    );

    assert.deepEqual(calls, ['install', 'build']);
    assert.deepEqual(await recorded(), []);
  },
);

test.each(['install', 'revision notice'])(
  'an interrupted %s cannot settle a different upstream on resume',
  async (stage) => {
    const { install, other, run, calls, recorded, rebuilt } = await installed();
    await git(other, 'push', 'origin', 'HEAD:release');
    const progress: InstallProgress = {};
    const abort = new AbortController();

    await assert.rejects(
      refreshInstall(
        install,
        'main',
        async (_, args) => {
          if (stage === 'install') {
            assert.equal(args[0], 'install');
            abort.abort();

            throw abort.signal.reason;
          }

          if (args[2] === 'exec') abort.abort();

          return { stdout: '' };
        },
        { progress, signal: abort.signal },
      ),
      (error) => error === abort.signal.reason,
    );

    assert.equal(progress.checkout?.done, true);
    await git(install, 'branch', '--set-upstream-to', 'origin/release');
    await git(other, 'commit', '--allow-empty', '-m', 'new release');
    await git(other, 'push', 'origin', 'HEAD:release');
    const result = await refreshInstall(install, 'main', run, { progress });

    if (stage === 'install') assert.match(result, /upstream of main changed/);
    else {
      assert.equal(result, await rebuilt());
      assert.equal(progress.result, result);
    }

    assert.deepEqual(calls, []);
    assert.deepEqual(await recorded(), ['main']);
    await retried(install, run);

    assert.equal(
      await git(install, 'rev-parse', 'HEAD'),
      await git(other, 'rev-parse', 'HEAD'),
    );

    assert.deepEqual(calls, ['install', 'build']);
    assert.deepEqual(await recorded(), []);
  },
);

test('a build cannot settle a newer request stopped before admission', async () => {
  const { install, other, run, calls, recorded, rebuilt } = await installed();
  const entered = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();

  const leader = refreshInstall(install, 'main', async (_, args) => {
    if (args[2] === 'exec') {
      entered.resolve();
      await finish.promise;
    }

    return { stdout: '' };
  });

  const progress = {};

  try {
    await within(entered.promise, 5000, 'the older build');
    await git(other, 'commit', '--allow-empty', '-m', 'second merge');
    await git(other, 'push');
    const signal = AbortSignal.abort();

    await assert.rejects(
      refreshInstall(install, 'main', run, { progress, signal }),
      (error) => error === signal.reason,
    );
  } finally {
    finish.resolve();
    await leader;
  }

  assert.deepEqual(await recorded(), ['main']);
  assert.equal(await retryDue(install), 'main');

  assert.equal(
    await refreshInstall(install, 'main', run, { progress }),
    await rebuilt(),
  );

  assert.equal(
    await git(install, 'rev-parse', 'HEAD'),
    await git(other, 'rev-parse', 'HEAD'),
  );

  assert.deepEqual(calls, ['install', 'build']);
  assert.deepEqual(await recorded(), []);
});

test('resuming after the fast-forward cannot consume a request for a later merge', async () => {
  const { install, other, run, recorded } = await installed();
  const progress: InstallProgress = {};
  const abort = new AbortController();
  const first = await git(install, 'rev-parse', 'HEAD');

  await assert.rejects(
    refreshInstall(
      install,
      'main',
      async () => {
        abort.abort();

        throw abort.signal.reason;
      },
      { progress, signal: abort.signal },
    ),
    (error) => error === abort.signal.reason,
  );

  await git(other, 'commit', '--allow-empty', '-m', 'later merge');
  await git(other, 'push');
  const signal = AbortSignal.abort();

  await assert.rejects(
    refreshInstall(install, 'main', run, { signal }),
    (error) => error === signal.reason,
  );

  await refreshInstall(install, 'main', run, { progress });
  assert.equal(await git(install, 'rev-parse', 'HEAD'), first);
  assert.deepEqual(await recorded(), ['main']);
  await retried(install, run);

  assert.equal(
    await git(install, 'rev-parse', 'HEAD'),
    await git(other, 'rev-parse', 'HEAD'),
  );

  assert.deepEqual(await recorded(), []);
});

test('a fresh request waiting for a previous build to publish stays recorded if its own attempt skips', async ({
  signal,
}) => {
  const { install, run, calls, recorded } = await installed();
  const cleared = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const { rm } = files;
  const directory = join(install, '.git');
  const pending = join(directory, 'witch-refresh-pending.');
  const admission = join(directory, 'witch-rebuild.lock');

  const clearing = vi
    .spyOn(files, 'rm')
    .mockImplementation(async (file, options) => {
      await rm(file, options);

      if (String(file).startsWith(pending)) {
        cleared.resolve();
        await resume.promise;
      }
    });

  syncBuiltinESMExports();
  const leader = refreshInstall(install, 'main', async () => ({ stdout: '' }));
  let next: Promise<string> | undefined;

  try {
    await within(cleared.promise, 5000, 'the previous record being cleared');
    assert.deepEqual(await recorded(), []);
    await git(install, 'switch', '-c', 'elsewhere');
    const attempted = Promise.withResolvers<boolean>();
    const open = locks.tryOpenLocked;

    vi.spyOn(locks, 'tryOpenLocked').mockImplementation(async (...args) => {
      const lock = await open(...args);

      if (args[0] === admission) attempted.resolve(!lock);

      return lock;
    });

    pollAfterPublication(leader);
    next = refreshInstall(install, 'main', run);

    assert.equal(
      await unlessAborted(Promise.race([attempted.promise, next]), signal),
      true,
      'the new request must find admission locked after the record is cleared',
    );

    resume.resolve();
    await leader;
    assert.equal(await next, skipped(install));
    assert.deepEqual(calls, []);
    assert.deepEqual(await recorded(), ['main']);
  } finally {
    resume.resolve();
    clearing.mockRestore();
    syncBuiltinESMExports();
    await Promise.allSettled([leader, next]);
  }
});

test('a patch edit hidden from the live index during staging fails the build and consumes the request', async () => {
  const patch = 'patches/ink.patch';
  const { root, origin } = await merged({ [patch]: 'verified\n' });
  const install = join(root, 'install');
  await git(root, 'clone', origin, install);
  await git(install, 'update-index', '--assume-unchanged', patch);
  const stage = staging.stageCommit;

  vi.spyOn(staging, 'stageCommit').mockImplementationOnce(async (...args) => {
    await stage(...args);
    await writeFile(join(install, patch), 'local\n');
  });

  await assert.rejects(
    refreshInstall(install, 'main', async (_, args) => {
      assert.equal(refreshStep(args), 'install');

      return { stdout: '' };
    }),
    /wasn't rebuilt: Git's index reports patches\/ink\.patch unchanged, but the files differ from [0-9a-f]{8}\.$/,
  );

  assert.equal(await retryDue(install), undefined);
  assert.equal(await readFile(join(install, patch), 'utf8'), 'local\n');
  assert.equal(await git(install, 'diff', '--name-only'), '');
});

test('a lockfile edit git status reports during staging leaves the install pending', async () => {
  const { root, origin } = await merged({ 'pnpm-lock.yaml': 'verified\n' });
  const install = join(root, 'install');
  await git(root, 'clone', origin, install);
  const stage = staging.stageCommit;

  vi.spyOn(staging, 'stageCommit').mockImplementationOnce(async (...args) => {
    await stage(...args);
    await writeFile(join(install, 'pnpm-lock.yaml'), 'local\n');
  });

  const progress: InstallProgress = {};

  const result = await refreshInstall(
    install,
    'main',
    async (_, args) => {
      assert.equal(refreshStep(args), 'install');

      return { stdout: '' };
    },
    { progress },
  );

  assert.match(result, /isn't clean/);
  assert.equal(progress.installed, undefined);
  assert.equal(await retryDue(install), undefined);
  await git(install, 'checkout', '--', 'pnpm-lock.yaml');
  assert.equal(await retryDue(install), 'main');
});

for (const phase of ['preparation', 'cleanup'])
  test(`close releases the caller while the snapshot guard is held during ${phase}`, async ({
    signal,
  }) => {
    const { install } = await installed();
    const head = await git(install, 'rev-parse', 'HEAD');
    const lock = join(install, '.git/index.lock');

    const guard = watchGuard(install, (child) =>
      child.spawnargs.includes(lock),
    );

    onTestFinished(guard.close);
    const stop = new AbortController();
    const closing = new AbortController();
    const root = await scratch('witch-held-guard-');
    const marker = join(root, 'ready');
    await writeFile(marker, '');
    const cleanup = Promise.withResolvers<void>();
    const preparing = phase === 'preparation';

    const ready = preparing
      ? written(marker, async () => !!(await readFile(marker, 'utf8')), signal)
      : cleanup.promise;

    const run = () =>
      guardBuild(
        gitIn(install, stop.signal),
        'main',
        head,
        async ({ input }) => {
          assert.ok(!preparing);
          await guard.kill('SIGSTOP');
          input.once('close', cleanup.resolve);
        },
        closing.signal,
      );

    const result = preparing
      ? withGit(
          root,
          ['update-ref'],
          `
if (args.includes('--stdin')) {
  process.kill(process.ppid, 'SIGSTOP');
  writeFileSync(${JSON.stringify(marker)}, 'ready');
  process.stdin.resume();
  return;
}
`,
          run,
        )
      : run();

    let directory: string;
    let held = false;

    try {
      await Promise.race([
        ready,
        result.then(() => assert.fail('guard exited before the hold')),
      ]);

      held = true;
      directory = await readFile(lock, 'utf8');
      stop.abort();
      closing.abort(new NativeStop({ deadline: performance.now() }));
      await assert.rejects(result, (error) => error === stop.signal.reason);
      assert.equal(await exists(directory), true);
    } finally {
      // a guard that failed to start is left to the registered cleanup, so the original failure survives
      if (held) await guard.kill('SIGCONT');
    }

    await guard.exited();
    assert.equal(await exists(directory), false);
    assert.equal(await exists(lock), false);
  });

test('cancellation while staging a blob removes the source and leaves the refresh pending', async () => {
  const { install, calls, run, recorded } = await installed();
  const stop = new AbortController();
  const write = files.writeFile;
  let interrupted = false;

  const staging = vi
    .spyOn(files, 'writeFile')
    .mockImplementation(async (...args) => {
      if (String(args[0]).startsWith(join(install, 'dist.source-'))) {
        interrupted = true;
        stop.abort();
      }

      return write(...args);
    });

  syncBuiltinESMExports();

  try {
    await assert.rejects(
      refreshInstall(install, 'main', run, { signal: stop.signal }),
      (error) => error === stop.signal.reason,
    );
  } finally {
    staging.mockRestore();
    syncBuiltinESMExports();
  }

  assert.ok(interrupted);
  assert.deepEqual(calls, ['install']);
  assert.deepEqual(await recorded(), ['main']);

  assert.equal(
    (await readdir(install)).some((name) => name.startsWith('dist.source-')),
    false,
  );

  await assert.rejects(files.stat(join(install, '.git/index.lock')), {
    code: 'ENOENT',
  });
});

test("a close during the build returns at its deadline, stays recorded, and leaves the checkout locked until the build's member exits", async ({
  signal,
}) => {
  const { install, recorded } = await installed();
  await git(install, 'switch', '-c', 'elsewhere');

  await refreshInstall(install, 'main', async () =>
    assert.fail('off the base'),
  );

  await git(install, 'switch', 'main');
  const cwd = await scratch('witch-refresh-member-');
  const log = join(cwd, 'log');
  await writeFile(log, '');
  const indexLock = join(install, '.git/index.lock');

  const indexGuard = watchGuard(install, (child) =>
    child.spawnargs.includes(indexLock),
  );

  onTestFinished(indexGuard.close);
  let guard: ReturnType<typeof watchGuard> | undefined;
  let source: string | undefined;
  onTestFinished(() => guard?.close());
  onTestFinished(() => endMembers(log));
  const stop = new AbortController();
  const close = new AbortController();
  const posted: string[] = [];

  const retry = retryRefresh(
    install,
    'main',
    stop.signal,
    (text) => posted.push(text),
    {
      closing: close.signal,
      run: async (_, args, options) => {
        if (args[2] !== 'exec') return { stdout: '' };

        source = join(options.cwd, 'source');
        guard = watchGuard(options.cwd);

        return runCommand('sh', ['-c', memberScript(log)], options);
      },
    },
  );

  const waiting = new AbortController();
  let member = 0;

  const ready = await Promise.race([
    written(
      log,
      async () => {
        const match = /^member ([1-9]\d*)$/m.exec(await readFile(log, 'utf8'));

        if (!match) return false;

        member = Number(match[1]);

        return true;
      },
      AbortSignal.any([signal, waiting.signal]),
    ),
    retry,
  ]).finally(() => waiting.abort());

  assert.equal(
    ready,
    true,
    `retry ended before its build member started: ${ready}`,
  );

  close.abort(new NativeStop({ deadline: performance.now() }));
  stop.abort();
  assert.equal(await retry, undefined);
  assert.deepEqual(posted, []);
  assert.deepEqual(await recorded(), ['main']);

  const checkLocks = async (held: boolean) => {
    for (const path of [join(install, '.git'), install]) {
      const probe = await locks.tryOpenLocked(path, constants.O_RDONLY, {
        shared: held && path === install,
      });

      await probe?.close();

      assert.equal(
        !probe,
        held,
        `expected ${path} to be ${held ? 'locked' : 'free'}`,
      );
    }
  };

  assert.ok(guard && source);
  assert.equal(await exists(join(source, '.gitignore')), true);
  await checkLocks(true);
  assert.equal(await exists(indexLock), true);
  const head = await git(install, 'rev-parse', 'HEAD');
  await assert.rejects(git(install, 'update-ref', 'HEAD', head, head), /lock/);
  process.kill(member, 'SIGKILL');
  await guard.exited();
  await checkLocks(false);
  await indexGuard.exited();
  await assert.rejects(files.stat(source), { code: 'ENOENT' });
  assert.equal(await exists(indexLock), false);
  await git(install, 'update-ref', 'HEAD', head, head);
  assert.equal(await retryDue(install), 'main');
});
