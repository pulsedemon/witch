import assert from 'node:assert/strict';
import { test } from 'vitest';
import { settleMemory } from '../../src/core/memory-settlement.js';
import { pendingMemoryArchives } from '../../src/memory/recovery-archive.js';
import { main } from '../../src/memory/names.js';
import { fixture, git, save } from '../fixtures/memory.js';

const agentSave =
  'chore(memory): save codex notes\n\nconversation: mine\nturn: t1';

const note = 'global/note.md';
const index = 'global/MEMORY.md';

test.each([
  ['CRLF', note, 'top\r\n', 'base', 'accepted', 'local', '\r\n'],
  ['LF', note, 'top\n', 'base', 'accepted', 'local', '\n'],
  [
    'LF after earlier CRLF',
    note,
    'intro\r\ncontext\n',
    'base',
    'accepted',
    'local',
    '\n',
  ],
  [
    'a CRLF index',
    index,
    '# Global memory\r\n',
    '- base',
    '- a',
    '- b',
    '\r\n',
  ],
  [
    'a note added on both sides',
    note,
    '',
    undefined,
    'a\r\nb',
    'c\r\nd',
    '\r\n',
  ],
])(
  'a multiline reply to a final passage with no newline keeps the line endings of %s',
  async (_, path, head, base, accepted, local, eol) => {
    const { memory, open } = await fixture();
    const { workspace: other } = await open('other');
    const otherSave = agentSave.replace('mine', 'other');

    if (base !== undefined)
      await save(other, { [path]: head + base }, otherSave);

    await other.publish();
    const { workspace: mine } = await open('mine');
    await save(other, { [path]: head + accepted }, otherSave);
    await other.publish();
    await save(mine, { [path]: head + local }, agentSave);
    memory.reconcile = async () => ['x\ny'];
    await settleMemory(mine);
    assert.deepEqual(await pendingMemoryArchives(mine), []);
    assert.equal(await mine.revision(), await memory.resolve(main));
    assert.equal(await mine.refusalBase(), undefined);
    assert.equal(await memory.read(main, path), `${head}x${eol}y`);
  },
);

test('settlement combines same-line edits to a note and its index without handing off resolved edits', async () => {
  const lines = (changes: Record<number, string> = {}) =>
    [1, 2, 3, 4, 5].map((line) => changes[line] ?? `line ${line}`).join('\n') +
    '\n';

  const indexOf = (...bullets: string[]) =>
    `# Global memory\n${bullets.map((bullet) => `- ${bullet}\n`).join('')}`;

  const { memory, open, project, begin } = await fixture();
  const { workspace: other } = await open('other');
  const otherSave = agentSave.replace('mine', 'other');
  const tail = 'x'.repeat(5940);

  await save(
    other,
    {
      [index]: indexOf('one', 'two', 'three', tail, 'Checks'),
      [note]: lines(),
    },
    otherSave,
  );

  await other.publish();
  const { workspace: mine } = await open('mine');

  await save(
    other,
    {
      [index]: indexOf('one', '3', tail, 'Node 24 checks'),
      [note]: lines({ 1: 'Use Node 24', 5: 'accepted tail' }),
    },
    otherSave,
  );

  await other.publish();

  await save(
    mine,
    {
      [index]: indexOf('one', 'three', tail, 'Pre-commit checks'),
      [note]: lines({ 1: 'Check before commit' }),
    },
    agentSave,
  );

  const label = 'Run all pre-commit checks on Node 24';
  let calls = 0;

  memory.reconcile = async (parts) => {
    calls++;

    assert.deepEqual(parts, [
      {
        id: 0,
        file: 0,
        index: true,
        base: '- Checks\n',
        accepted: '- Node 24 checks\n',
        mine: '- Pre-commit checks\n',
      },
      {
        id: 1,
        file: 1,
        index: false,
        base: 'line 1\n',
        accepted: 'Use Node 24\n',
        mine: 'Check before commit\n',
      },
    ]);

    return ['- ' + label, 'Use Node 24 before commit'];
  };

  await settleMemory(mine);
  assert.deepEqual(await pendingMemoryArchives(mine), []);
  assert.equal(await mine.revision(), await memory.resolve(main));
  assert.equal(await mine.refusalBase(), undefined);
  assert.equal(calls, 1);

  assert.equal(
    await memory.read(main, index),
    indexOf('one', '3', tail, label),
  );

  assert.equal(
    await memory.read(main, note),
    lines({ 1: 'Use Node 24 before commit', 5: 'accepted tail' }),
  );

  assert.equal(
    (await git(memory.root, 'log', '-1', '--format=%B', main)).trim(),
    agentSave,
  );

  for (const workspace of [other, mine]) {
    const { revision, scope } = await begin(workspace, project);
    assert.equal(revision, await memory.resolve(main));

    assert.match(
      await memory.snapshot(revision, workspace.root, scope),
      /exceeds the inline budget/,
    );

    assert.equal(await workspace.isDirty(), false);
  }
});
