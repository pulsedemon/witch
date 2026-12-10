import assert from 'node:assert/strict';
import { test, vi } from 'vitest';
import {
  checkOpencodeConnection,
  opencodeConnected,
} from '../../../src/agents/opencode/connection.js';

const integration = (id: string, connections: unknown[]) => ({
  id,
  name: id,
  connections,
});

const credential = {
  type: 'credential',
  id: 'cred_fixture',
  label: 'API key',
  method: 'key',
};

const listing =
  (...integrations: unknown[]) =>
  async () =>
    JSON.stringify(integrations);

test("a caller giving up ends only its own wait, and a later call joins the read that's still running", async () => {
  // the module's connected answer outlives a test, so this one starts fresh
  vi.resetModules();

  const { checkOpencodeConnection, opencodeConnected } =
    await import('../../../src/agents/opencode/connection.js');

  const output = Promise.withResolvers<string>();
  const signals: AbortSignal[] = [];

  const list = (signal: AbortSignal) => {
    signals.push(signal);

    return output.promise;
  };

  const giveUp = new AbortController();
  const waiting = checkOpencodeConnection(giveUp.signal, list);
  giveUp.abort();
  assert.equal(await waiting, undefined);
  assert.equal(signals.length, 1);
  assert.equal(signals[0]!.aborted, false);
  const joined = checkOpencodeConnection(undefined, list);
  output.resolve(JSON.stringify([integration('openrouter', [credential])]));
  assert.equal(await joined, true);
  assert.equal(signals.length, 1);
  assert.equal(opencodeConnected(), true);
});

test('opencode counts as connected once OpenRouter has a stored connection, and stays connected for the process', async () => {
  const signal = new AbortController().signal;

  for (const list of [
    listing(integration('openai', [credential])),
    listing(integration('openrouter', [])),
    async () => 'not json',
    async () => {
      throw new Error('auth list failed');
    },
  ])
    assert.equal(await checkOpencodeConnection(signal, list), false);

  assert.equal(opencodeConnected(), false);

  assert.equal(
    await checkOpencodeConnection(
      signal,
      listing(
        integration('openai', []),
        integration('openrouter', [credential]),
      ),
    ),
    true,
  );

  assert.equal(opencodeConnected(), true);

  assert.equal(
    await checkOpencodeConnection(signal, async () => {
      throw new Error('not asked again');
    }),
    true,
  );
});
