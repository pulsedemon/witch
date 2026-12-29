import assert from 'node:assert/strict';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { writeMarker } from '../../fixtures/codex-markers.js';
import { test } from 'vitest';
import type { TurnResult } from '../../../src/agents/types.js';
import type { RpcMessage } from '../../../src/agents/codex/json-rpc.js';
import { close, fixture, turnFrame } from '../../fixtures/codex-adapter.js';
import { eventLog, within } from '../../fixtures/within.js';

const catalog = async () => ({
  models: [
    {
      slug: 'model-a',
      context_window: 500_000,
      max_context_window: 1_000_000,
      effective_context_window_percent: 100,
    },
    {
      slug: 'model-b',
      context_window: 256_000,
      max_context_window: 256_000,
      effective_context_window_percent: 100,
    },
    {
      slug: 'model-c',
      context_window: 500_000,
      max_context_window: 1_000_000,
      effective_context_window_percent: 100,
    },
  ],
});

/** a Codex session whose turns stay open until the test completes them, with the wire in the order it crossed. */
async function codex(files: string[] = [], compaction = false) {
  const sending = eventLog<RpcMessage>();
  const sent = sending.events;
  const wire: string[] = [];
  const replies = eventLog<RpcMessage>();

  const f = await fixture(undefined, {
    mode: 'brews',
    onClient(message) {
      sending.record(message);
      wire.push(`sent ${message.method}`);
    },
    onServer(message) {
      const { method, id } = message;

      if (method === 'thread/settings/updated') wire.push(`received ${method}`);

      if (method === undefined && id !== undefined) replies.record(message);
    },
    ...(compaction && {
      model: 'model-a',
      automaticCompaction: true,
      configuration: { model_context_window: 1_000_000 },
      contextCatalog: catalog,
    }),
  });

  for (const name of files) await writeFile(join(f.cwd, name), 'yes');

  const requests = (method: string) =>
    sent.filter((message) => message.method === method);

  const assertChoiceRefused = async (state: string) => {
    assert.equal(f.session.takesModel, false, state);
    assert.equal(f.session.canSelectModel('model-b'), false, state);

    await assert.rejects(
      f.session.selectModel('model-b', 'high'),
      /Stop the current turn/,
      state,
    );

    assert.deepEqual(requests('turn/settings/update'), [], state);
    assert.deepEqual(requests('thread/settings/update'), [], state);
  };

  /** a page with a cursor can arrive before the adapter requests its successor. */
  const featureRead = async () => {
    await replies.received(({ id, result, error }) => {
      if (id !== requests('experimentalFeature/list').at(-1)?.id) return false;

      return (
        error !== undefined ||
        (result as { nextCursor: string | null }).nextCursor === null
      );
    });

    await f.emit();
  };

  /** starts an ordinary turn and waits until Codex has named it and the session has read the feature. */
  const turn = async (index = 1): Promise<{ running: Promise<TurnResult> }> => {
    const running = f.session.send(`turn ${index}`);
    await f.written(`turn-${index}.json`);
    await featureRead();

    return { running };
  };

  return {
    ...f,
    sent,
    wire,
    requests,
    assertChoiceRefused,
    turn,
    featureRead,
    sending,
  };
}

test('a choice during a Codex turn reaches the turn, then the thread, and shows while the turn runs', async () => {
  const f = await codex(['step-switching']);

  try {
    const { running } = await f.turn();
    assert.equal(f.session.takesModel, true);
    await within(f.session.selectModel('model-b', 'high'), 2000, 'the choice');

    assert.deepEqual(
      f.requests('turn/settings/update').map(({ params }) => params),
      [
        {
          threadId: 'native-thread',
          turnId: 'turn-1',
          model: 'model-b',
          effort: 'high',
        },
      ],
    );

    const methods = f.sent.map(({ method }) => method);

    assert.ok(
      methods.indexOf('turn/settings/update') <
        methods.indexOf('thread/settings/update'),
    );

    assert.deepEqual(f.requests('thread/settings/update').at(-1)?.params, {
      threadId: 'native-thread',
      model: 'model-b',
      effort: 'high',
    });

    assert.equal(f.session.info.model, 'model-b');
    await f.emit(turnFrame());
    assert.equal((await within(running, 2000, 'the turn')).status, 'completed');
  } finally {
    await close(f.session, f.cwd);
  }
});

for (const [files, read] of [
  [[], 'off'],
  [['step-switching', 'feature-fail'], 'a failed read'],
] as const)
  test(`with ${read}, a Codex turn takes no choice and the turn gets no settings update`, async () => {
    const f = await codex([...files]);

    try {
      await f.turn();
      await f.assertChoiceRefused(read);
    } finally {
      await close(f.session, f.cwd);
    }
  });

test("the feature read follows Codex's pages until it finds the feature, once per session", async () => {
  const f = await codex(['step-switching', 'feature-pages']);

  try {
    const { running } = await f.turn();
    assert.equal(f.session.takesModel, true);
    await f.emit(turnFrame());
    await within(running, 2000, 'the first turn');
    await f.turn(2);
    assert.equal(f.session.takesModel, true);

    assert.deepEqual(
      f.requests('experimentalFeature/list').map(({ params }) => params),
      [
        { threadId: 'native-thread' },
        { threadId: 'native-thread', cursor: 'page-2' },
      ],
    );
  } finally {
    await close(f.session, f.cwd);
  }
});

test('a Codex turn that is compacting, running a command, being interrupted or not yet named takes no choice', async () => {
  const cases: [
    string,
    (f: Awaited<ReturnType<typeof codex>>) => Promise<void>,
  ][] = [
    [
      'not yet named',
      async (f) => {
        await writeFile(join(f.cwd, 'hold-start'), 'yes');
        void f.session.send('unnamed');
        await f.written('prompt.json');
        await f.featureRead();
      },
    ],
    [
      'running a command',
      async (f) => {
        void f.session.shell('hold');
        await f.written('replied');
        await f.featureRead();
      },
    ],
    [
      'compacting automatically',
      async (f) => {
        await f.turn();

        await f.emit({
          method: 'item/started',
          params: {
            threadId: 'native-thread',
            turnId: 'turn-1',
            item: { id: 'auto', type: 'contextCompaction' },
          },
        });
      },
    ],
    [
      'being interrupted',
      async (f) => {
        await f.turn();
        void f.session.interrupt();
        await f.written('interrupt.json');
      },
    ],
  ];

  for (const [name, start] of cases) {
    const f = await codex(['step-switching']);

    try {
      await start(f);
      await f.assertChoiceRefused(name);

      if (name === 'not yet named')
        await f.emit({
          id: f.requests('turn/start')[0]!.id,
          error: { code: -32602, message: 'Turn refused' },
        });
    } finally {
      await close(f.session, f.cwd);
    }
  }
});

test('a Codex compaction turn takes no choice', async () => {
  const f = await codex(['step-switching']);

  try {
    const compacting = f.session.compact();
    await f.written('compact.json');
    await f.emit(turnFrame('compact-1', 'inProgress'));
    await f.featureRead();
    await f.assertChoiceRefused('manual compaction');
    await f.emit(turnFrame('compact-1', 'interrupted'));

    assert.equal(
      (await within(compacting, 2000, 'interrupted compaction')).status,
      'interrupted',
    );
  } finally {
    await close(f.session, f.cwd);
  }
});

test('during a turn, only a choice that keeps the compaction window can apply', async () => {
  const f = await codex(['step-switching'], true);

  try {
    await f.turn();
    assert.equal(f.session.takesModel, true);
    assert.equal(f.session.canSelectModel('model-b'), false);
    assert.equal(f.session.canSelectModel('model-c'), true);
  } finally {
    await close(f.session, f.cwd);
  }
});

test('a turn update Codex refuses fails the choice with its reason and leaves the thread settings alone', async () => {
  const f = await codex(['step-switching', 'turn-settings-refused']);

  try {
    await f.turn();

    await assert.rejects(
      f.session.selectModel('model-b', 'high'),
      /admitted safety settings/,
    );

    assert.equal(f.requests('turn/settings/update').length, 1);
    assert.deepEqual(f.requests('thread/settings/update'), []);
    assert.equal(f.session.info.model, 'model-a');
  } finally {
    await close(f.session, f.cwd);
  }
});

test('a turn that starts while Codex is refusing a choice still runs', async () => {
  const f = await codex([
    'step-switching',
    'turn-settings-refused',
    'hold-turn-settings',
  ]);

  try {
    const { running } = await f.turn();

    const refused = assert.rejects(
      f.session.selectModel('model-b', 'high'),
      /admitted safety settings/,
    );

    await f.sending.received(({ method }) => method === 'turn/settings/update');
    await f.emit(turnFrame());
    await within(running, 2000, 'the first turn');
    const next = f.session.send('turn 2');
    await writeMarker(f.cwd, 'release');
    await refused;
    await f.written('turn-2.json');
    await f.emit(turnFrame('turn-2'));

    assert.equal(
      (await within(next, 2000, 'the next turn')).status,
      'completed',
    );
  } finally {
    await close(f.session, f.cwd);
  }
});

test('a turn Codex refuses to put back is named in the failed choice', async () => {
  const f = await codex([
    'step-switching',
    'thread-settings-refused',
    'turn-restore-refused',
  ]);

  try {
    await f.turn();

    await assert.rejects(
      f.session.selectModel('model-b', 'high'),
      /thread settings refused; Codex also refused to put the running turn back, so it keeps model-b/,
    );

    assert.equal(f.requests('turn/settings/update').length, 2);
  } finally {
    await close(f.session, f.cwd);
  }
});

test('a thread update Codex refuses after the turn took the choice puts the turn back', async () => {
  const f = await codex(['step-switching', 'thread-settings-refused']);

  try {
    await f.turn();

    await assert.rejects(
      f.session.selectModel('model-b', 'high'),
      /thread settings refused/,
    );

    assert.deepEqual(
      f.requests('turn/settings/update').map(({ params }) => params),
      [
        {
          threadId: 'native-thread',
          turnId: 'turn-1',
          model: 'model-b',
          effort: 'high',
        },
        {
          threadId: 'native-thread',
          turnId: 'turn-1',
          model: 'model-a',
          effort: 'low',
        },
      ],
    );

    assert.equal(f.session.info.model, 'model-a');
  } finally {
    await close(f.session, f.cwd);
  }
});

test('a feature read that failed is read again when the next turn starts', async () => {
  const f = await codex(['step-switching', 'feature-fail']);

  try {
    const { running } = await f.turn();
    assert.equal(f.session.takesModel, false);
    await rm(join(f.cwd, 'feature-fail'));
    await f.emit(turnFrame());
    await within(running, 2000, 'the first turn');
    await f.turn(2);
    assert.equal(f.session.takesModel, true);
    assert.equal(f.requests('experimentalFeature/list').length, 2);
  } finally {
    await close(f.session, f.cwd);
  }
});

test('a choice during a turn with automatic compaction on applies without reloading the thread', async () => {
  const f = await codex(['step-switching'], true);

  try {
    await f.turn();
    const before = f.sent.length;
    await within(f.session.selectModel('model-c', 'high'), 2000, 'the choice');

    assert.deepEqual(
      f.sent.slice(before).map(({ method }) => method),
      ['turn/settings/update', 'thread/settings/update'],
    );

    assert.equal(f.session.info.model, 'model-c');
  } finally {
    await close(f.session, f.cwd);
  }
});

test('a turn that ended before its update still keeps the choice for later turns', async () => {
  const f = await codex(['step-switching', 'turn-settings-ended']);

  try {
    await f.turn();
    await within(f.session.selectModel('model-b', 'high'), 2000, 'the choice');
    assert.equal(f.requests('thread/settings/update').length, 1);
    assert.equal(f.session.info.model, 'model-b');
  } finally {
    await close(f.session, f.cwd);
  }
});

test('a cleared effort stays off the turn update, and an unchanged choice sends nothing', async () => {
  const f = await codex(['step-switching']);

  try {
    await f.turn();
    await within(f.session.selectModel('model-b', null), 2000, 'the choice');

    assert.deepEqual(f.requests('turn/settings/update').at(-1)?.params, {
      threadId: 'native-thread',
      turnId: 'turn-1',
      model: 'model-b',
    });

    const count = f.sent.length;
    await within(f.session.selectModel('model-b'), 2000, 'the same choice');
    assert.equal(f.sent.length, count);
  } finally {
    await close(f.session, f.cwd);
  }
});

for (const next of ['send', 'compact'] as const)
  test(`a ${next} after the turn ends waits for the choice to reach the thread first`, async () => {
    const f = await codex(['step-switching']);

    try {
      const { running } = await f.turn();
      const selecting = f.session.selectModel('held', 'high');
      // the fixture holds the thread's settings notification until `release`
      await f.written('replied');
      await f.emit(turnFrame());
      await within(running, 2000, 'the first turn');

      const following =
        next === 'send' ? f.session.send('turn 2') : f.session.compact();

      const method = next === 'send' ? 'turn/start' : 'thread/compact/start';
      await writeMarker(f.cwd, 'release');
      await within(selecting, 2000, 'the choice');
      await f.written(next === 'send' ? 'turn-2.json' : 'compact.json');
      const updated = f.wire.indexOf('received thread/settings/updated');

      assert.ok(
        updated >= 0 && updated < f.wire.lastIndexOf(`sent ${method}`),
        f.wire.join('\n'),
      );

      if (next === 'send') {
        const start = JSON.parse(
          await readFile(join(f.cwd, 'turn-2.json'), 'utf8'),
        ) as { params: { effort?: string } };

        assert.equal(start.params.effort, 'high');
        assert.equal(f.session.info.model, 'held');
        await f.emit(turnFrame('turn-2'));
        await within(following, 2000, 'the second turn');
      } else {
        await f.emit(
          turnFrame('compact-2', 'inProgress'),
          turnFrame('compact-2', 'interrupted'),
        );

        assert.equal(
          (await within(following, 2000, 'interrupted compaction')).status,
          'interrupted',
        );
      }
    } finally {
      await close(f.session, f.cwd);
    }
  });

test('a completed older turn cannot accept a model choice while dispatch waits for its reply', async () => {
  const f = await codex(['step-switching', 'hold-start']);

  try {
    const running = f.session.send('waiting for dispatch');
    await f.written('prompt.json');
    await f.featureRead();

    const reply = JSON.parse(
      await readFile(join(f.cwd, 'prompt.json'), 'utf8'),
    ) as { id: number };

    const oldTurn = { id: 'older', items: [], status: 'inProgress' };

    await f.emit(
      {
        method: 'turn/started',
        params: { threadId: 'native-thread', turn: oldTurn },
      },
      {
        method: 'turn/completed',
        params: {
          threadId: 'native-thread',
          turn: { ...oldTurn, status: 'completed' },
        },
      },
    );

    await f.assertChoiceRefused('before the dispatch reply');

    await f.emit({
      id: reply.id,
      result: { turn: { id: 'current', items: [], status: 'inProgress' } },
    });

    await f.session.selectModel('model-b', 'high');

    assert.deepEqual(
      f.requests('turn/settings/update').map(({ params }) => params),
      [
        {
          threadId: 'native-thread',
          turnId: 'current',
          model: 'model-b',
          effort: 'high',
        },
      ],
    );

    await f.emit(turnFrame('current'));
    assert.equal((await running).status, 'completed');
  } finally {
    await close(f.session, f.cwd);
  }
});
