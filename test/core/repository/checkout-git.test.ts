import assert from 'node:assert/strict';
import type { ChildProcess } from 'node:child_process';
import { subscribe, unsubscribe } from 'node:diagnostics_channel';
import { promises as files } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import {
  readFile,
  rename,
  writeFile,
  symlink,
  readlink,
  readdir,
} from 'node:fs/promises';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { onTestFinished, test, vi } from 'vitest';
import {
  configValue,
  fastForward,
  gitIn,
  guardBuild,
  read,
  reconcilePull,
  unlessExit1,
} from '../../../src/core/repository/checkout-git.js';
import type { CheckoutProgress } from '../../../src/core/repository/checkout-git.js';
import { prefetched } from '../../fixtures/installed.js';
import { NativeStop, stopOptions } from '../../../src/agents/shutdown.js';
import * as commands from '../../../src/core/repository/command.js';
import { git, identity, refFormat } from '../../fixtures/git.js';
import {
  freshMerged,
  merge,
  merged,
  withGit,
  write,
} from '../../fixtures/merged.js';
import { scratch } from '../../fixtures/scratch.js';
import { exists, written } from '../../fixtures/within.js';
import { configureGitEnvironment } from '../../fixtures/merged-environment.js';

configureGitEnvironment();

test('Git config preserves a null cancellation reason', async () => {
  const signal = AbortSignal.abort(null);

  await assert.rejects(
    configValue(gitIn(process.cwd(), signal), 'branch.main.remote'),
    (reason: unknown) => reason === signal.reason,
  );
});

test('only numeric Git exit 1 becomes the absent value', async () => {
  assert.equal(await unlessExit1(Promise.resolve('value'), 'absent'), 'value');

  assert.equal(
    await unlessExit1(Promise.reject({ code: 1 }), 'absent'),
    'absent',
  );

  for (const reason of [undefined, null, { code: '1' }, { code: 2 }])
    await assert.rejects(
      unlessExit1(Promise.reject(reason), 'absent'),
      (error: unknown) => error === reason,
    );
});

test("with GIT_CONFIG redirected, git config after Git's own options reads the repository's config, and a command after an option's value keeps the redirect", async (t) => {
  // the fixture's git inherits GIT_CONFIG, which would send the setup's writes elsewhere
  vi.stubEnv('GIT_CONFIG', undefined);

  t.onTestFinished(() => {
    vi.unstubAllEnvs();
  });

  const root = await scratch('witch-config-redirect-');
  await git(root, 'init');
  await git(root, 'config', 'witch.probe', 'repository');
  await git(root, 'config', 'alias.probe', '!printf %s "$GIT_CONFIG"');
  const redirected = join(root, 'redirected');
  await writeFile(redirected, '[witch]\n\tprobe = redirected\n');
  vi.stubEnv('GIT_CONFIG', redirected);
  const run = gitIn(root);

  for (const options of [
    ['--no-replace-objects'],
    ['-c', 'core.quotePath=false'],
    ['-C', '.'],
  ])
    assert.equal(await run(...options, 'config', 'witch.probe'), 'repository');

  assert.equal(await run('--namespace', 'config', 'probe'), redirected);
});

for (const mode of ['ahead', 'behind', 'short destination', 'annotated tag'])
  test(`fastForward checkpoints HEAD (${mode})`, async () => {
    const { checkout, other } = await merged();
    await git(checkout, 'switch', 'main');
    let target: string;

    if (mode === 'ahead') {
      await git(checkout, 'commit', '--allow-empty', '-m', 'local');
      target = await git(checkout, 'rev-parse', 'HEAD');
      assert.notEqual(target, await git(checkout, 'rev-parse', 'origin/main'));
    } else {
      await merge(other, 'feat/x');
      target = await git(other, 'rev-parse', 'HEAD');

      if (mode === 'short destination') {
        const refspec = '+refs/heads/main:remotes/origin/main';
        await git(checkout, 'config', 'remote.origin.fetch', refspec);
      } else if (mode === 'annotated tag') {
        await git(checkout, 'fetch');
        await git(checkout, 'tag', '-a', 'release', '-m', 'release', target);
        await git(checkout, 'config', 'branch.main.remote', '.');
        await git(checkout, 'config', 'branch.main.merge', 'refs/tags/release');
        assert.notEqual(await git(checkout, 'rev-parse', 'release'), target);
      }
    }

    const progress: CheckoutProgress = {};
    assert.equal(await fastForward(gitIn(checkout), 'main', progress), true);
    assert.equal(await git(checkout, 'rev-parse', 'HEAD'), target);
    const checkpoint = { head: target, target, done: true };

    // a base already ahead moves nothing, so there is no ref update to record
    if (mode === 'ahead') assert.deepEqual(progress, checkpoint);
    else assert.deepEqual(progress, { ...checkpoint, published: target });
  });

for (const timing of ['fetch', 'prepared', 'remapped', 'alias', 'no-op'])
  test(`a tracked pull preserves the checkout on retarget (${timing})`, async () => {
    const { checkout, other, tip } = await merged();
    const real = gitIn(checkout);
    await real('switch', 'main');
    const head = await real('rev-parse', 'HEAD');
    const index = await real('ls-files', '--stage');
    await git(other, 'push', 'origin', `${tip}:refs/heads/alternate`);
    const noop = timing === 'no-op';

    if (!noop) await merge(other, 'feat/x');

    assert.notEqual(await git(other, 'rev-parse', 'HEAD'), tip);
    const progress: CheckoutProgress = {};
    const alias = timing === 'alias';
    const source = alias ? 'refs/heads/origin/main' : 'refs/heads/alternate';

    if (timing === 'fetch' || alias || noop) {
      const retarget = Object.assign(async (...args: string[]) => {
        const result = await real(...args);

        if (args.includes(noop ? `${head}^{commit}` : 'fetch')) {
          if (alias) {
            await git(checkout, 'branch', 'origin/main', tip);
            await real('config', 'branch.main.remote', '.');
          }

          await real('config', 'branch.main.merge', source);
        }

        return result;
      }, real);

      assert.equal(await fastForward(retarget, 'main', progress), false);
      assert.equal(progress.target, undefined);
    } else {
      const remap =
        timing === 'remapped'
          ? 'git config remote.origin.fetch +refs/heads/alternate:refs/remotes/origin/main'
          : '';

      await writeFile(
        join(checkout, '.git/hooks/reference-transaction'),
        `#!/bin/sh
set -e
if [ "$1" = prepared ] && grep -q ' refs/heads/main$'; then
  ${remap}
  git config branch.main.merge ${source}
fi
`,
        { mode: 0o755 },
      );

      await assert.rejects(
        fastForward(real, 'main', progress),
        /main changed upstream while its fast-forward was prepared/,
      );
    }

    assert.equal(await real('config', 'branch.main.merge'), source);

    if (timing === 'remapped')
      assert.equal(
        await real('for-each-ref', '--format=%(upstream)', 'refs/heads/main'),
        'refs/remotes/origin/main',
      );

    if (alias) assert.equal((await read(real)).upstream, 'origin/main');

    if (noop) assert.equal(await real('rev-parse', '@{upstream}'), tip);

    assert.equal(await real('rev-parse', 'HEAD'), head);
    assert.equal(await real('ls-files', '--stage'), index);
    assert.equal(await exists(join(checkout, 'x.txt')), false);
    assert.equal(await real('status', '--porcelain'), '');
    assert.equal(progress.published, undefined);
    assert.equal(progress.done, undefined);
  });

test('an unborn base is ineligible and a committed base needs a pull source', async () => {
  const root = await scratch('witch-base-');
  await git(root, 'init');
  const run = gitIn(root);
  assert.equal(await fastForward(run, 'main'), false);
  await git(root, 'commit', '--allow-empty', '-m', 'base');
  await assert.rejects(fastForward(run, 'main'), /main has no upstream/);
});

for (const resume of [false, true])
  test(`a post-merge retarget preserves a ${resume ? 'resumed' : 'new'} publication`, async () => {
    const { checkout, other } = await merged();
    const real = gitIn(checkout);
    await real('switch', 'main');
    const head = await real('rev-parse', 'HEAD');
    await merge(other, 'feat/x');
    const target = await git(other, 'rev-parse', 'HEAD');
    const progress: CheckoutProgress = {};

    if (resume) {
      await real('fetch');
      await git(checkout, 'merge', '--ff-only', 'origin/main');

      Object.assign(progress, {
        phase: 'published',
        published: target,
        head,
        target,
      });
    }

    await writeFile(
      join(checkout, '.git/hooks/post-merge'),
      '#!/bin/sh\ngit config branch.main.merge refs/heads/alternate\n',
      { mode: 0o755 },
    );

    assert.equal(await fastForward(real, 'main', progress), true);

    assert.equal(
      await real('config', 'branch.main.merge'),
      'refs/heads/alternate',
    );

    assert.equal(await real('rev-parse', 'HEAD'), target);
    assert.equal(progress.done, true);
  });

test('a missing tracking ref cannot resolve to a shadow tag or a descendant', async () => {
  const { checkout, tip } = await merged();
  const real = gitIn(checkout);
  await real('switch', 'main');
  const head = await real('rev-parse', 'HEAD');
  await real('config', 'branch.main.merge', 'refs/heads/missing');
  await real('tag', 'refs/remotes/origin/missing', tip);
  await real('update-ref', 'refs/remotes/origin/missing/child', tip);

  await assert.rejects(
    fastForward(real, 'main'),
    /no commit at the exact fast-forward ref/,
  );

  assert.equal(await real('rev-parse', 'HEAD'), head);
});

test('fastForward refuses a base committed ahead during its ancestry read', async () => {
  const { root, checkout, other } = await merged();
  await git(checkout, 'switch', 'main');
  await merge(other, 'feat/x');
  const target = await git(other, 'rev-parse', 'HEAD');
  const marker = join(root, 'advanced');
  const progress: CheckoutProgress = {};

  const result = await withGit(
    root,
    ['merge-base'],
    `if (args[0] === 'merge-base' && !existsSync(${JSON.stringify(marker)})) {
  writeFileSync(${JSON.stringify(marker)}, '');
  if (run([...${JSON.stringify(identity)}, 'merge', '--ff-only', ${JSON.stringify(target)}], 'ignore').status) process.exit(1);
  if (run([...${JSON.stringify(identity)}, 'commit', '--allow-empty', '-m', 'competing'], 'ignore').status) process.exit(1);
}`,
    () => fastForward(gitIn(checkout), 'main', progress),
  );

  assert.equal(result, false);
  const head = await git(checkout, 'rev-parse', 'HEAD');
  assert.notEqual(head, target);
  assert.equal(await git(checkout, 'rev-parse', 'HEAD~1'), target);
  assert.equal(await git(checkout, 'branch', '--show-current'), 'main');
  assert.equal(progress.head, undefined);
  assert.equal(progress.target, undefined);
  assert.equal(progress.done, undefined);
});

test('a switch after the last unlocked status preserves both branches and the new checkout', async () => {
  const { checkout, other } = await merged();
  await git(checkout, 'switch', 'main');
  const head = await git(checkout, 'rev-parse', 'HEAD');
  await git(checkout, 'branch', 'other');
  await merge(other, 'feat/x');
  const real = gitIn(checkout);
  let reads = 0;

  const switching = Object.assign(
    async (...args: string[]) => {
      const output = await real(...args);

      if (args.includes('status') && ++reads === 2)
        await real('switch', 'other');

      return output;
    },
    { cwd: checkout, signal: undefined },
  );

  assert.equal(await fastForward(switching, 'main'), false);
  assert.equal(await git(checkout, 'branch', '--show-current'), 'other');

  for (const branch of ['main', 'other'])
    assert.equal(await git(checkout, 'rev-parse', branch), head);

  assert.equal(await git(checkout, 'status', '--short'), '');
  assert.equal(await exists(join(checkout, 'x.txt')), false);
});

for (const replacement of ['', 'old', 'old/keep'])
  test(`a failed ref commit ${replacement ? `preserves a recreated ignored ${replacement}` : 'restores the checkout and releases the index for retry'}`, async () => {
    vi.stubEnv('GIT_DEFAULT_REF_FORMAT', 'files');

    onTestFinished(() => {
      vi.unstubAllEnvs();
    });

    const { root, checkout, other } = await freshMerged({ old: 'original' });
    await git(checkout, 'switch', 'main');
    const head = await git(checkout, 'rev-parse', 'HEAD');
    await writeFile(join(checkout, '.git/info/exclude'), 'old\n');
    await git(other, 'rm', 'old');
    await git(other, 'commit', '-m', 'remove old');
    await merge(other, 'feat/x');
    const progress: CheckoutProgress = {};

    await assert.rejects(
      withGit(
        root,
        ['hook'],
        String.raw`
if (args.includes('prepared')) {
  if (readFileSync('x.txt', 'utf8') !== 'x\n') process.exit(2);
  if (${replacement === 'old/keep'}) require('node:fs').mkdirSync('old');
  if (${!!replacement}) writeFileSync(${JSON.stringify(replacement)}, 'local');
  require('node:fs').renameSync('.git/refs/heads/main.lock', '.git/refused');
  process.exit(0);
}`,
        () => fastForward(gitIn(checkout), 'main', progress),
      ),
      /update-ref .*--stdin/,
    );

    assert.equal(progress.done, undefined);
    assert.equal(await git(checkout, 'rev-parse', 'HEAD'), head);

    assert.equal(
      await readFile(join(checkout, replacement || 'old'), 'utf8'),
      replacement ? 'local' : 'original',
    );

    assert.equal(await exists(join(checkout, 'x.txt')), false);

    if (replacement) return;

    assert.equal(await git(checkout, 'status', '--short'), '');
    assert.equal(await fastForward(gitIn(checkout), 'main', progress), true);
    assert.equal(await readFile(join(checkout, 'x.txt'), 'utf8'), 'x\n');
  });

test('a ref command that exits during rollback leaves the checkout locked until restoration finishes', async () => {
  const { checkout, other } = await merged();
  await git(checkout, 'switch', 'main');
  await merge(other, 'feat/x');
  await git(checkout, 'fetch');
  const target = await git(checkout, 'rev-parse', 'origin/main');
  const hooks = join(checkout, '.git/hooks');
  await git(checkout, 'config', 'core.hooksPath', hooks);

  await writeFile(
    join(hooks, 'reference-transaction'),
    '#!/bin/sh\n[ "$1" != prepared ]\n',
    { mode: 0o755 },
  );

  let ref: ChildProcess | undefined;
  let interrupted = false;

  const observe = (event: unknown) => {
    const { process: child, options } = event as {
      process: ChildProcess;
      options: { cwd?: string };
    };

    if (options.cwd !== checkout) return;

    if (
      child.spawnargs.includes('update-ref') &&
      child.spawnargs.includes('--stdin')
    )
      ref = child;
  };

  const channel = 'tracing:child_process.spawn:start';
  const unlink = files.unlink;
  let locked = false;

  const watch = vi.spyOn(files, 'unlink').mockImplementation(async (path) => {
    if (path === join(checkout, 'x.txt') && ref) {
      const exited = Promise.withResolvers<void>();
      ref.once('close', () => exited.resolve());
      interrupted = ref.kill('SIGTERM');

      if (interrupted) await exited.promise;

      locked = await exists(join(checkout, '.git/index.lock'));
    }

    return unlink(path);
  });

  syncBuiltinESMExports();
  subscribe(channel, observe);

  try {
    await assert.rejects(
      fastForward(
        gitIn(checkout),
        'main',
        {},
        await prefetched(checkout, target),
      ),
    );
  } finally {
    unsubscribe(channel, observe);
    watch.mockRestore();
    syncBuiltinESMExports();
  }

  assert.ok(interrupted);
  assert.ok(locked);
  assert.equal(await exists(join(checkout, 'x.txt')), false);
  assert.equal(await exists(join(checkout, '.git/index.lock')), false);
});

test('rollback restores a nested tree and a symlink and removes a new gitlink directory', async () => {
  const root = await scratch('checkout-paths-');
  await git(root, 'init');
  await write(join(root, 'a/b/c'), 'nested');
  await writeFile(join(root, 'Name'), 'case');
  await symlink('Name', join(root, 'link'));
  await git(root, 'add', '.');
  await git(root, 'commit', '-m', 'old');
  const head = await git(root, 'rev-parse', 'HEAD');
  await git(root, 'switch', '-c', 'next');
  await git(root, 'rm', 'a/b/c', 'link');
  await writeFile(join(root, 'a'), 'file');
  await git(root, 'mv', 'Name', 'name');
  await symlink('missing', join(root, 'link'));
  await symlink('name', join(root, 'live'));
  await git(root, 'add', '.');

  await git(
    root,
    'update-index',
    '--add',
    '--cacheinfo',
    '160000,' + head + ',module',
  );

  await git(root, 'commit', '-m', 'new');
  const target = await git(root, 'rev-parse', 'HEAD');
  await git(root, 'switch', 'main');
  await git(root, 'branch', '--set-upstream-to=next');
  const fetched = await prefetched(root, target, 'next');
  const attempt = () => fastForward(gitIn(root), 'main', {}, fetched);
  const hook = join(root, '.git/hooks/reference-transaction');
  await git(root, 'config', 'core.hooksPath', join(root, '.git/hooks'));

  await writeFile(
    hook,
    '#!/bin/sh\nif [ "$1" = prepared ]; then test -d module && echo seen > observed; exit 1; fi\n',
    { mode: 0o755 },
  );

  await assert.rejects(attempt(), /reference-transaction/);
  assert.equal(await readFile(join(root, 'observed'), 'utf8'), 'seen\n');
  assert.equal(await exists(join(root, 'module')), false);
  assert.equal(await readlink(join(root, 'link')), 'Name');
  assert.equal(await readFile(join(root, 'a/b/c'), 'utf8'), 'nested');
  assert.ok((await readdir(root)).includes('Name'));
  await rename(hook, hook + '.off');
  await writeFile(join(root, 'a/b/local'), 'keep');
  await assert.rejects(attempt(), /ENOTEMPTY|EEXIST/);
  assert.equal(await readFile(join(root, 'a/b/local'), 'utf8'), 'keep');
  assert.equal(await readFile(join(root, 'a/b/c'), 'utf8'), 'nested');
  await rename(join(root, 'a/b/local'), join(root, 'local'));
  assert.equal(await attempt(), true);
  assert.deepEqual(await readdir(join(root, 'module')), []);
  assert.equal(await readlink(join(root, 'link')), 'missing');
  assert.equal(await readlink(join(root, 'live')), 'name');
  assert.equal(await readFile(join(root, 'a'), 'utf8'), 'file');
  assert.ok((await readdir(root)).includes('name'));
  assert.equal(await git(root, 'status', '--short', '-uno'), '');
});

test('a vanished output during rollback does not strand unrelated backups', async () => {
  const { checkout, other } = await merged({ tracked: 'old' });
  await git(checkout, 'switch', 'main');
  await writeFile(join(other, 'tracked'), 'new');
  await git(other, 'commit', '-am', 'update');
  await merge(other, 'feat/x');
  await git(checkout, 'fetch');
  const target = await git(other, 'rev-parse', 'HEAD');
  const hooks = join(checkout, '.git/hooks');
  await git(checkout, 'config', 'core.hooksPath', hooks);

  await writeFile(
    join(hooks, 'reference-transaction'),
    '#!/bin/sh\n[ "$1" != prepared ]\n',
    { mode: 0o755 },
  );

  const unlink = files.unlink;
  const moved = join(checkout, 'moved');

  const spy = vi.spyOn(files, 'unlink').mockImplementation(async (path) => {
    if (path === join(checkout, 'x.txt')) await rename(path, moved);

    return unlink(path);
  });

  syncBuiltinESMExports();

  try {
    await assert.rejects(
      fastForward(
        gitIn(checkout),
        'main',
        {},
        await prefetched(checkout, target),
      ),
      /reference-transaction/,
    );
  } finally {
    spy.mockRestore();
    syncBuiltinESMExports();
  }

  assert.equal(await readFile(moved, 'utf8'), 'x\n');
  assert.equal(await readFile(join(checkout, 'tracked'), 'utf8'), 'old');
});

test('a base that tracks nothing fetches from its named remote the module commit the new tip records', async () => {
  const root = await scratch('named-module-');
  const allow = ['-c', 'protocol.file.allow=always'];
  const origin = join(root, 'origin.git');
  const modules = join(root, 'module.git');
  await git(root, 'init', '--bare', origin);
  await git(root, 'init', '--bare', modules);
  const module = join(root, 'module');
  await git(root, 'clone', modules, module);
  await git(module, 'commit', '--allow-empty', '-m', 'old');
  await git(module, 'push', 'origin', 'HEAD:main');
  const writer = join(root, 'writer');
  await git(root, 'clone', origin, writer);
  await git(writer, ...allow, 'submodule', 'add', modules, 'sub');
  await git(writer, 'commit', '-m', 'start');
  await git(writer, 'push', 'origin', 'HEAD:main');
  const checkout = join(root, 'checkout');
  await git(root, ...allow, 'clone', '--recurse-submodules', origin, checkout);
  await git(checkout, 'branch', '--unset-upstream', 'main');
  await git(checkout, 'remote', 'rename', 'origin', 'up');
  await git(join(checkout, 'sub'), 'config', 'protocol.file.allow', 'always');
  await git(module, 'commit', '--allow-empty', '-m', 'new');
  await git(module, 'push', 'origin', 'HEAD:main');
  const next = await git(module, 'rev-parse', 'HEAD');
  await git(join(writer, 'sub'), 'pull', 'origin', 'main');
  await git(writer, 'commit', '-am', 'update');
  await git(writer, 'push', 'origin', 'HEAD:main');
  await fastForward(gitIn(checkout), 'main', {}, undefined, 'up');

  assert.equal(
    await git(checkout, 'rev-parse', 'HEAD'),
    await git(writer, 'rev-parse', 'HEAD'),
  );

  // a fetch with --porcelain skips submodules, so the module would lack it
  await git(join(checkout, 'sub'), 'cat-file', '-e', `${next}^{commit}`);
});

test('a recursive gitlink change leaves the initialized module bound to its original directory', async () => {
  const root = await scratch('recursive-link-');
  await git(root, 'init');
  const module = join(root, 'sub');
  await git(root, 'init', 'sub');
  await writeFile(join(module, 'value'), 'old');
  await git(module, 'add', '.');
  await git(module, 'commit', '-m', 'old');

  await git(
    root,
    '-c',
    'protocol.file.allow=always',
    'submodule',
    'add',
    './sub',
    'sub',
  );

  await git(root, 'submodule', 'absorbgitdirs');
  await git(root, 'commit', '-am', 'start');
  const head = await git(root, 'rev-parse', 'HEAD');
  await git(root, 'switch', '-c', 'next');
  await writeFile(join(module, 'value'), 'new');
  await git(module, 'commit', '-am', 'new');
  await git(root, 'commit', '-am', 'update');
  const target = await git(root, 'rev-parse', 'HEAD');
  await git(root, 'switch', '--recurse-submodules', 'main');
  await git(root, 'branch', '--set-upstream-to=next');
  await git(root, 'config', 'submodule.recurse', 'true');
  const link = await readFile(join(module, '.git'), 'utf8');

  await assert.rejects(
    fastForward(
      gitIn(root),
      'main',
      {},
      await prefetched(root, target, 'next'),
    ),
    /recursive submodule/,
  );

  assert.equal(await readFile(join(module, '.git'), 'utf8'), link);
  assert.equal(await git(root, 'rev-parse', 'HEAD'), head);
  assert.equal(await git(module, 'status', '--short'), '');
  assert.equal(await readFile(join(module, 'value'), 'utf8'), 'old');
});

test('a prepared veto restores converted files without running filters again and keeps an identical replacement', async () => {
  const { checkout, other } = await merged({ tracked: 'old' });
  await git(checkout, 'switch', 'main');
  const head = await git(checkout, 'rev-parse', 'HEAD');
  await writeFile(join(other, 'tracked'), 'new');
  await writeFile(join(other, 'added'), 'line\n');
  await git(other, 'add', '.');
  await git(other, 'commit', '-m', 'update');
  await merge(other, 'feat/x');

  await writeFile(
    join(checkout, '.git/info/attributes'),
    'tracked filter=check\nadded text eol=crlf\n',
  );

  await git(
    checkout,
    'config',
    'filter.check.smudge',
    'if grep -q old; then echo failed >> reran; exit 2; else printf new; fi',
  );

  await git(checkout, 'config', 'filter.check.clean', 'cat');
  await git(checkout, 'config', 'filter.check.required', 'true');
  const hooks = join(checkout, '.git/hooks');
  await git(checkout, 'config', 'core.hooksPath', hooks);

  await writeFile(
    join(hooks, 'reference-transaction'),
    `#!/bin/sh
if [ "$1" = prepared ] && grep -q ' refs/heads/main$'; then
  cp added observed
  cp x.txt copy && mv copy x.txt
  exit 1
fi
`,
    { mode: 0o755 },
  );

  await assert.rejects(
    fastForward(gitIn(checkout), 'main'),
    /reference-transaction/,
  );

  assert.equal(await git(checkout, 'rev-parse', 'HEAD'), head);
  assert.equal(await readFile(join(checkout, 'observed'), 'utf8'), 'line\r\n');
  assert.equal(await exists(join(checkout, 'added')), false);
  assert.equal(await readFile(join(checkout, 'x.txt'), 'utf8'), 'x\n');
  assert.equal(await readFile(join(checkout, 'tracked'), 'utf8'), 'old');
  assert.equal(await exists(join(checkout, 'reran')), false);
});

test('a Git input failure preserves a null rejection after successful EOF', async () => {
  await assert.rejects(
    commands.runCommand(
      'cat',
      [],
      { cwd: process.cwd(), timeout: 5000 },
      async () => {
        throw null;
      },
    ),
    (reason) => reason === null,
  );
});

test('the build guard distinguishes permanent Git errors from lock contention', async () => {
  const { checkout, root } = await merged();
  await git(checkout, 'switch', 'main');
  const head = await git(checkout, 'rev-parse', 'HEAD');

  await assert.rejects(
    withGit(
      root,
      ['update-ref'],
      `
if(args.includes('--stdin')){console.error('permission denied');process.exit(77);}
`,
      () =>
        guardBuild(gitIn(checkout), 'main', head, async () =>
          assert.fail('started build'),
        ),
    ),
    /77: permission denied/,
  );

  assert.equal(await exists(join(checkout, '.git/index.lock')), false);
});

test('a redirected config cannot re-enable a reference hook containing an equals sign', async (t) => {
  const { checkout } = await merged();
  await git(checkout, 'switch', 'main');

  await git(
    checkout,
    'config',
    'hook.test=guard.event',
    'reference-transaction',
  );

  await git(
    checkout,
    'config',
    'hook.test=guard.command',
    'echo ran >> events',
  );

  const listed = await git(
    checkout,
    'hook',
    'list',
    'reference-transaction',
  ).catch((error: { code: number }) => {
    if (error.code !== 129) throw error;

    return '';
  });

  if (!listed) t.skip('requires configured hooks');

  const head = await git(checkout, 'rev-parse', 'HEAD');
  vi.stubEnv('GIT_CONFIG', '/dev/null');

  t.onTestFinished(() => {
    vi.unstubAllEnvs();
  });

  assert.equal(
    await guardBuild(gitIn(checkout), 'main', head, async () => {}),
    'built',
  );

  assert.equal(await exists(join(checkout, 'events')), false);
});

test('a preparing hook can veto a moving transaction before it takes the ref lock', async (t) => {
  const { checkout, other } = await merged();
  await git(checkout, 'switch', 'main');
  const head = await git(checkout, 'rev-parse', 'HEAD');
  await merge(other, 'feat/x');
  await git(checkout, 'fetch');
  const target = await git(checkout, 'rev-parse', 'origin/main');
  const hooks = join(checkout, '.git/hooks');
  await git(checkout, 'config', 'core.hooksPath', hooks);

  await writeFile(
    join(hooks, 'reference-transaction'),
    `#!/bin/sh
echo "$1" >> phases
if [ "$1" = preparing ]; then
  cat > updates
  exit 1
fi
`,
    { mode: 0o755 },
  );

  const result = await fastForward(
    gitIn(checkout),
    'main',
    {},
    await prefetched(checkout, target),
  ).catch((error: unknown) => error);

  const phases = await readFile(join(checkout, 'phases'), 'utf8');

  if (
    !phases.includes('preparing') &&
    !(await git(checkout, 'version')).match(/version 2\.(?:5[4-9]|[6-9]\d)/)
  )
    t.skip('requires the preparing hook phase');

  assert.ok(result instanceof Error);
  assert.equal(phases, 'preparing\naborted\n');
  const entered = join(checkout, 'entered');
  await writeFile(entered, '');

  await writeFile(
    join(hooks, 'reference-transaction'),
    '#!/bin/sh\nif [ "$1" = preparing ]; then mkfifo blocked && echo ready >entered && cat blocked; fi\n',
  );

  const controller = new AbortController();

  const stopped = assert.rejects(
    fastForward(
      gitIn(checkout, controller.signal),
      'main',
      {},
      await prefetched(checkout, target),
    ),
    (reason) => reason === null,
  );

  try {
    await Promise.race([
      written(
        entered,
        async () => (await readFile(entered, 'utf8')) === 'ready\n',
        t.signal,
      ),
      stopped.then(() => assert.fail('preparation ended early')),
    ]);
  } finally {
    controller.abort(null);
    await stopped;
  }

  assert.equal(await exists(join(checkout, '.git/index.lock')), false);

  assert.ok(
    (await readFile(join(checkout, 'updates'), 'utf8')).includes(
      `${head} ${target} HEAD\n`,
    ),
  );

  assert.equal(await git(checkout, 'rev-parse', 'HEAD'), head);
  assert.equal(await exists(join(checkout, 'x.txt')), false);
});

for (const confirmed of [true, false])
  test(`a lost acknowledgement ${confirmed ? 'dispatches the committed hooks' : 'waits for guarded validation without a hook verdict'}`, async () => {
    const { root, checkout, other } = await merged();
    await git(checkout, 'switch', 'main');
    await merge(other, 'feat/x');
    await git(checkout, 'fetch');
    const target = await git(checkout, 'rev-parse', 'origin/main');
    const hooks = join(checkout, '.git/hooks');
    await git(checkout, 'config', 'core.hooksPath', hooks);

    await writeFile(
      join(hooks, 'reference-transaction'),
      '#!/bin/sh\ncase "$1" in committed|aborted) echo "$1" >> events ;; esac\n',
      { mode: 0o755 },
    );

    await writeFile(
      join(hooks, 'post-merge'),
      '#!/bin/sh\necho post >> events\n',
      { mode: 0o755 },
    );

    const progress: CheckoutProgress = {};
    const fetched = await prefetched(checkout, target);

    const attempt = () =>
      fastForward(gitIn(checkout), 'main', progress, fetched);

    const result = await withGit(
      root,
      ['update-ref'],
      `
if(args.includes('--stdin')){
  if(run(args).status) process.exit(2);
  if(!${confirmed}){
    const path=args.find(arg=>arg.startsWith('core.hooksPath=')).split('=')[1];
    require('node:fs').renameSync(path+'/reference-transaction.committed',path+'/lost');
  }
  process.exit(1);
}
`,
      attempt,
    );

    assert.equal(result, confirmed);
    assert.equal(await git(checkout, 'rev-parse', 'HEAD'), target);

    if (confirmed)
      assert.equal(
        await readFile(join(checkout, 'events'), 'utf8'),
        'committed\npost\n',
      );
    else {
      reconcilePull(progress, target);
      assert.equal(progress.done, undefined);
      assert.equal(progress.phase, 'unconfirmed');
      assert.equal(await attempt(), true);
      assert.equal(await exists(join(checkout, 'events')), false);
    }

    assert.equal(progress.done, true);
  });

test('a reftable fast-forward records ORIG_HEAD in the same update', async (t) => {
  vi.stubEnv('GIT_DEFAULT_REF_FORMAT', 'reftable');

  onTestFinished(() => {
    vi.unstubAllEnvs();
  });

  const { checkout, other } = await freshMerged();

  if ((await git(checkout, 'rev-parse', '--show-ref-format')) !== 'reftable')
    t.skip('requires reftable support');

  await git(checkout, 'switch', 'main');
  const head = await git(checkout, 'rev-parse', 'HEAD');
  await merge(other, 'feat/x');
  const hooks = join(checkout, '.git/hooks');
  await git(checkout, 'config', 'core.hooksPath', hooks);

  await writeFile(
    join(hooks, 'reference-transaction'),
    `#!/bin/sh
if [ "$1" = committed ]; then
  echo transaction >> updates
  cat >> updates
fi
`,
    { mode: 0o755 },
  );

  assert.equal(await fastForward(gitIn(checkout), 'main'), true);
  assert.equal(await git(checkout, 'rev-parse', 'ORIG_HEAD'), head);
  const next = await git(other, 'rev-parse', 'HEAD');
  assert.equal(await git(checkout, 'rev-parse', 'HEAD'), next);

  const updates = (await readFile(join(checkout, 'updates'), 'utf8')).split(
    'transaction\n',
  );

  const commits = updates.filter(
    (update) =>
      update.includes(' refs/heads/main\n') || update.includes(' ORIG_HEAD\n'),
  );

  const stackLock = join(checkout, '.git/reftable/tables.list.lock');
  await git(checkout, 'config', 'reftable.lockTimeout', '0');
  await writeFile(stackLock, 'busy');

  assert.equal(
    await guardBuild(gitIn(checkout), 'main', next, async () =>
      assert.fail('started build'),
    ),
    'busy',
  );

  await assert.rejects(
    fastForward(gitIn(checkout), 'main', {}, await prefetched(checkout, next)),
    /reference is locked/,
  );

  assert.equal(await readFile(stackLock, 'utf8'), 'busy');
  assert.equal(commits.length, 1);
  assert.ok(commits[0]!.includes(`${head} ${next} refs/heads/main\n`));
  assert.ok(commits[0]!.includes(` ${head} ORIG_HEAD\n`));
});

test('sparse advances propose the full tree once and same-tip checks send no branch events', async () => {
  const { checkout, other } = await merged({ 'excluded/start': 'start' });
  await git(checkout, 'switch', 'main');
  await git(checkout, 'sparse-checkout', 'set', 'included');

  await writeFile(
    join(checkout, '.git/info/attributes'),
    '.gitignore filter=unchanged\n',
  );

  await git(checkout, 'config', 'filter.unchanged.smudge', 'false');
  await git(checkout, 'config', 'filter.unchanged.clean', 'cat');
  await git(checkout, 'config', 'filter.unchanged.required', 'true');
  await write(join(other, 'excluded/end'), 'end');
  await git(other, 'add', '.');
  await git(other, 'commit', '-m', 'add excluded file');
  await merge(other, 'feat/x');
  const hooks = join(checkout, '.git/hooks');
  await git(checkout, 'config', 'core.hooksPath', hooks);

  await writeFile(
    join(hooks, 'reference-transaction'),
    `#!/bin/sh
set -e
[ "$1" = prepared ] || exit 0
while read -r old new ref; do
  [ "$ref" = refs/heads/main ] || continue
  git diff --cached --quiet "$new"
  git diff --quiet
  echo "$new" >> proposed
done
`,
    { mode: 0o755 },
  );

  assert.equal(await fastForward(gitIn(checkout), 'main'), true);
  assert.equal(await fastForward(gitIn(checkout), 'main'), true);
  const next = await git(other, 'rev-parse', 'HEAD');
  assert.equal(await readFile(join(checkout, 'proposed'), 'utf8'), `${next}\n`);
  assert.equal(await exists(join(checkout, 'excluded/end')), false);
});

test('checkout honors local attributes and leaves a readable split-index checkout', async () => {
  const { checkout, other } = await merged();
  await git(checkout, 'switch', 'main');
  await git(checkout, 'config', 'core.splitIndex', 'true');
  await git(checkout, 'update-index', '--split-index');

  await writeFile(
    join(checkout, '.git/info/attributes'),
    'x.txt text eol=crlf\n',
  );

  await merge(other, 'feat/x');
  assert.equal(await fastForward(gitIn(checkout), 'main'), true);
  assert.equal(await readFile(join(checkout, 'x.txt'), 'utf8'), 'x\r\n');
  assert.equal(await git(checkout, 'status', '--short'), '');
});

test('a strategy that suppresses fast-forward leaves the checkout intact', async () => {
  const { checkout, other } = await merged();
  await git(checkout, 'switch', 'main');
  const head = await git(checkout, 'rev-parse', 'HEAD');
  await merge(other, 'feat/x');
  await git(checkout, 'config', 'branch.main.mergeOptions', '-s ours');
  await assert.rejects(fastForward(gitIn(checkout), 'main'), /strategy/);
  assert.equal(await git(checkout, 'rev-parse', 'HEAD'), head);
  assert.equal(await exists(join(checkout, 'x.txt')), false);
  assert.equal(await git(checkout, 'status', '--short'), '');
});

test('a process filter enters the real checkout with a literal percent in its path', async () => {
  const { checkout, other } = await merged();
  await git(checkout, 'switch', 'main');
  await merge(other, 'feat/x');
  const root = checkout + '%dir';
  await rename(checkout, root);
  await writeFile(join(root, '.git/info/attributes'), 'x.txt filter=probe\n');

  // negotiate filter protocol v2 without advertising any conversions.
  await git(
    root,
    'config',
    'filter.probe.process',
    'pwd > filter.cwd; printf "0016git-filter-server\\n000eversion=2\\n00000000"; cat >/dev/null',
  );

  assert.equal(await fastForward(gitIn(root), 'main'), true);

  assert.equal(
    (await readFile(join(root, 'filter.cwd'), 'utf8')).trim(),
    await git(root, 'rev-parse', '--show-toplevel'),
  );
});

test.each(['-m "note -s ours"', "--mess '-sours'", "-F 'merge message.txt'"])(
  'merge option %s accepts checkout-relative messages without selecting a strategy',
  async (options) => {
    const { checkout, other } = await merged();
    await git(checkout, 'switch', 'main');
    await merge(other, 'feat/x');
    await writeFile(join(checkout, 'merge message.txt'), 'message');
    await git(checkout, 'config', 'branch.main.mergeOptions', options);
    assert.equal(await fastForward(gitIn(checkout), 'main'), true);

    assert.equal(
      await git(checkout, 'rev-parse', 'HEAD'),
      await git(other, 'rev-parse', 'HEAD'),
    );
  },
);

test('explicit strategies take precedence and an unchanged tip needs no strategy', async () => {
  const { checkout, other } = await merged();
  await git(checkout, 'switch', 'main');
  await merge(other, 'feat/x');
  await git(checkout, 'config', 'pull.twohead', 'ours');
  await git(checkout, 'config', 'branch.main.mergeOptions', '-qs ort');
  await git(checkout, 'config', 'alias.example', 'a\rb');
  assert.equal(await fastForward(gitIn(checkout), 'main'), true);

  assert.equal(
    await git(checkout, 'rev-parse', 'HEAD'),
    await git(other, 'rev-parse', 'HEAD'),
  );

  await git(checkout, 'config', 'branch.main.mergeOptions', '-s ours');
  assert.equal(await fastForward(gitIn(checkout), 'main'), true);
});

test('cancelling a smudge filter restores the tracked file and releases the checkout', async ({
  signal,
}) => {
  const { checkout, other } = await merged({ tracked: 'original' });
  await git(checkout, 'switch', 'main');
  const head = await git(checkout, 'rev-parse', 'HEAD');
  await writeFile(join(other, 'a-first'), 'first');
  await writeFile(join(other, 'b-local'), 'local');
  await git(other, 'add', 'a-first', 'b-local');
  await writeFile(join(other, 'tracked'), 'new');
  await git(checkout, 'config', 'diff.relative', 'true');
  await write(join(checkout, 'nested/keep'), '');
  await git(other, 'commit', '-am', 'update tracked file');
  await git(other, 'push');
  const marker = join(checkout, 'entered');
  await writeFile(marker, '');

  await writeFile(
    join(checkout, '.git/info/attributes'),
    'tracked filter=blocked\na-first text eol=crlf\n',
  );

  await git(
    checkout,
    'config',
    'filter.blocked.smudge',
    'mkfifo blocked && echo ready >entered && cat blocked',
  );

  const abort = new AbortController();

  const stopped = assert.rejects(
    fastForward(gitIn(join(checkout, 'nested'), abort.signal), 'main'),
    (error) => error === abort.signal.reason,
  );

  try {
    await Promise.race([
      written(
        marker,
        async () => (await readFile(marker, 'utf8')) === 'ready\n',
        signal,
      ),
      stopped.then(() => assert.fail('checkout exited before the filter ran')),
    ]);

    assert.equal(await exists(join(checkout, 'a-first')), false);
    assert.equal(await readFile(join(checkout, 'tracked'), 'utf8'), 'original');
    await writeFile(join(checkout, 'copy'), 'local');
    await rename(join(checkout, 'copy'), join(checkout, 'b-local'));
  } finally {
    abort.abort();
    await stopped;
  }

  assert.equal(await git(checkout, 'rev-parse', 'HEAD'), head);
  assert.equal(await exists(join(checkout, 'a-first')), false);
  assert.equal(await readFile(join(checkout, 'b-local'), 'utf8'), 'local');
  assert.equal(await readFile(join(checkout, 'tracked'), 'utf8'), 'original');
  assert.equal(await exists(join(checkout, '.git/index.lock')), false);
});

async function guardedCheckout() {
  vi.stubEnv('GIT_DEFAULT_REF_FORMAT', 'files');

  onTestFinished(() => {
    vi.unstubAllEnvs();
  });

  const { checkout } = await freshMerged();
  await git(checkout, 'switch', 'main');

  return checkout;
}

for (const phase of ['preparing', 'releasing'])
  test(`a stall while ${phase} the HEAD guard reports a timeout and releases the index`, async () => {
    const checkout = await guardedCheckout();
    const run = commands.runCommand;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

    vi.spyOn(commands, 'runCommand').mockImplementation(
      async (command, args, options, input) => {
        if (!input || options.timeout !== 0)
          return run(command, args, options, input);

        if (phase === 'releasing') {
          const output = new PassThrough();
          const sent = input(new PassThrough(), output);
          output.write('prepare: ok\nabort: ok\n');
          await sent;
        }

        vi.advanceTimersByTime(60_000);
        assert.ok(options.signal?.aborted);

        throw options.signal.reason;
      },
    );

    await assert.rejects(
      fastForward(gitIn(checkout), 'main'),
      new RegExp(`Timed out ${phase} the Git HEAD guard`),
    );

    assert.equal(await exists(join(checkout, '.git/index.lock')), false);
  });

for (const cause of ['guard exit', 'caller deadline'])
  test(`${cause} waits for the ORIG_HEAD command to stop before unlocking the index`, async () => {
    const checkout = await guardedCheckout();
    const controller = new AbortController();
    const run = commands.runCommand;
    const entered = Promise.withResolvers<void>();
    const failure = new Error('guard exited');
    const reason = new NativeStop({ deadline: performance.now() });
    const lock = join(checkout, '.git/index.lock');
    const order: string[] = [];
    const unlink = files.unlink;

    const watch = vi.spyOn(files, 'unlink').mockImplementation((path) => {
      if (path === lock) order.push('unlock');

      return unlink(path);
    });

    syncBuiltinESMExports();

    onTestFinished(() => {
      watch.mockRestore();
      syncBuiltinESMExports();
    });

    vi.spyOn(commands, 'runCommand').mockImplementation(
      async (command, args, options, input) => {
        if (!input || !args.includes('update-ref'))
          return run(command, args, options, input);

        if (options.timeout === 0) {
          const output = new PassThrough();
          const sent = input(new PassThrough(), output);
          output.write('prepare: ok\n');
          await Promise.race([entered.promise, sent]);

          if (cause === 'guard exit') {
            void sent.catch(() => {});

            throw failure;
          }

          controller.abort(reason);
          await sent;
          assert.fail('the cancelled command committed');
        }

        const signal = options.signal!;
        const stopped = Promise.withResolvers<void>();

        signal.addEventListener('abort', () => stopped.resolve(), {
          once: true,
        });

        entered.resolve();
        await stopped.promise;
        assert.equal(stopOptions(signal), undefined);
        await new Promise<void>((resolve) => setImmediate(resolve));
        order.push('settled');

        throw signal.reason;
      },
    );

    await assert.rejects(
      fastForward(gitIn(checkout, controller.signal), 'main'),
      (error) => error === (cause === 'guard exit' ? failure : reason),
    );

    assert.deepEqual(order, ['settled', 'unlock']);
    assert.equal(await exists(lock), false);
  });

for (const replacement of ['direct', 'symbolic'])
  test(`an up-to-date pull keeps a competing ${replacement} ORIG_HEAD and completes`, async () => {
    vi.stubEnv('GIT_DEFAULT_REF_FORMAT', 'files');

    onTestFinished(() => {
      vi.unstubAllEnvs();
    });

    const { root, checkout, tip } = await freshMerged();
    await git(checkout, 'switch', 'main');
    const head = await git(checkout, 'rev-parse', 'HEAD');

    if (replacement === 'symbolic')
      await git(checkout, 'update-ref', 'ORIG_HEAD', tip);
    else await git(checkout, 'tag', 'ORIG_HEAD', tip);

    const command =
      replacement === 'symbolic'
        ? ['symbolic-ref', 'ORIG_HEAD', 'refs/heads/feat/x']
        : ['update-ref', 'ORIG_HEAD', tip];

    const progress: CheckoutProgress = {};

    const result = await withGit(
      root,
      ['update-ref'],
      `if (existsSync('.git/HEAD.lock') &&
    run(${JSON.stringify([...identity, ...command])}).status !== 0) process.exit(1);`,
      () => fastForward(gitIn(checkout), 'main', progress),
    );

    assert.equal(result, true);
    assert.equal(progress.done, true);
    assert.equal(await git(checkout, 'rev-parse', 'HEAD'), head);
    await git(checkout, 'show-ref', '--exists', 'ORIG_HEAD');
    assert.equal(await git(checkout, 'rev-parse', 'ORIG_HEAD'), tip);

    if (replacement === 'symbolic')
      assert.equal(
        await git(checkout, 'symbolic-ref', 'ORIG_HEAD'),
        'refs/heads/feat/x',
      );
  });

test('a soft reset cannot move HEAD while an up-to-date pull publishes ORIG_HEAD', async () => {
  vi.stubEnv('GIT_DEFAULT_REF_FORMAT', 'files');

  onTestFinished(() => {
    vi.unstubAllEnvs();
  });

  const { checkout } = await freshMerged();
  await git(checkout, 'switch', 'main');
  const head = await git(checkout, 'rev-parse', 'HEAD');
  const next = await git(checkout, 'commit-tree', 'HEAD^{tree}', '-m', 'next');

  const reset = () =>
    git(checkout, '-c', 'core.filesRefLockTimeout=0', 'reset', '--soft', next);

  const lstat = files.lstat;
  let attempted = false;

  const watch = vi
    .spyOn(files, 'lstat')
    .mockImplementation(async (path, options) => {
      if (
        path === join(checkout, '.git/ORIG_HEAD') &&
        (await exists(path + '.lock'))
      ) {
        attempted = true;
        await assert.rejects(reset(), /HEAD\.lock/);
      }

      return lstat(path, options);
    });

  syncBuiltinESMExports();

  try {
    assert.equal(await fastForward(gitIn(checkout), 'main'), true);
  } finally {
    watch.mockRestore();
    syncBuiltinESMExports();
  }

  assert.equal(attempted, true);
  assert.equal(await git(checkout, 'rev-parse', 'HEAD'), head);
  assert.equal(await git(checkout, 'rev-parse', 'ORIG_HEAD'), head);
  await reset();
  assert.equal(await git(checkout, 'rev-parse', 'HEAD'), next);
  assert.equal(await git(checkout, 'rev-parse', 'ORIG_HEAD'), head);
});

test('an up-to-date pull replaces a dangling ORIG_HEAD without creating its target', async () => {
  const { checkout } = await merged();
  await git(checkout, 'switch', 'main');
  const head = await git(checkout, 'rev-parse', 'HEAD');
  await git(checkout, 'symbolic-ref', 'ORIG_HEAD', 'refs/heads/missing');
  assert.equal(await fastForward(gitIn(checkout), 'main'), true);
  assert.equal(await git(checkout, 'rev-parse', 'ORIG_HEAD'), head);
  assert.equal(await git(checkout, 'branch', '--list', 'missing'), '');
});

test('an up-to-date pull replaces a recovery point whose object was pruned', async () => {
  vi.stubEnv('GIT_DEFAULT_REF_FORMAT', 'files');

  onTestFinished(() => {
    vi.unstubAllEnvs();
  });

  const { checkout } = await freshMerged();
  await git(checkout, 'switch', 'main');
  const head = await git(checkout, 'rev-parse', 'HEAD');

  await writeFile(
    join(checkout, '.git/ORIG_HEAD'),
    '1'.repeat(head.length) + '\n',
  );

  assert.equal(await fastForward(gitIn(checkout), 'main'), true);
  assert.equal(await git(checkout, 'rev-parse', 'ORIG_HEAD'), head);
});

test('an empty checkout without an index keeps its squash message and branch merge options', async () => {
  const checkout = await scratch('empty-checkout-');
  await git(checkout, 'init');
  await git(checkout, 'commit', '--allow-empty', '-m', 'empty');
  await git(checkout, 'switch', '-c', 'next');
  await writeFile(join(checkout, 'file'), 'content');
  await git(checkout, 'add', 'file');
  await git(checkout, 'commit', '-m', 'add file');
  await git(checkout, 'switch', 'main');
  await git(checkout, 'branch', '--set-upstream-to=next');
  await git(checkout, 'config', 'branch.main.mergeOptions', '--commit');
  await git(checkout, 'branch', 'CHERRY_PICK_HEAD');
  const message = join(checkout, '.git/SQUASH_MSG');
  await writeFile(message, 'existing');
  await rename(join(checkout, '.git/index'), join(checkout, '.git/previous'));
  const target = await git(checkout, 'rev-parse', 'next');
  const fetched = await prefetched(checkout, target, 'next');
  const run = () => fastForward(gitIn(checkout), 'main', {}, fetched);
  assert.equal(await run(), true);
  assert.equal(await readFile(join(checkout, 'file'), 'utf8'), 'content');
  assert.equal(await git(checkout, 'status', '--short'), '');
  assert.equal(await readFile(message, 'utf8'), 'existing');

  // git reflog skips entries with a zero destination.
  const readLog =
    (await refFormat(checkout)) === 'files'
      ? () => readFile(join(checkout, '.git/logs/HEAD'), 'utf8')
      : () => git(checkout, 'reflog');

  const log = await readLog();
  assert.equal(await run(), true);
  assert.equal(await readLog(), log);
  assert.equal(await git(checkout, 'rev-parse', 'ORIG_HEAD'), target);
});

for (const guard of ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'signature', 'ignored'])
  test(`fastForward preserves Git's ${guard} check`, async () => {
    const { checkout, other, tip } = await merged();
    await git(checkout, 'switch', 'main');
    const head = await git(checkout, 'rev-parse', 'HEAD');
    await merge(other, 'feat/x');

    if (guard === 'signature')
      await git(checkout, 'config', 'merge.verifySignatures', 'true');
    else if (guard === 'ignored') {
      await writeFile(join(checkout, '.git/info/exclude'), 'x.txt\n');
      await writeFile(join(checkout, 'x.txt'), 'local');
    } else await writeFile(join(checkout, '.git', guard), tip + '\n');

    const result = fastForward(gitIn(checkout), 'main');

    if (guard === 'signature' || guard === 'ignored')
      await assert.rejects(
        result,
        guard === 'signature' ? /signature/ : /overwritten/,
      );
    else await assert.rejects(result, new RegExp(guard));

    assert.equal(await git(checkout, 'rev-parse', 'HEAD'), head);
    assert.equal(await git(checkout, 'status', '--short'), '');

    if (guard === 'ignored')
      assert.equal(await readFile(join(checkout, 'x.txt'), 'utf8'), 'local');
  });
