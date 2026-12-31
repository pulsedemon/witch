import assert from 'node:assert/strict';
import { test } from 'vitest';
import { settleMemory } from '../../src/core/memory-settlement.js';
import { main } from '../../src/memory/names.js';
import { fixture, save } from '../fixtures/memory.js';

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
    assert.equal((await settleMemory(mine)).recovery, undefined);
    assert.equal(await memory.read(main, path), `${head}x${eol}y`);
  },
);
