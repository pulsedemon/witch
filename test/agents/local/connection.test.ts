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
import { scratch } from '../../fixtures/scratch.js';

/** A PATH holding an executable `lms`, or an empty one. */
async function lmsOnPath(present: boolean) {
  const bin = await scratch('witch-lms-');

  if (present) {
    await writeFile(join(bin, 'lms'), '#!/bin/sh\n');
    await chmod(join(bin, 'lms'), 0o755);
  }

  vi.stubEnv('PATH', bin);
}

beforeEach(async () => {
  vi.stubEnv('HOME', await studioHome());
  await lmsOnPath(true);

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

test('discovery refuses a cold launch only when lms is missing from PATH', async () => {
  const listing = (async () =>
    Response.json({
      models: [
        {
          type: 'llm',
          key: qwen,
          max_context_length: 262_144,
          loaded_instances: [],
        },
        {
          type: 'llm',
          key: laguna,
          max_context_length: 262_144,
          loaded_instances: [
            { id: laguna, config: { context_length: 131_072 } },
          ],
        },
      ],
    })) as typeof fetch;

  await lmsOnPath(false);

  assert.deepEqual(await discovery.checkLocalConnection(undefined, listing), {
    models: [qwen, laguna],
    refused: { [qwen]: 'A cold local launch needs the LM Studio CLI on PATH.' },
  });

  await lmsOnPath(true);

  assert.deepEqual(await discovery.checkLocalConnection(undefined, listing), {
    models: [qwen, laguna],
    refused: {},
  });
});

test('discovery resolves a relative PATH entry from the home directory the launch runs in', async () => {
  const cold = (async () =>
    Response.json({
      models: [
        {
          type: 'llm',
          key: qwen,
          max_context_length: 262_144,
          loaded_instances: [],
        },
      ],
    })) as typeof fetch;

  const bin = join(homedir(), 'bin');
  await mkdir(bin);
  await writeFile(join(bin, 'lms'), '#!/bin/sh\n');
  await chmod(join(bin, 'lms'), 0o755);

  for (const [path, refused] of [
    ['bin', {}],
    [
      'elsewhere',
      { [qwen]: 'A cold local launch needs the LM Studio CLI on PATH.' },
    ],
  ] as const) {
    vi.stubEnv('PATH', path);

    assert.deepEqual(await discovery.checkLocalConnection(undefined, cold), {
      models: [qwen],
      refused,
    });
  }
});

test('discovery records why a launch would refuse a listed model, and nothing when it would load or reuse it', async () => {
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

  for (const [rows, refused] of [
    [[row([])], {}],
    [[row([instance(qwen, 131_072)])], {}],
    [
      [row([instance(qwen, 4_096)])],
      {
        [qwen]: `LM Studio reports 4096 context tokens for ${qwen}. Reload it under that ID with at least 131072 tokens when idle.`,
      },
    ],
    [
      [row([instance('my-qwen', 131_072)])],
      {
        [qwen]: `LM Studio reports an unknown number of context tokens for ${qwen}. Reload it under that ID with at least 131072 tokens when idle.`,
      },
    ],
    [
      [row([]), row([])],
      {
        [qwen]: `LM Studio could not confirm the loaded instances of ${qwen}.`,
      },
    ],
  ] as const)
    assert.deepEqual(
      await discovery.checkLocalConnection(undefined, listing(...rows)),
      { models: [qwen], refused },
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
    reply.resolve({ models: [qwen], refused: {} });
    const result = await pending;
    assert.equal(result.opencode, true);
    assert.deepEqual(result.local, [qwen]);
    pressure.resolve('warning');
    assert.equal(result.localPressure, undefined);
  } finally {
    reply.resolve({ models: [qwen], refused: {} });
    pressure.resolve('warning');
    await pending;
  }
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
