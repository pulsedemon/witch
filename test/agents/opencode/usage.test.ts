import assert from 'node:assert/strict';
import { link, mkdir, readFile, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'vitest';
import {
  OpencodeUsage,
  saveUsage,
} from '../../../src/agents/opencode/usage.js';
import { scratch } from '../../fixtures/scratch.js';

const ended = new Date('2026-11-20T23:59:00.000Z');
const record = new OpencodeUsage('ses_1', 'opencode').record('model', ended);

test('records append to a new or existing ledger, each on its own line', async () => {
  const homes = await scratch('usage-ledger-');
  await saveUsage(homes, record);
  await saveUsage(homes, record);
  const text = await readFile(join(homes, 'usage.jsonl'), 'utf8');
  const line = `\n${JSON.stringify(record)}`;
  assert.equal(text, line + line);
  assert.equal(record.at, ended.toISOString());
});

test('a local step keeps the counters it has and counts as unmeasured, while a hosted step with the same counters counts only as unmeasured', () => {
  const partial = {
    sessionID: 'ses_1',
    tokens: { output: 8193, reasoning: 'unknown' },
    cost: 0,
  };

  const local = new OpencodeUsage('ses_1', 'local').record('model', ended);
  const run = new OpencodeUsage('ses_1', 'local');
  run.add(partial);

  assert.deepEqual(run.record('model', ended), {
    ...local,
    requests: 1,
    output: 8193,
    unmeasured: 1,
  });

  const hosted = new OpencodeUsage('ses_1', 'opencode');
  hosted.add(partial);
  const row = hosted.record('model', ended);
  assert.ok(row.runtime === 'opencode');
  assert.equal(row.requests, 0);
  assert.equal(row.output, 0);
  assert.equal(row.unmeasured, 1);
});

test('the save leaves any file at the ledger path that is not a ledger unchanged', async () => {
  const root = await scratch('usage-foreign-');
  const victim = join(root, 'victim');
  await writeFile(victim, 'The probe word is ember.');

  for (const [name, place] of [
    ['report', (path: string) => writeFile(path, 'The probe word is ember.')],
    ['symlink', (path: string) => symlink(victim, path)],
    ['hard link', (path: string) => link(victim, path)],
  ] as const) {
    const homes = join(root, name);
    await mkdir(homes);
    await place(join(homes, 'usage.jsonl'));
    await assert.rejects(saveUsage(homes, record));

    assert.equal(
      await readFile(join(homes, 'usage.jsonl'), 'utf8'),
      'The probe word is ember.',
    );
  }

  assert.equal(await readFile(victim, 'utf8'), 'The probe word is ember.');
});
