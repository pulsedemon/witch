import assert from 'node:assert/strict';
import { test } from 'vitest';
import { settleMemory } from '../../src/core/memory-settlement.js';
import { main } from '../../src/memory/names.js';
import { fixture, save } from '../fixtures/memory.js';

const lines = (changes: Record<number, string> = {}) =>
  [1, 2, 3, 4, 5].map((line) => changes[line] ?? `line ${line}`).join('\n') +
  '\n';

test('a save whose patch differs from an accepted one only in whitespace is still published', async () => {
  const { memory, open } = await fixture();
  const { workspace: theirs } = await open('theirs');
  await save(theirs, { 'global/n.md': lines() });
  await theirs.publish();
  const { workspace: mine } = await open('mine');
  await save(theirs, { 'global/n.md': lines({ 1: 'line 1\n  item' }) });
  await save(mine, { 'global/n.md': lines({ 1: 'line 1\n    item' }) });
  await theirs.publish();
  await settleMemory(mine);

  assert.equal(
    await memory.read(main, 'global/n.md'),
    lines({ 1: 'line 1\n  item\n    item' }),
  );
});

test('the same edit to a different copy of a repeated passage is still published', async () => {
  const { memory, open } = await fixture();
  const section = 'intro\nitem\noutro\n';
  const base = `${section}${'filler\n'.repeat(8)}${section}`;
  const { workspace: theirs } = await open('theirs');
  await save(theirs, { 'global/n.md': base });
  await theirs.publish();
  const { workspace: mine } = await open('mine');

  const edit = (text: string, from: number) =>
    text.slice(0, from) + text.slice(from).replace('item', 'item edited');

  await save(theirs, { 'global/n.md': edit(base, 0) });
  await save(mine, { 'global/n.md': edit(base, base.lastIndexOf('intro')) });
  await theirs.publish();
  await settleMemory(mine);

  assert.equal(
    await memory.read(main, 'global/n.md'),
    edit(edit(base, 0), base.lastIndexOf('intro') + 7),
  );
});

test('saves that change a note back and forth end on the wording main already holds', async () => {
  const { memory, open } = await fixture();
  const { workspace: theirs } = await open('theirs');
  await save(theirs, { 'global/n.md': lines() });
  await theirs.publish();
  const { workspace: mine } = await open('mine');
  const edited = lines({ 1: 'line 1 new' });
  await save(theirs, { 'global/n.md': edited });
  await save(mine, { 'global/n.md': edited });
  await save(mine, { 'global/n.md': lines() });
  await save(mine, { 'global/n.md': edited });
  await theirs.publish();
  await settleMemory(mine);
  assert.equal(await memory.read(main, 'global/n.md'), edited);
});
