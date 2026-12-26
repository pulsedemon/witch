import assert from 'node:assert/strict';
import {
  link,
  mkdir,
  open,
  readdir,
  readFile,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { join } from 'node:path';
import { test, vi } from 'vitest';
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

test('the save leaves a report, a symlink or a hard link at the ledger path unchanged', async () => {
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

test('a short first write leaves no ledger, so the next save starts one', async () => {
  const homes = await scratch('usage-short-');
  const probe = await open(join(homes, 'probe'), 'w');
  const handle = Object.getPrototypeOf(probe) as typeof probe;
  await probe.close();
  const write = handle.write;

  vi.spyOn(handle, 'write').mockImplementationOnce(function (
    this: typeof probe,
    data: Buffer,
  ) {
    // a 3-byte write, as a full disk or a signal can leave
    return Reflect.apply(write, this, [data, 0, 3]) as ReturnType<typeof write>;
  } as typeof write);

  await assert.rejects(saveUsage(homes, record), /wrote 3 of/);
  assert.deepEqual(await readdir(homes), ['probe']);
  await saveUsage(homes, record);
  await saveUsage(homes, record);
  const line = `\n${JSON.stringify(record)}`;
  assert.equal(await readFile(join(homes, 'usage.jsonl'), 'utf8'), line + line);
});

test('concurrent first saves each land one record', async () => {
  const homes = await scratch('usage-race-');

  const records = Array.from({ length: 8 }, (_, i) =>
    new OpencodeUsage(`ses_${i}`, 'opencode').record(`model-${i}`, ended),
  );

  await Promise.all(records.map((row) => saveUsage(homes, row)));
  const text = await readFile(join(homes, 'usage.jsonl'), 'utf8');

  assert.deepEqual(
    text.split('\n').slice(1).sort(),
    records.map((row) => JSON.stringify(row)).sort(),
  );
});

test('a cancelled save leaves the ledger and its directory unchanged', async () => {
  const homes = await scratch('usage-cancelled-');
  const cancelled = AbortSignal.abort();

  await assert.rejects(saveUsage(homes, record, cancelled), {
    name: 'AbortError',
  });

  assert.deepEqual(await readdir(homes), []);
  await saveUsage(homes, record);

  await assert.rejects(saveUsage(homes, record, cancelled), {
    name: 'AbortError',
  });

  assert.equal(
    await readFile(join(homes, 'usage.jsonl'), 'utf8'),
    `\n${JSON.stringify(record)}`,
  );
});
