import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test, vi } from 'vitest';
import {
  checkOpencodeConnection,
  opencodeConnected,
  requireKey,
  storedKey,
} from '../../../src/agents/opencode/connection.js';
import {
  type Credential,
  key,
  opencodeHome,
} from '../../fixtures/opencode-home.js';
import { scratch } from '../../fixtures/scratch.js';

test("the stored key is OpenRouter's credential that opencode lists first: flagged active, then flagged inactive, then newest", async () => {
  const other: Credential = ['c', 'ainode', key('other-key'), 1, 9];

  assert.equal(
    storedKey(
      await opencodeHome([
        // the older row has the higher id, so only the creation time puts the newer one first
        ['b', 'openrouter', key('old-key'), null, 1],
        ['a', 'openrouter', key('new-key'), null, 2],
        other,
      ]),
    ),
    'new-key',
  );

  assert.equal(
    storedKey(
      await opencodeHome([
        ['a', 'openrouter', key('flagged-key'), 1, 1],
        ['b', 'openrouter', key('new-key'), 0, 2],
        other,
      ]),
    ),
    'flagged-key',
  );

  // the pinned opencode's `auth export` marks this older credential active too
  assert.equal(
    storedKey(
      await opencodeHome([
        ['a', 'openrouter', key('inactive-key'), 0, 1],
        ['b', 'openrouter', key('new-key'), null, 2],
        other,
      ]),
    ),
    'inactive-key',
  );
});

test('no database, no OpenRouter credential or one without a key stores no key, and an unreadable database says so without its text', async () => {
  assert.equal(storedKey(await scratch('opencode-connection-')), undefined);

  assert.equal(
    storedKey(await opencodeHome([['c', 'ainode', key('k'), 1, 1]])),
    undefined,
  );

  for (const value of ['not json', JSON.stringify({ type: 'oauth' })])
    assert.equal(
      storedKey(await opencodeHome([['a', 'openrouter', value, 1, 1]])),
      undefined,
    );

  const unreadable = await scratch('opencode-connection-');
  const data = join(unreadable, '.local', 'share', 'opencode');
  await mkdir(data, { recursive: true });
  await writeFile(join(data, 'opencode.db'), 'secret-key, not a database');

  assert.throws(() => storedKey(unreadable), {
    message: "Could not read opencode's stored credentials",
  });

  assert.throws(() => requireKey(() => undefined), {
    message: 'OpenRouter has no stored key',
  });
});

test('an already-aborted caller without a cached connection gets no answer and starts no read', async () => {
  // the module's connected answer outlives a test, so this one starts fresh
  vi.resetModules();

  const { checkOpencodeConnection } =
    await import('../../../src/agents/opencode/connection.js');

  assert.equal(
    await checkOpencodeConnection(AbortSignal.abort(), () => {
      throw new Error('not read');
    }),
    undefined,
  );
});

test('opencode counts as connected once it stores an OpenRouter key, and stays connected for the process', async () => {
  const signal = new AbortController().signal;

  for (const stored of [
    () => undefined,
    () => {
      throw new Error('read failed');
    },
  ])
    assert.equal(await checkOpencodeConnection(signal, stored), false);

  assert.equal(opencodeConnected(), false);
  assert.equal(await checkOpencodeConnection(signal, () => 'a-key'), true);
  assert.equal(opencodeConnected(), true);

  assert.equal(
    await checkOpencodeConnection(signal, () => {
      throw new Error('not asked again');
    }),
    true,
  );
});
