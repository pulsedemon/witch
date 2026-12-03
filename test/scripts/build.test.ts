import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cp, readFile, readdir, symlink, writeFile } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { test } from 'vitest';
import { compiledCli } from '../fixtures/compiled-cli.js';
import { scratch } from '../fixtures/scratch.js';

const execute = promisify(execFile);

const script = fileURLToPath(
  new URL('../../scripts/build.mjs', import.meta.url),
);

const repository = dirname(dirname(script));
const compiled = dirname(await compiledCli());
const buildTimeout = { timeout: 180_000 };
/** for cases that stop at Babel: one emitted file stands in for the full compile, so staging still has contents to clean up */
const stubCompile = `if (process.argv[1]?.endsWith('/typescript/bin/tsc')) { const { writeFileSync } = await import('node:fs'); writeFileSync(process.argv[process.argv.indexOf('--outDir') + 1] + '/cli.js', ''); process.exit(0); }`;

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

    const { stdout } = await execute(process.execPath, [
      join(output, 'cli.js'),
      '--help',
    ]);

    assert.match(stdout, /^Usage: witch\b/);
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
