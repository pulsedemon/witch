import assert from 'node:assert/strict';
import { chmod, mkdir, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, onTestFinished, test, vi } from 'vitest';
import * as discovery from '../../../src/agents/local/connection.js';
import { localHost } from '../../../src/agents/local/host.js';
import * as hosted from '../../../src/agents/opencode/connection.js';
import { checkConnections } from '../../../src/core/runtime/familiar-only.js';
import { studioHome } from '../../fixtures/opencode-home.js';

beforeEach(async () => {
  vi.stubEnv('HOME', await studioHome());

  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
});

const listed = async (
  ...args: Parameters<typeof discovery.checkLocalConnection>
) => (await discovery.checkLocalConnection(...args))?.models;

const qwen = 'qwen/qwen4-35b-a3b';
const laguna = 'poolside/laguna-s-2.1';

const serving = (ids: string[], status = 200) =>
  (async (url) => {
    assert.equal(String(url), 'http://127.0.0.1:1234/api/v1/models');

    return Response.json(
      {
        models: ids.map((key) => ({ type: 'llm', key, loaded_instances: [] })),
      },
      { status },
    );
  }) as typeof fetch;

test('discovery includes downloaded but unloaded models with JIT disabled', async () => {
  for (const [ids, wanted] of [
    [[], []],
    [['other'], []],
    [[qwen], [qwen]],
    [
      ['qwen3.5-4b-mlx', qwen],
      [qwen, 'qwen3.5-4b-mlx'],
    ],
    [[laguna, laguna, 'other'], [laguna]],
    [
      [laguna, qwen],
      [qwen, laguna],
    ],
  ] as const)
    assert.deepEqual(await listed(undefined, serving([...ids])), wanted);
});

test('discovery records why a launch would refuse a listed model and which ones it would load rather than reuse', async () => {
  const row = (instances: object[]) => ({
    type: 'llm',
    key: qwen,
    max_context_length: 262_144,
    loaded_instances: instances,
  });

  const listing = (...rows: object[]) =>
    (async () => Response.json({ models: rows })) as typeof fetch;

  const instance = (id: string, context_length?: number) => ({
    id,
    config: { context_length },
  });

  for (const [rows, refused, cold] of [
    [[row([])], {}, [qwen]],
    [[row([instance(qwen, 131_072)])], {}, []],
    [
      [row([instance(qwen, 4_096)])],
      {
        [qwen]: `LM Studio reports 4096 context tokens for ${qwen}. Reload it under that ID with at least 131072 tokens when idle.`,
      },
      [],
    ],
    [
      [row([instance('my-qwen', 131_072)])],
      {
        [qwen]: `LM Studio reports an unknown number of context tokens for ${qwen}. Reload it under that ID with at least 131072 tokens when idle.`,
      },
      [],
    ],
    [
      [row([]), row([])],
      {
        [qwen]: `LM Studio could not confirm the loaded instances of ${qwen}.`,
      },
      [],
    ],
  ] as const)
    assert.deepEqual(
      await discovery.checkLocalConnection(undefined, listing(...rows)),
      { models: [qwen], refused, cold },
    );
});

test('discovery requires an explicit JIT opt-out for the configured port', async () => {
  const home = await studioHome();
  vi.stubEnv('HOME', home);

  const config = join(
    home,
    '.lmstudio',
    '.internal',
    'http-server-config.json',
  );

  for (const body of [
    '{"port":1234,"justInTimeModelLoading":true}',
    '{"port":4321,"justInTimeModelLoading":false}',
    '{"port":1234}',
    'not JSON',
  ]) {
    await writeFile(config, body);
    assert.deepEqual(await listed(undefined, serving([qwen])), []);
  }
});

test('a bad, stopped or redirecting server cannot retain a previous local route', async () => {
  assert.deepEqual(await listed(undefined, serving([qwen])), [qwen]);
  assert.deepEqual(await listed(undefined, serving([qwen], 500)), []);

  assert.deepEqual(
    await listed(undefined, async () => Response.json({ bad: true })),
    [],
  );

  let redirect: RequestRedirect | undefined;

  const result = await listed(undefined, async (_, init) => {
    redirect = init?.redirect;

    throw new TypeError('redirect');
  });

  assert.equal(redirect, 'error');
  assert.deepEqual(result, []);
});

test('a cancelled older probe cannot return a snapshot after a newer one', async () => {
  const abort = new AbortController();
  const reply = Promise.withResolvers<Response>();
  const pending = listed(abort.signal, () => reply.promise);
  abort.abort();
  assert.deepEqual(await listed(undefined, serving([laguna])), [laguna]);
  reply.resolve(Response.json({ models: [{ type: 'llm', key: qwen }] }));
  assert.equal(await pending, undefined);
});

test('an already-aborted caller gets no answer and sends no request', async () => {
  let asked = 0;

  assert.equal(
    await listed(AbortSignal.abort(), async () => {
      asked++;

      return new Response('{}');
    }),
    undefined,
  );

  assert.equal(asked, 0);
});

test('a stalled pressure probe cannot withhold either connection result', async () => {
  const reply = Promise.withResolvers<discovery.LocalDiscovery>();
  const pressure = Promise.withResolvers<'warning'>();
  const deadline = new AbortController();
  vi.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(deadline.signal);
  vi.spyOn(hosted, 'checkOpencodeConnection').mockResolvedValue(true);
  vi.spyOn(discovery, 'checkLocalConnection').mockReturnValue(reply.promise);

  const probe = vi
    .spyOn(localHost, 'pressure')
    .mockReturnValue(pressure.promise);

  const pending = checkConnections();

  try {
    assert.equal(probe.mock.calls.length, 1);
    deadline.abort();
    reply.resolve({ models: [qwen], refused: {}, cold: [] });
    const result = await pending;
    assert.equal(result.opencode, true);
    assert.deepEqual(result.local, [qwen]);
    pressure.resolve('warning');
    assert.equal(result.localPressure, undefined);
  } finally {
    reply.resolve({ models: [qwen], refused: {}, cold: [] });
    pressure.resolve('warning');
    await pending;
  }
});

const coder = 'qwen/qwen3-coder-next';

/** discovery lists these, with `cold` loaded on demand, and the CLI behaving as `run` says. */
async function connections(
  cold: string[],
  pressure: 'normal' | 'warning',
  run: () => Promise<string>,
  lookup = true,
) {
  vi.spyOn(hosted, 'checkOpencodeConnection').mockResolvedValue(true);
  vi.spyOn(localHost, 'pressure').mockResolvedValue(pressure);

  vi.spyOn(discovery, 'checkLocalConnection').mockResolvedValue({
    models: [qwen, coder],
    refused: { [qwen]: 'context too short' },
    cold,
  });

  const bin = join(homedir(), '.lmstudio', 'bin');
  await mkdir(bin, { recursive: true });
  await writeFile(join(bin, 'lms'), '#!/bin/sh\n');
  await chmod(join(bin, 'lms'), 0o755);
  const spy = vi.spyOn(localHost, 'run').mockImplementation(run);

  return {
    result: await checkConnections(undefined, lookup),
    calls: spy.mock.calls.length,
  };
}

test('a cold Coder keeps its listing and carries the CLI refusal beside the loaded-instance ones', async () => {
  const { result, calls } = await connections([coder], 'normal', async () => {
    throw new Error('A cold local launch needs the LM Studio CLI.');
  });

  assert.deepEqual(result.local, [qwen, coder]);

  assert.deepEqual(result.localRefused, {
    [qwen]: 'context too short',
    [coder]: 'A cold local launch needs the LM Studio CLI.',
  });

  assert.equal(calls, 1);
});

test('the CLI is asked only for a cold Coder under normal pressure', async () => {
  for (const [cold, pressure] of [
    [[], 'normal'],
    [[qwen], 'normal'],
    [[coder], 'warning'],
  ] as const) {
    const { result, calls } = await connections(
      [...cold],
      pressure,
      async () => {
        throw new Error('unreachable');
      },
    );

    assert.deepEqual(result.localRefused, { [qwen]: 'context too short' });
    assert.equal(calls, 0);
    vi.restoreAllMocks();
  }
});

test('a check made without the lookup never asks the CLI about a cold Coder', async () => {
  const { result, calls } = await connections(
    [coder],
    'normal',
    async () => {
      throw new Error('unreachable');
    },
    false,
  );

  assert.deepEqual(result.localRefused, { [qwen]: 'context too short' });
  assert.equal(calls, 0);
});

test('a stalled CLI inventory cannot hold back the connection result', async () => {
  const budget = new AbortController();

  vi.spyOn(AbortSignal, 'timeout')
    .mockReturnValueOnce(new AbortController().signal)
    .mockReturnValueOnce(budget.signal);

  const pending = connections([coder], 'normal', () => new Promise(() => {}));
  await vi.waitFor(() => assert.ok(vi.mocked(localHost.run).mock.calls.length));
  budget.abort(new Error('budget spent'));
  const { result } = await pending;
  assert.equal(result.opencode, true);
  assert.deepEqual(result.local, [qwen, coder]);
  assert.equal(result.localRefused?.[coder], 'budget spent');
});

test('availability counts unloaded language models outside the routing allowlist and clears on a failed read', async () => {
  const signal = new AbortController().signal;

  assert.equal(
    await discovery.localAvailable(signal, serving(['other'])),
    true,
  );

  assert.equal(await discovery.localAvailable(signal, serving([])), false);

  assert.equal(
    await discovery.localAvailable(signal, serving([qwen], 500)),
    false,
  );

  assert.equal(
    await discovery.localAvailable(signal, async () =>
      Response.json({ models: [{ key: 'other', type: 'embedding' }] }),
    ),
    false,
  );
});
