import assert from 'node:assert/strict';
import { test, vi } from 'vitest';
import { setImmediate } from 'node:timers/promises';
import {
  LATEST_READ_MS,
  ModelCatalog,
  modelKey,
  modelName,
  modelTarget,
} from '../../../src/core/runtime/models.js';
import { FixtureAgent } from '../../fixtures/agent.js';
import { scratch } from '../../fixtures/scratch.js';
import { settled, within } from '../../fixtures/within.js';

test('catalogs preserve runtime order and identity, and reuse inactive lists until a refresh, without connecting inactive agents', async () => {
  const [a, b, missing] = ['a', 'b', 'missing'].map(
    (id) => new FixtureAgent(id),
  );

  a!.catalog.splice(0, 2, { id: 'same', label: 'First', efforts: ['high'] });
  b!.catalog.splice(0, 2, { id: 'same', label: 'Second', efforts: ['low'] });
  const cwd = await scratch('witch-models-');

  const active = await a!.connect({
    cwd,
    executable: 'a',
    memoryDirectories: [],
    onEvent: () => {},
    onProcess: async () => {},
  });

  const models = active.models;

  active.models = async (refresh) =>
    refresh
      ? [{ id: 'same', label: 'Refreshed', efforts: ['high'] }]
      : models();

  const errors: unknown[] = [];

  const catalog = new ModelCatalog(
    [
      { adapter: a!, executable: 'a' },
      { adapter: b!, executable: 'b' },
      { adapter: missing! },
    ],
    (error) => errors.push(error),
  );

  try {
    assert.deepEqual(await catalog.read(cwd, active, { refresh: true }), [
      { agent: 'a', id: 'same', label: 'Refreshed', efforts: ['high'] },
      { agent: 'b', id: 'same', label: 'Second', efforts: ['low'] },
    ]);

    assert.deepEqual(a!.discoveries, []);
    assert.equal(b!.discoveries[0]!.cwd, cwd);
    assert.equal(b!.discoveries[0]!.executable, 'b');
    assert.equal(b!.sessions.length, 0);
    assert.deepEqual(missing!.discoveries, []);
    assert.equal(active.closed, false);

    assert.deepEqual((await catalog.read(cwd, active)).map(modelKey), [
      'a:same',
      'b:same',
    ]);

    assert.equal(b!.discoveries.length, 1);
    b!.failDiscovery = true;

    assert.deepEqual(
      (await catalog.read(cwd, active, { refresh: true })).map(modelKey),
      ['a:same'],
    );

    assert.match(String(errors[0]), /b: Discovery failed/);

    assert.deepEqual((await catalog.read(cwd)).map(modelKey), [
      'a:same',
      'b:same',
    ]);

    assert.equal(a!.discoveries.length, 1);
    assert.equal(b!.discoveries.length, 2);
    assert.equal(a!.sessions.length, 1);
    assert.equal(b!.sessions.length, 0);
  } finally {
    await active.close();
  }
});

test('catalog cancellation waits for every discovery to finish cleanup before rejecting', async () => {
  const agents = ['a', 'b'].map((id) => new FixtureAgent(id));
  const entered = agents.map(() => Promise.withResolvers<AbortSignal>());
  const closed = agents.map(() => Promise.withResolvers<void>());
  const cancelled = agents.map(() => Promise.withResolvers<void>());

  agents.forEach((agent, index) => {
    agent.models = async (options) => {
      entered[index]!.resolve(options.signal!);

      options.signal!.addEventListener(
        'abort',
        () => cancelled[index]!.resolve(),
        {
          once: true,
        },
      );

      await cancelled[index]!.promise;
      await closed[index]!.promise;
      options.signal!.throwIfAborted();

      return [];
    };
  });

  const errors: unknown[] = [];

  const catalog = new ModelCatalog(
    agents.map((adapter) => ({ adapter, executable: adapter.id })),
    (error) => errors.push(error),
  );

  const pending = catalog.read('/fixture');
  const isSettled = settled(pending);

  const rejected = assert.rejects(
    within(pending, 2000, 'catalog cancellation'),
    { name: 'AbortError' },
  );

  try {
    const signals = await Promise.all(entered.map((entry) => entry.promise));
    catalog.cancel();
    assert.ok(signals.every((signal) => signal.aborted));
    closed[0]!.resolve();
    await setImmediate();
    assert.equal(isSettled(), false);
    closed[1]!.resolve();
    await rejected;
    assert.deepEqual(errors, []);
  } finally {
    catalog.cancel();

    for (const cancel of cancelled) cancel.resolve();

    for (const close of closed) close.resolve();

    await pending.catch(() => {});
    await rejected.catch(() => {});
  }
});

test('latest models are read once per process, again on a refresh or after a failure, and cancel with discovery', async () => {
  const [a, b] = [new FixtureAgent('a'), new FixtureAgent('b')];
  const reads: (AbortSignal | undefined)[] = [];
  let failing = true;
  const gate: { hold?: Promise<void> } = {};

  a.latest = async ({ signal }) => {
    reads.push(signal);
    await gate.hold;
    signal?.throwIfAborted();

    if (failing) throw new Error('latest failed');

    return { opus: 'a-opus-2' };
  };

  const errors: unknown[] = [];

  const catalog = new ModelCatalog(
    [
      { adapter: a, executable: 'a' },
      { adapter: b, executable: 'b' },
    ],
    (error) => errors.push(error),
  );

  const cwd = await scratch('witch-latest-');
  await catalog.read(cwd);
  assert.deepEqual(catalog.latest, { a: {} });
  assert.match(String(errors[0]), /a: latest failed/);
  failing = false;
  await catalog.read(cwd);
  assert.deepEqual(catalog.latest, { a: { opus: 'a-opus-2' } });
  await catalog.read(cwd);
  assert.equal(reads.length, 2);
  await catalog.read(cwd, undefined, { refresh: true });
  assert.equal(reads.length, 3);
  let release!: () => void;
  gate.hold = new Promise((resolve) => (release = resolve));
  const reading = catalog.read(cwd, undefined, { refresh: true });
  await setImmediate();
  catalog.cancel(new Error('stop'));
  release();
  await assert.rejects(reading);
  assert.equal(reads.at(-1)!.aborted, true);
});

test('a latest read that has not answered in time is stopped and reported, and the catalog read finishes', async () => {
  const a = new FixtureAgent('a');
  let signal: AbortSignal | undefined;

  a.latest = (options) =>
    new Promise((_resolve, reject) => {
      signal = options.signal;
      signal?.addEventListener('abort', () => reject(signal!.reason));
    });

  const errors: unknown[] = [];

  const catalog = new ModelCatalog([{ adapter: a, executable: 'a' }], (error) =>
    errors.push(error),
  );

  const cwd = await scratch('witch-latest-');
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

  try {
    const reading = catalog.read(cwd);
    vi.advanceTimersByTime(LATEST_READ_MS - 1);
    assert.equal(signal!.aborted, false);
    vi.advanceTimersByTime(1);
    await reading;
  } finally {
    vi.useRealTimers();
  }

  assert.match(String(errors[0]), /a: the alias read timed out/);
  assert.deepEqual(catalog.latest, { a: {} });
});

// the other runtime comes first, so a lost active-runtime preference picks it
const catalog = {
  models: [
    { agent: 'claude', id: 'only-claude', label: 'Only', efforts: [] },
    { agent: 'claude', id: 'shared', label: 'Shared', efforts: [] },
    { agent: 'codex', id: 'shared', label: 'Shared', efforts: [] },
  ],
  latest: { claude: { sonnet: 'claude-sonnet-x' } },
};

test('explicit targets parse registered prefixes and retain native IDs containing colons', () => {
  for (const [text, expected] of [
    ['haiku', { agent: 'codex', id: 'haiku' }],
    ['claude:haiku', { agent: 'claude', id: 'haiku' }],
    ['vendor:model', { agent: 'codex', id: 'vendor:model' }],
    ['claude:vendor:model', { agent: 'claude', id: 'vendor:model' }],
  ] as const)
    assert.deepEqual(
      modelTarget(text, 'codex', ['codex', 'claude'], catalog),
      expected,
    );

  assert.throws(
    () => modelTarget('claude:', 'codex', ['codex', 'claude'], catalog),
    /Choose a model ID/,
  );
});

test('unprefixed IDs go to the runtime whose models or alias targets list them, preferring the active one', () => {
  for (const [text, agent] of [
    ['only-claude', 'claude'],
    ['claude-sonnet-x', 'claude'],
    ['shared', 'codex'],
  ] as const)
    assert.deepEqual(modelTarget(text, 'codex', ['codex', 'claude'], catalog), {
      agent,
      id: text,
    });
});

const named = {
  models: [
    {
      agent: 'claude',
      id: 'default',
      label: 'Default (recommended)',
      resolved: 'claude-opus-5-5',
      efforts: [],
    },
    {
      agent: 'claude',
      id: 'opus',
      label: 'Opus',
      resolved: 'claude-opus-5-5',
      efforts: [],
    },
    {
      agent: 'claude',
      id: 'big',
      label: 'Big',
      resolved: 'claude-fable-5-2[1m]',
      efforts: [],
    },
    {
      agent: 'claude',
      id: 'custom',
      label: 'Custom Model',
      resolved: 'in-house-7',
      efforts: [],
    },
    {
      agent: 'codex',
      id: 'gpt-6.1-terra',
      label: 'GPT-6.1 Terra',
      efforts: [],
    },
  ],
};

const unlisted = { models: [] };

test('a Claude alias or its concrete ID names the model with its version, which the alias label lacks', () => {
  assert.equal(modelName(named, 'claude', 'opus'), 'Opus 5.5');
  assert.equal(modelName(named, 'claude', 'claude-opus-5-5'), 'Opus 5.5');
});

test('a Claude model with no catalog row is named from its ID', () => {
  assert.equal(modelName(unlisted, 'claude', 'claude-fable-5-2'), 'Fable 5.2');
});

test('a 1M suffix on the ID or on a row’s resolved ID is left out of the name', () => {
  assert.equal(
    modelName(unlisted, 'claude', 'claude-opus-5-5[1m]'),
    'Opus 5.5',
  );

  assert.equal(modelName(named, 'claude', 'big'), 'Fable 5.2');
});

test('a dated Claude ID drops its date, and a zero minor drops the minor', () => {
  assert.equal(
    modelName(unlisted, 'claude', 'claude-sonnet-4-20250514'),
    'Sonnet 4',
  );

  assert.equal(
    modelName(unlisted, 'claude', 'claude-haiku-4-5-20251001'),
    'Haiku 4.5',
  );

  assert.equal(modelName(unlisted, 'claude', 'claude-opus-4-0'), 'Opus 4');
});

test('a Codex row names its model by its label', () => {
  assert.equal(modelName(named, 'codex', 'gpt-6.1-terra'), 'GPT-6.1 Terra');
});

test('a Claude alias row whose model fits no version form names it by its label, and the default row does not', () => {
  assert.equal(modelName(named, 'claude', 'custom'), 'Custom Model');

  assert.equal(
    modelName(
      {
        models: [
          {
            agent: 'claude',
            id: 'default',
            label: 'Default (recommended)',
            resolved: 'in-house-7',
            efforts: [],
          },
        ],
      },
      'claude',
      'default',
    ),
    'default',
  );
});

test('a Claude-shaped ID on the Codex runtime is not parsed', () => {
  assert.equal(
    modelName(unlisted, 'codex', 'claude-opus-5-5'),
    'claude-opus-5-5',
  );
});

test('an unlisted ID that fits no known form comes back as given', () => {
  assert.equal(
    modelName(unlisted, 'claude', 'claude-3-5-sonnet-20241022'),
    'claude-3-5-sonnet-20241022',
  );

  assert.equal(modelName(unlisted, 'codex', 'gpt-9-hidden'), 'gpt-9-hidden');
});
