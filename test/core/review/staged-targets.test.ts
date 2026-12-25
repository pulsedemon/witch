import assert from 'node:assert/strict';
import { mkdir, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'vitest';
import { stagedTargets } from '../../../src/core/review/staged-targets.js';
import { identity } from '../../fixtures/git.js';
import { git } from '../../fixtures/memory.js';
import { scratch } from '../../fixtures/scratch.js';

const lines = (changed?: string, third = 'line 3') =>
  `${Array.from({ length: 30 }, (_, index) =>
    index === 2
      ? third
      : index === 14 && changed
        ? changed
        : `line ${index + 1}`,
  ).join('\n')}\n`;

/** U+2028 ends a line for a JavaScript `^` but not for Git, so this changed line only looks like it starts a section. */
const separated = 'x\u2028diff --git a/sep.md b/sep.md';
/** names Git quotes in a patch header: always for the tab and quotes, and for `é` unless `core.quotePath` is off. */
const quoted = ['café.md', 'tab\t"q".md'];
const signal = new AbortController().signal;

/**
 * a repository whose tip changes line 15 of every file, adds `new.md` without a final newline and adds the link `link`.
 * the tip also replaces the invalid UTF-8 byte on line 3 of `bytes.md` with U+FFFD.
 */
async function repository() {
  const root = await scratch('staged-targets-');

  const commit = (message: string) =>
    git(root, ...identity, 'commit', '-qm', message);

  await git(root, 'init', '-q');
  await mkdir(join(root, 'd/d'), { recursive: true });
  await writeFile(join(root, 'plan.md'), lines());
  await writeFile(join(root, 'd/a.ts'), lines());
  await writeFile(join(root, 'd/d/a.ts'), lines());

  for (const name of quoted) await writeFile(join(root, name), lines());

  await writeFile(join(root, 'bytes.md'), lines(undefined, 'c\xff'), 'latin1');
  await writeFile(join(root, 'sep.md'), lines());
  await git(root, 'add', '.');
  await commit('base');
  await writeFile(join(root, 'plan.md'), lines('changed'));
  await writeFile(join(root, 'd/a.ts'), lines('changed'));
  await writeFile(join(root, 'd/d/a.ts'), lines('changed'));

  for (const name of quoted)
    await writeFile(join(root, name), lines('changed'));

  await writeFile(join(root, 'bytes.md'), lines('changed', 'c\ufffd'));
  await writeFile(join(root, 'sep.md'), lines(separated));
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
      {
        'plan.md': lines('changed'),
        'new.md': 'added',
        'sep.md': lines(separated),
      },
      patch,
      signal,
    ),
    ['plan.md', 'new.md', 'sep.md'],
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

test('a target is left out under the path quoting and short ids Git can write', async () => {
  const { root, tip, diff } = await repository();

  const texts = Object.fromEntries(
    quoted.map((name) => [name, lines('changed')]),
  );

  const quoting = await diff('-c', 'core.quotePath=true');
  const short = await diff('-c', 'core.abbrev=4');
  assert.match(quoting, /^diff --git "a\/caf\\303\\251\.md" /m);
  assert.match(short, /^index [0-9a-f]{4}\.\.[0-9a-f]{4} /m);

  for (const patch of [
    quoting,
    short,
    await diff('-c', 'core.quotePath=false'),
  ])
    assert.deepEqual(
      await stagedTargets(root, root, tip, texts, patch, signal),
      quoted,
    );
});

test('a target stays inline when its old blob is not valid UTF-8', async () => {
  const { root, tip } = await repository();

  const [header, , second] = (
    await git(root, 'diff', 'HEAD~1', 'HEAD', '--', 'bytes.md')
  ).split(/^(?=@@ )/m);

  // without the hunk for line 3, only decoding the old blob's invalid byte to U+FFFD makes the replay equal the text
  assert.deepEqual(
    await stagedTargets(
      root,
      root,
      tip,
      { 'bytes.md': lines('changed', 'c\ufffd') },
      `${header}${second}`,
      signal,
    ),
    [],
  );
});

test('targets stay inline when their paths from a nested request directory exceed the argument limit', async () => {
  const { root, tip, patch } = await repository();
  // over 128 KiB a path, which Linux refuses for one argument, and over macOS's 1 MiB for the list
  const depth = 700;
  const nested = join(root, ...Array<string>(depth).fill('n'.repeat(200)));

  const texts = Object.fromEntries(
    Array.from({ length: 10 }, (_, index) => [`${index}.md`, lines()]),
  );

  // this name is plan.md, which is left out whenever the lookup runs
  texts[`${'../'.repeat(depth)}plan.md`] = lines('changed');

  assert.deepEqual(
    await stagedTargets(root, nested, tip, texts, patch, signal),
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
