import assert from 'node:assert/strict';
import { test } from 'vitest';
import { checkLocalConnection } from '../../../src/agents/local/connection.js';

const qwen = 'qwen/qwen4-35b-a3b';
const laguna = 'poolside/laguna-s-2.1';

const serving = (ids: string[], status = 200) =>
  (async () =>
    new Response(JSON.stringify({ data: ids.map((id) => ({ id })) }), {
      status,
    })) as typeof fetch;

test('discovery returns just served allowlisted IDs in preference order', async () => {
  for (const [ids, wanted] of [
    [[], []],
    [['other'], []],
    [[qwen], [qwen]],
    [[laguna, laguna, 'other'], [laguna]],
    [
      [laguna, qwen],
      [qwen, laguna],
    ],
  ] as const)
    assert.deepEqual(
      await checkLocalConnection(undefined, serving([...ids])),
      wanted,
    );
});

test('a bad, stopped or redirecting server cannot retain a previous local route', async () => {
  assert.deepEqual(await checkLocalConnection(undefined, serving([qwen])), [
    qwen,
  ]);

  assert.deepEqual(
    await checkLocalConnection(undefined, serving([qwen], 500)),
    [],
  );

  assert.deepEqual(
    await checkLocalConnection(undefined, async () =>
      Response.json({ bad: true }),
    ),
    [],
  );

  let redirect: RequestRedirect | undefined;

  const result = await checkLocalConnection(undefined, async (_, init) => {
    redirect = init?.redirect;

    throw new TypeError('redirect');
  });

  assert.equal(redirect, 'error');
  assert.deepEqual(result, []);
});

test('a cancelled older probe cannot return a snapshot after a newer one', async () => {
  const abort = new AbortController();
  const reply = Promise.withResolvers<Response>();
  const pending = checkLocalConnection(abort.signal, () => reply.promise);
  abort.abort();

  assert.deepEqual(await checkLocalConnection(undefined, serving([laguna])), [
    laguna,
  ]);

  reply.resolve(Response.json({ data: [{ id: qwen }] }));
  assert.equal(await pending, undefined);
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
