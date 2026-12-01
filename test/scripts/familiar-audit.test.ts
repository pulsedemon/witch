import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'vitest';
import { recordStdout } from '../../scripts/familiar-audit.js';
import { scratch } from '../fixtures/scratch.js';

const sentinel = 'raw-user-setting-7f3a';

const reply = JSON.stringify({
  type: 'control_response',
  response: {
    subtype: 'success',
    request_id: 'witch-settings',
    response: {
      applied: { model: 'claude-opus-5-5', effort: 'low' },
      sources: { userSettings: { note: sentinel } },
    },
  },
});

const result = '{"type":"result","permission_denials":[]}';

async function record(write: (stdout: PassThrough) => Promise<void>) {
  const file = join(await scratch('familiar-audit-'), 'audit.jsonl');
  const stdout = new PassThrough();
  recordStdout(stdout, file);
  const closed = once(stdout, 'close');
  await write(stdout);
  await closed;

  return readFile(file, 'utf8');
}

test('a settings reply split across chunks keeps only the applied model and effort', async () => {
  const split = reply.indexOf(sentinel) + 4;

  const log = await record(async (stdout) => {
    stdout.write(reply.slice(0, split));
    stdout.write(reply.slice(split) + '\n' + result.slice(0, 9));
    stdout.end(result.slice(9) + '\n');
  });

  assert.equal(
    log,
    '{"type":"control_response","response":{"subtype":"success","request_id":"witch-settings","response":{"applied":{"model":"claude-opus-5-5","effort":"low"}}}}\n' +
      result +
      '\n',
  );
});

test('a settings reply cut off when stdout is destroyed keeps only its length', async () => {
  const partial = reply.slice(0, reply.indexOf(sentinel) + sentinel.length);

  const log = await record(async (stdout) => {
    stdout.write(partial);
    await new Promise((resolve) => setImmediate(resolve));
    stdout.destroy();
  });

  assert.equal(log, `unparsed stdout, ${partial.length} characters`);
});
