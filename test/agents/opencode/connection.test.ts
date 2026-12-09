import assert from 'node:assert/strict';
import { test } from 'vitest';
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
