import assert from 'node:assert/strict';
import { mkdir, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'vitest';
import { stagedTargets } from '../../../src/core/review/staged-targets.js';
import { identity } from '../../fixtures/git.js';
import { git } from '../../fixtures/memory.js';
import { scratch } from '../../fixtures/scratch.js';

const lines = (changed?: string) =>
  `${Array.from({ length: 30 }, (_, index) =>
    index === 14 && changed ? changed : `line ${index + 1}`,
  ).join('\n')}\n`;

const signal = new AbortController().signal;

/** a repository whose tip changes line 15 of `plan.md` and of `d/a.ts`, adds `new.md` without a final newline and adds the link `link`. */
async function repository() {
  const root = await scratch('staged-targets-');

  const commit = (message: string) =>
    git(root, ...identity, 'commit', '-qm', message);

  await git(root, 'init', '-q');
  await mkdir(join(root, 'd/d'), { recursive: true });
  await writeFile(join(root, 'plan.md'), lines());
  await writeFile(join(root, 'd/a.ts'), lines());
  await writeFile(join(root, 'd/d/a.ts'), lines());
  await git(root, 'add', '.');
  await commit('base');
  await writeFile(join(root, 'plan.md'), lines('changed'));
  await writeFile(join(root, 'd/a.ts'), lines('changed'));
  await writeFile(join(root, 'd/d/a.ts'), lines('changed'));
  await writeFile(join(root, 'new.md'), 'added');
  await symlink('plan.md', join(root, 'link'));
  await git(root, 'add', '.');
  await commit('change');

  const diff = (...options: string[]) =>
    git(root, ...options, 'diff', 'HEAD~1', 'HEAD', '--');

  return {
    root,
    diff,
    tip: (await git(root, 'rev-parse', 'HEAD')).trim(),
    patch: await diff(),
    commit,
  };
}

test('a target is left out when the commit holds its text and its patch section produces it', async () => {
  const { root, tip, patch } = await repository();

  assert.deepEqual(
    await stagedTargets(
      root,
      root,
      tip,
      { 'plan.md': lines('changed'), 'new.md': 'added' },
      patch,
      signal,
    ),
    ['plan.md', 'new.md'],
  );
});

test('a target stays inline when its text, its tree entry or its patch section does not match the commit', async () => {
  const { root, tip, patch, diff, commit } = await repository();

  const staged = (texts: Record<string, string>, supplied = patch) =>
    stagedTargets(root, root, tip, texts, supplied, signal);

  // an edit the commit lacks
  assert.deepEqual(await staged({ 'plan.md': lines('corrected') }), []);
  // the link's blob is its destination, and the patch section produces exactly that
  assert.deepEqual(await staged({ link: 'plan.md' }), []);

  const section = patch.slice(
    patch.indexOf('diff --git a/plan.md '),
    patch.indexOf('diff --git ', patch.indexOf('diff --git a/plan.md ') + 1),
  );

  assert.deepEqual(
    await staged({ 'plan.md': lines('changed') }, patch.replace(section, '')),
    [],
  );

  // Git writes no `a/` and `b/` prefixes under this setting
  assert.deepEqual(
    await staged(
      { 'plan.md': lines('changed') },
      await diff('-c', 'diff.noprefix=true'),
    ),
    [],
  );

  // the patch predates a later commit to the target, so its section ends at another blob
  await writeFile(join(root, 'plan.md'), lines('changed again'));
  await git(root, 'add', '.');
  await commit('later');
  const later = (await git(root, 'rev-parse', 'HEAD')).trim();

  assert.deepEqual(
    await stagedTargets(
      root,
      root,
      later,
      { 'plan.md': lines('changed again') },
      patch,
      signal,
    ),
    [],
  );
});

test('each listed name is judged by its own path from the request directory', async () => {
  const { root, tip, patch } = await repository();

  // `a.ts` is d/a.ts and matches its commit. `d/a.ts` is d/d/a.ts, which the commit holds with other text.
  assert.deepEqual(
    await stagedTargets(
      root,
      join(root, 'd'),
      tip,
      { 'a.ts': lines('changed'), 'd/a.ts': lines('corrected') },
      patch,
      signal,
    ),
    ['a.ts'],
  );
});
