import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { createHash } from 'node:crypto';
import {
  cp,
  mkdir,
  readFile,
  readdir,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { onTestFinished, test } from 'vitest';
import { runCommand } from '../../src/core/repository/command.js';
import { gitIn, guardBuild } from '../../src/core/repository/checkout-git.js';
import { git } from '../fixtures/git.js';
import { openLocked, tryOpenLocked } from '../../src/persistence/lock.js';
import { buildId } from '../../scripts/build-id.js';
import { compiledCli } from '../fixtures/compiled-cli.js';
import { scratch } from '../fixtures/scratch.js';
import { exists, written } from '../fixtures/within.js';

const execute = promisify(execFile);

const script = fileURLToPath(
  new URL('../../scripts/build.mjs', import.meta.url),
);

const repository = dirname(dirname(script));
const compiled = dirname(await compiledCli());
const buildTimeout = { timeout: 180_000 };
/** for cases that stop at Babel: one emitted file stands in for the full compile, so staging still has contents to clean up */
const stubCompile = `if (process.argv[1]?.endsWith('/typescript/bin/tsc')) { const { writeFileSync } = await import('node:fs'); writeFileSync(process.argv[process.argv.indexOf('--outDir') + 1] + '/cli.js', ''); process.exit(0); }`;
/** holds the staging-to-output rename, the second of the two, until a SIGTERM arrives; markers go to `BUILD_HOLD_MARKS` */
const holdSecondRename = `if (process.argv[1]?.endsWith('/scripts/build.mjs')) { const fsp = (await import('node:fs/promises')).default; const { writeFileSync } = await import('node:fs'); const marks = process.env.BUILD_HOLD_MARKS; const rename = fsp.rename; fsp.rename = async (from, to) => { if (!from.endsWith('.retired') && !to.endsWith('.retired')) { const alive = setInterval(() => {}, 1000); const term = new Promise((resolve) => process.once('SIGTERM', resolve)); writeFileSync(marks + '/held', 'ready'); await term; clearInterval(alive); writeFileSync(marks + '/terminated', ''); } return rename(from, to); }; (await import('node:module')).syncBuiltinESMExports(); }`;

function build(output: string, beforeBabel?: string) {
  const args = [script, output];

  if (!beforeBabel) return execute(process.execPath, args);

  const preload = `${stubCompile} if (process.argv[1]?.endsWith('/@babel/cli/bin/babel.js')) { ${beforeBabel} }`;

  return execute(process.execPath, args, {
    env: {
      ...process.env,
      NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ''} --import=data:text/javascript,${encodeURIComponent(preload)}`,
    },
  });
}

async function checkHelp(output: string) {
  const runtime =
    process.platform === 'darwin' ? join(output, 'witch') : process.execPath;

  const { stdout } = await execute(runtime, [join(output, 'cli.js'), '--help']);
  assert.match(stdout, /^Usage: witch\b/);
}

async function previousBuild() {
  const root = await scratch('witch-build-');
  const output = join(root, 'dist');
  await cp(compiled, output, { recursive: true });

  return { root, output };
}

async function snapshot(output: string) {
  const entries = await readdir(output, {
    recursive: true,
    withFileTypes: true,
  });

  return Object.fromEntries(
    await Promise.all(
      entries
        .filter((entry) => entry.isFile())
        .map(async (entry) => {
          const file = join(entry.parentPath, entry.name);

          const hash = createHash('sha256')
            .update(await readFile(file))
            .digest('hex');

          return [relative(output, file), hash];
        }),
    ),
  );
}

test(
  'a build killed before Babel runs leaves the completed build usable and byte-identical',
  buildTimeout,
  async () => {
    const { root, output } = await previousBuild();
    const before = await snapshot(output);
    await symlink(join(repository, 'node_modules'), join(root, 'node_modules'));
    await symlink(join(repository, 'package.json'), join(root, 'package.json'));

    await assert.rejects(
      build(output, "process.kill(process.ppid, 'SIGTERM'); process.exit(0);"),
      { signal: 'SIGTERM' },
    );

    assert.deepEqual(await snapshot(output), before);
    await checkHelp(output);
  },
);

for (const guarded of [false, true])
  test(
    `a build stopped with SIGTERM between its two renames still publishes the complete new build${guarded ? ' and frees its lock once it exits' : ''}`,
    buildTimeout,
    async ({ signal }) => {
      const { root, output } = await previousBuild();
      const expected = await snapshot(output);
      await writeFile(join(output, 'stale.js'), '// removed source file\n');

      await symlink(
        join(repository, 'node_modules'),
        join(root, 'node_modules'),
      );

      await symlink(
        join(repository, 'package.json'),
        join(root, 'package.json'),
      );

      const marks = await scratch('witch-build-marks-');
      const held = join(marks, 'held');
      await writeFile(held, '');
      const terminated = join(marks, 'terminated');
      const controller = new AbortController();
      const lockPath = join(marks, 'lock');

      const lock = await openLocked(
        lockPath,
        constants.O_RDWR | constants.O_CREAT,
      );

      onTestFinished(() => lock.close().catch(() => {}));

      const run = runCommand(process.execPath, [script, output], {
        cwd: repository,
        timeout: buildTimeout.timeout,
        signal: controller.signal,
        killSignal: 'SIGTERM',
        ...(guarded ? { locks: [lock] } : {}),
        env: {
          ...process.env,
          BUILD_HOLD_MARKS: marks,
          NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ''} --import=data:text/javascript,${encodeURIComponent(holdSecondRename)}`,
        },
      });

      try {
        await Promise.race([
          written(
            held,
            async () => (await readFile(held, 'utf8')) === 'ready',
            signal,
          ),
          run.then(() => assert.fail('the build skipped the held rename')),
        ]);
      } finally {
        controller.abort();
      }

      await assert.rejects(run, { name: 'AbortError' });
      await lock.close();
      const free = await tryOpenLocked(lockPath, constants.O_RDONLY);
      assert.notEqual(free, undefined);
      await free!.close();
      assert.equal(await exists(terminated), true);
      assert.deepEqual(await snapshot(output), expected);

      assert.deepEqual((await readdir(root)).sort(), [
        'dist',
        'node_modules',
        'package.json',
      ]);

      await checkHelp(output);
    },
  );

test(
  'a failed build preserves the completed build and removes its staging directory',
  buildTimeout,
  async () => {
    const { root, output } = await previousBuild();
    const before = await snapshot(output);
    await assert.rejects(build(output, 'process.exit(42);'), { code: 42 });
    assert.deepEqual(await snapshot(output), before);
    assert.deepEqual(await readdir(root), ['dist']);
  },
);

test.runIf(process.platform === 'darwin')(
  'an executable runtime that cannot start leaves the previous build intact',
  async () => {
    const { root, output } = await previousBuild();
    const before = await snapshot(output);

    const preload = `${stubCompile}
      if (process.argv[1]?.endsWith('/@babel/cli/bin/babel.js')) process.exit(0);
      if (process.argv[1]?.endsWith('/scripts/build.mjs')) {
        const fs = (await import('node:fs/promises')).default;
        fs.copyFile = (_, path) => fs.writeFile(path, '#!/bin/sh\\nexit 19\\n', {mode: 0o755});
        (await import('node:module')).syncBuiltinESMExports();
      }`;

    await assert.rejects(
      execute(process.execPath, [script, output], {
        env: {
          ...process.env,
          NODE_OPTIONS: `--import=data:text/javascript,${encodeURIComponent(preload)}`,
        },
      }),
      /copied Node runtime cannot start/,
    );

    assert.deepEqual(await snapshot(output), before);
    assert.deepEqual(await readdir(root), ['dist']);
  },
);

test(
  'a successful rebuild replaces the output and drops files from previous builds',
  buildTimeout,
  async () => {
    const { output } = await previousBuild();
    const expected = await snapshot(output);
    await writeFile(join(output, 'stale.js'), '// removed source file\n');
    await build(output);
    assert.deepEqual(await snapshot(output), expected);
  },
);

test('a refresh can replace only its own dist without a build id', async () => {
  const root = await scratch('witch-refresh-');
  await git(root, 'init');
  await git(root, 'commit', '--allow-empty', '-m', 'install');
  const head = await git(root, 'rev-parse', 'HEAD');
  const source = join(root, 'dist.source-abc1234_', 'source');
  await mkdir(join(source, 'scripts'), { recursive: true });
  await symlink(join(repository, 'node_modules'), join(root, 'node_modules'));

  for (const name of [
    'scripts/build.mjs',
    'scripts/build-id.ts',
    'scripts/build-signals.ts',
    'package.json',
    'pnpm-lock.yaml',
  ])
    await cp(join(repository, name), join(source, name));

  // a checkout with CRLF line endings keeps the lockfile the snapshot holds raw
  const lockfile = await readFile(join(source, 'pnpm-lock.yaml'), 'utf8');

  await writeFile(
    join(root, 'pnpm-lock.yaml'),
    lockfile.replaceAll('\n', '\r\n'),
  );

  const preload = `${stubCompile} if (process.argv[1]?.endsWith('/@babel/cli/bin/babel.js')) process.exit(0);`;

  const refresh = (directory: string, ...args: string[]) =>
    execute(process.execPath, [join(directory, 'scripts/build.mjs'), ...args], {
      cwd: root,
      env: {
        ...process.env,
        NODE_OPTIONS: `--import=data:text/javascript,${encodeURIComponent(preload)}`,
      },
    });

  const ordinary = join(root, 'checkout');
  await cp(source, ordinary, { recursive: true });
  await mkdir(join(root, 'dist'));
  const keep = join(root, 'dist/keep');
  await writeFile(keep, 'unrelated');

  await assert.rejects(
    refresh(ordinary, 'dist'),
    /Refusing to replace build output/,
  );

  await assert.rejects(
    refresh(ordinary, 'dist', '--refresh'),
    /Refusing to refresh/,
  );

  for (const args of [
    ['--refresh'],
    ['--refresh', 'dist'],
    ['dist', '--refresh', 'extra'],
    ['other', '--refresh'],
  ])
    await assert.rejects(
      refresh(source, ...args),
      /Usage: node scripts\/build\.mjs dist --refresh/,
    );

  assert.equal(await exists(join(root, '--refresh')), false);

  await assert.rejects(
    refresh(source, 'dist', '--refresh'),
    /without the install guard/,
  );

  assert.equal(await readFile(keep, 'utf8'), 'unrelated');

  await guardBuild(gitIn(root), 'main', head, async (_, directory) => {
    await assert.rejects(
      refresh(source, 'dist', '--refresh'),
      /without the install guard/,
    );

    assert.equal(await readFile(keep, 'utf8'), 'unrelated');
    const guarded = join(root, directory, 'source');
    await cp(source, guarded, { recursive: true });
    await refresh(guarded, 'dist', '--refresh');
  });

  const id = await readFile(join(root, 'dist/build-id'), 'utf8');
  await rm(join(root, 'dist/build-id'));
  assert.equal(id, `${await buildId(join(root, 'dist'), root)}\n`);
  assert.notEqual(id, `${await buildId(join(root, 'dist'), source)}\n`);
});

test('an existing directory outside the repository without a build id is refused untouched', async () => {
  const output = await scratch('witch-non-build-');
  const file = join(output, 'keep');
  await writeFile(file, 'unrelated file');

  await assert.rejects(
    build(output),
    (error: Error & { code: number; stderr: string }) => {
      assert.ok(error.code > 0);
      assert.ok(error.stderr.includes(output));

      return true;
    },
  );

  assert.deepEqual(await readdir(output), ['keep']);
  assert.equal(await readFile(file, 'utf8'), 'unrelated file');
});
