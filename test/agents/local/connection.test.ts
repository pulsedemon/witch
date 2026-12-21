import assert from 'node:assert/strict';
import { test } from 'vitest';
import {
  checkLocalConnection,
  localConnected,
} from '../../../src/agents/local/connection.js';

const serving = (ids: string[], status = 200) =>
  (async () =>
    new Response(JSON.stringify({ data: ids.map((id) => ({ id })) }), {
      status,
    })) as typeof fetch;

test('local counts as connected only while LM Studio lists a model Witch runs, and is asked each time', async () => {
  assert.equal(await checkLocalConnection(undefined, serving([])), false);

  assert.equal(
    await checkLocalConnection(undefined, serving(['some/other-model'])),
    false,
  );

  assert.equal(
    await checkLocalConnection(undefined, serving(['qwen/qwen4-35b-a3b'])),
    true,
  );

  assert.equal(localConnected(), true);

  // the server stopped after it was seen
  assert.equal(
    await checkLocalConnection(undefined, async () => {
      throw new TypeError('fetch failed');
    }),
    false,
  );

  assert.equal(localConnected(), false);

  assert.equal(
    await checkLocalConnection(undefined, serving(['qwen/qwen4-35b-a3b'], 500)),
    false,
  );
});

test('an already-aborted caller gets no answer and sends no request', async () => {
  let asked = 0;

  assert.equal(
    await checkLocalConnection(AbortSignal.abort(), async () => {
      asked++;

      return new Response('{}');
    }),
    undefined,
  );

  assert.equal(asked, 0);
});
