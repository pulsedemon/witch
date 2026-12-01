import assert from 'node:assert/strict';
import { mkdir, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'vitest';
import { buildId } from '../../scripts/build-id.js';
import { scratch } from '../fixtures/scratch.js';

/** a repository with a lockfile and a built output tree. */
async function built() {
  const repository = await scratch('build-id-');
  const output = join(repository, 'dist');
  await mkdir(join(output, 'ui'), { recursive: true });
  await writeFile(join(output, 'cli.js'), 'console.log(1);\n');
  await writeFile(join(output, 'ui', 'App.js'), 'export const App = 1;\n');

  await writeFile(
    join(repository, 'pnpm-lock.yaml'),
    "lockfileVersion: '9.0'\n",
  );

  return { repository, output, id: () => buildId(output, repository) };
}

test('identical output gives the same id, so a docs-only rebuild raises no badge', async () => {
  const one = await built();
  const two = await built();
  assert.match(await one.id(), /^[0-9a-f]{64}$/);
  assert.equal(await one.id(), await two.id());
});

test('one changed byte in a nested file changes the id', async () => {
  const { output, id } = await built();
  const before = await id();
  await writeFile(join(output, 'ui', 'App.js'), 'export const App = 2;\n');
  assert.notEqual(await id(), before);
});

test('the same bytes at another path change the id', async () => {
  const { output, id } = await built();
  const before = await id();
  await rename(join(output, 'ui', 'App.js'), join(output, 'ui', 'Other.js'));
  assert.notEqual(await id(), before);
});

test('the id and its temporary writes stay out of the id, which would otherwise never settle', async () => {
  const { output, id } = await built();
  const before = await id();
  await writeFile(join(output, 'build-id'), `${before}\n`);
  await writeFile(join(output, 'build-id.123.tmp'), 'partial');
  assert.equal(await id(), before);
});

test('a lockfile change counts, so a dependency update that leaves the output unchanged raises the badge', async () => {
  const { repository, id } = await built();
  const before = await id();

  await writeFile(
    join(repository, 'pnpm-lock.yaml'),
    "lockfileVersion: '9.0'\n# fast-uri 3.1.1\n",
  );

  assert.notEqual(await id(), before);
});
