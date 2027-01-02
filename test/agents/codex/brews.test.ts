import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { access, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { writeMarker } from '../../fixtures/codex-markers.js';
import { describe, test, vi } from 'vitest';
import { scratch } from '../../fixtures/scratch.js';
import { within } from '../../fixtures/within.js';
import {
  fixture,
  close,
  controlledFixture,
  stopCommands,
  commandFrame,
  turnFrame,
} from '../../fixtures/codex-adapter.js';

const terminals = (...entries: [string, string][]) => ({
  data: entries.map(([itemId, command], index) => ({
    itemId,
    command,
    processId: String(index + 1),
    cwd: '/fixture',
    osPid: null,
    cpuPercent: null,
    rssKb: null,
  })),
  nextCursor: null,
});

test('scripted Codex delivers each batch once and in order without directory notifications', async (t) => {
  const preload = `
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    const watch = fs.watch;
    fs.watch = (path, ...args) => fs.statSync(path).isDirectory()
      ? { ref() {}, unref() {} }
      : watch(path, ...args);
    syncBuiltinESMExports();
  `;

  vi.stubEnv(
    'NODE_OPTIONS',
    `${process.env.NODE_OPTIONS ?? ''} --import=data:text/javascript,${encodeURIComponent(preload)}`,
  );

  t.onTestFinished(() => {
    vi.unstubAllEnvs();
  });

  const f = await fixture(undefined, { mode: 'brews' });
  t.onTestFinished(() => close(f.session, f.cwd));

  for (const message of ['first batch', 'second batch'])
    await f.emit({
      method: 'error',
      params: { error: { message }, willRetry: true },
    });

  assert.deepEqual(
    f.events.flatMap((event) => (event.type === 'notice' ? [event.text] : [])),
    ['first batch', 'fixture barrier 1', 'second batch', 'fixture barrier 2'],
  );
});

for (const gone of [false, true])
  test(
    'a switching brew requires a positive termination receipt, gone=' + gone,
    async (t) => {
      const f = await controlledFixture();
      t.onTestFinished(() => close(f.session, f.cwd));
      const turn = f.session.send('start');
      await f.written('turn-1.json');
      await f.emit(commandFrame('long'), turnFrame());
      await turn;
      const result = terminals(['long', 'build']);
      await f.reply(1, { result });
      const [brew] = f.commands();
      assert.ok(brew);
      const commands = f.session.commands!;

      commands.switching = (id, startedAt) =>
        id === brew.id && startedAt === brew.startedAt;

      if (gone) await writeMarker(f.cwd, 'terminal-gone');

      const closing = f.session.close();
      await f.written('list-2.json');
      await writeMarker(f.cwd, 'list-reply-2.json', { result });
      await closing;

      assert.deepEqual(
        JSON.parse(await readFile(join(f.cwd, 'terminated.jsonl'), 'utf8')),
        { threadId: 'native-thread', processId: '1' },
      );

      assert.equal(commands.terminated?.(brew.id, brew.startedAt), !gone);
    },
  );

test('an ended turn’s commands stay unlisted until a list read settles them', async () => {
  const f = await controlledFixture();

  const unlisted = () =>
    f.events
      .flatMap((e) => (e.type === 'unlisted-commands' ? [e.commands] : []))
      .map((commands) => commands.map(({ description }) => description));

  try {
    const first = f.session.send('first');
    await f.written('turn-1.json');
    await f.emit(commandFrame('done'), commandFrame('live'), turnFrame());
    await first;
    await f.written('list-1.json');
    const both = ['provisional done', 'provisional live'];
    assert.deepEqual(unlisted(), [both]);
    // a second read over the same commands adds nothing
    const second = f.session.send('second');
    await f.written('turn-2.json');
    await f.emit(turnFrame('turn-2'));
    await second;
    await f.written('list-2.json');
    assert.deepEqual(unlisted(), [both]);
    await f.emit(commandFrame('done', 'turn-1', 'native-thread', 'completed'));
    assert.deepEqual(unlisted().at(-1), ['provisional live']);
    // one of the two reads coming back empty leaves the other looking
    await f.reply(1, { result: terminals() });
    assert.deepEqual(unlisted().at(-1), ['provisional live']);
    // a failed read settles nothing
    await f.reply(2, { error: { code: -32000, message: 'no list' } });
    assert.deepEqual(unlisted().at(-1), ['provisional live']);
    assert.deepEqual(f.commands(), []);

    assert.ok(
      f.events.some((e) => e.type === 'notice' && e.text.includes('no list')),
    );

    const third = f.session.send('third');
    await f.written('turn-3.json');
    await f.emit(turnFrame('turn-3'));
    await third;
    await f.reply(3, { result: terminals() });
    assert.deepEqual(unlisted().at(-1), []);
  } finally {
    await close(f.session, f.cwd);
  }
});

test('an older list error leaves a newer list’s answer standing', async () => {
  const f = await controlledFixture();

  try {
    const first = f.session.send('first');
    await f.written('turn-1.json');
    await f.emit(commandFrame('gone'), turnFrame());
    await first;
    await f.written('list-1.json');
    const second = f.session.send('second');
    await f.written('turn-2.json');
    await f.emit(turnFrame('turn-2'));
    await second;
    await f.reply(2, { result: terminals() });
    await f.reply(1, { error: { code: -32000, message: 'no list' } });

    assert.deepEqual(
      f.events.findLast((e) => e.type === 'unlisted-commands')?.commands,
      [],
    );
  } finally {
    await close(f.session, f.cwd);
  }
});

test('Codex commands become brews only after their originating turn ends, timed from when they started', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const f = await controlledFixture();

  try {
    const first = f.session.send('first');
    await f.written('turn-1.json');
    vi.setSystemTime(10_000);
    await f.emit(commandFrame('short'), commandFrame('long'));
    vi.setSystemTime(20_000);
    assert.deepEqual(f.commands(), []);

    await assert.rejects(access(join(f.cwd, 'list-1.json')), {
      code: 'ENOENT',
    });

    await f.emit(
      commandFrame('short', 'turn-1', 'native-thread', 'completed'),
      turnFrame(),
    );

    assert.equal((await within(first, 2000, 'first turn')).status, 'completed');
    await f.written('list-1.json');
    assert.equal(f.session.switchBlocked, true);
    const second = f.session.send('second');
    await f.written('turn-2.json');
    await f.emit(turnFrame('turn-2'));

    assert.equal(
      (await within(second, 2000, 'second turn')).status,
      'completed',
    );

    await f.written('list-2.json');
    assert.deepEqual(f.commands(), []);
    await f.reply(2, { result: terminals(['long', 'run the long command']) });
    await f.reply(1, { result: terminals(['long', 'run the long command']) });
    assert.equal(f.session.switchBlocked, false);

    assert.deepEqual(f.commands(), [
      {
        id: 'native-thread/long',
        description: 'run the long command',
        status: 'running',
        startedAt: 10_000,
        unlisted: { description: 'provisional long' },
      },
    ]);

    await f.emit(commandFrame('long', 'turn-1', 'native-thread', 'completed'));

    assert.deepEqual(
      f.commands().map(({ status }) => status),
      ['running', 'completed'],
    );

    assert.equal(f.commands()[1]!.id, f.commands()[0]!.id);
    assert.equal(f.commands()[1]!.description, 'run the long command');
  } finally {
    await close(f.session, f.cwd);
  }
});

test('Codex brew order follows command starts', async () => {
  const f = await controlledFixture();

  try {
    const sending = f.session.send('order');
    await f.written('turn-1.json');
    await f.emit(commandFrame('a'), commandFrame('b'), turnFrame());
    await sending;

    await f.reply(1, {
      result: terminals(['b', 'second command'], ['a', 'first command']),
    });

    assert.deepEqual(
      f.commands().map(({ description }) => description),
      ['first command', 'second command'],
    );

    const request = JSON.parse(
      await readFile(join(f.cwd, 'list-1.json'), 'utf8'),
    );

    assert.deepEqual(request.params, { threadId: 'native-thread' });
  } finally {
    await close(f.session, f.cwd);
  }
});

test('a Codex brew listed on a later terminal page still becomes a brew', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const f = await controlledFixture();

  try {
    const sending = f.session.send('paged');
    await f.written('turn-1.json');
    await f.emit(commandFrame('late'), turnFrame());
    await sending;

    await f.reply(1, {
      result: {
        ...terminals(['other', 'unrelated command']),
        nextCursor: 'page-2',
      },
    });

    await f.written('list-2.json');

    const request = JSON.parse(
      await readFile(join(f.cwd, 'list-2.json'), 'utf8'),
    );

    assert.equal(request.params.cursor, 'page-2');
    assert.deepEqual(f.commands(), []);
    await f.reply(2, { result: terminals(['late', 'second page command']) });

    assert.deepEqual(f.commands(), [
      {
        id: 'native-thread/late',
        description: 'second page command',
        startedAt: Date.now(),
        status: 'running',
        unlisted: { description: 'provisional late' },
      },
    ]);
  } finally {
    await close(f.session, f.cwd);
  }
});

describe('a stale terminal list cannot revive a completed command or admit a later foreground command', () => {
  for (const stale of [true, false])
    test(stale ? 'old snapshot' : 'later snapshot', async () => {
      const f = await controlledFixture();

      try {
        const first = f.session.send('first');
        await f.written('turn-1.json');
        await f.emit(commandFrame('live'));

        if (stale) await f.emit(commandFrame('gone'), commandFrame('reused'));

        await f.emit(turnFrame());
        await first;
        await f.written('list-1.json');

        if (stale)
          await f.emit(
            commandFrame('gone', 'turn-1', 'native-thread', 'completed'),
            commandFrame('reused', 'turn-1', 'native-thread', 'completed'),
          );

        const second = f.session.send('second');
        await f.written('turn-2.json');
        const laterId = stale ? 'reused' : 'new';
        await f.emit(commandFrame(laterId, 'turn-2'));
        const listing: [string, string][] = [['live', 'survivor']];

        if (stale) listing.push(['gone', 'old gone'], ['reused', 'old reused']);
        else listing.push(['new', 'foreground']);

        await f.reply(1, { result: terminals(...listing) });

        assert.deepEqual(
          f.commands().map(({ description }) => description),
          ['survivor'],
        );

        await f.emit(
          commandFrame('live', 'turn-1', 'native-thread', 'completed'),
          commandFrame(laterId, 'turn-2', 'native-thread', 'completed'),
          turnFrame('turn-2'),
        );

        await second;

        assert.deepEqual(
          f.commands().map(({ status }) => status),
          ['running', 'completed'],
        );
      } finally {
        await close(f.session, f.cwd);
      }
    });
});

describe('Codex brews survive turn interruption and retain native terminal results', () => {
  for (const [turnStatus, status, exitCode, expected] of [
    ['interrupted', 'completed', 0, 'completed'],
    ['failed', 'failed', -1, 'failed'],
    ['completed', 'declined', -1, 'failed'],
    ['completed', 'failed', 7, 'failed'],
  ] as const)
    test(`${turnStatus} turn, ${status} command, exit ${exitCode}`, async () => {
      const f = await controlledFixture();

      try {
        const sending = f.session.send('status');
        await f.written('turn-1.json');
        await f.emit(commandFrame('command'), turnFrame('turn-1', turnStatus));
        assert.equal((await sending).status, turnStatus);

        await f.reply(1, {
          result: terminals(['command', 'surviving command']),
        });

        assert.deepEqual(
          f.commands().map(({ status }) => status),
          ['running'],
        );

        if (turnStatus === 'interrupted') {
          const later = f.session.send('later');
          await f.written('turn-2.json');
          await f.emit(turnFrame('turn-2', 'interrupted'));
          assert.equal((await later).status, 'interrupted');

          assert.deepEqual(
            f.commands().map(({ status }) => status),
            ['running'],
          );
        }

        await f.emit(
          commandFrame('command', 'turn-1', 'native-thread', status, exitCode),
        );

        assert.deepEqual(
          f.commands().map(({ status }) => status),
          ['running', expected],
        );
      } finally {
        await close(f.session, f.cwd);
      }
    });
});

test("a child's late command completion ends only its own brew", async () => {
  const f = await controlledFixture();

  try {
    await f.emit(
      turnFrame('old', 'inProgress', 'child-thread'),
      turnFrame('other', 'inProgress', 'grandchild-thread'),
      commandFrame('command', 'old', 'child-thread'),
      commandFrame('command', 'other', 'grandchild-thread'),
      commandFrame('unknown', 'stray', 'unknown-thread'),
      commandFrame('unknown', 'stray', 'unknown-thread', 'completed'),
      turnFrame('old', 'completed', 'child-thread'),
      turnFrame('other', 'completed', 'grandchild-thread'),
    );

    await f.reply(1, { result: terminals(['command', 'first child command']) });

    await f.reply(2, {
      result: terminals(['command', 'second child command']),
    });

    await assert.rejects(access(join(f.cwd, 'list-3.json')), {
      code: 'ENOENT',
    });

    assert.deepEqual(
      f.commands().map(({ id }) => id),
      ['child-thread/command', 'grandchild-thread/command'],
    );

    await f.emit(
      turnFrame('new', 'inProgress', 'child-thread'),
      commandFrame('command', 'old', 'child-thread', 'completed'),
    );

    assert.deepEqual(
      f.commands().map(({ id, status }) => [id, status]),
      [
        ['child-thread/command', 'running'],
        ['grandchild-thread/command', 'running'],
        ['child-thread/command', 'completed'],
      ],
    );

    await f.emit(
      commandFrame('command', 'other', 'grandchild-thread', 'failed', 7),
    );

    assert.equal(f.commands()[3]!.id, 'grandchild-thread/command');
    assert.equal(f.commands()[3]!.status, 'failed');
  } finally {
    await close(f.session, f.cwd);
  }
});

test('unloading a child stops only its brews and discards pending terminal discovery', async (t) => {
  const f = await controlledFixture();
  t.onTestFinished(() => close(f.session, f.cwd));
  const threadId = 'child';

  const status = (type: string) => ({
    method: 'thread/status/changed',
    params: { threadId, status: { type } },
  });

  await f.emit(
    turnFrame('one', 'inProgress', threadId),
    commandFrame('same', 'one', threadId),
    turnFrame('one', 'completed', threadId),
    turnFrame('other', 'inProgress', 'sibling'),
    commandFrame('same', 'other', 'sibling'),
    turnFrame('other', 'completed', 'sibling'),
  );

  await f.reply(1, { result: terminals(['same', 'child command']) });
  await f.reply(2, { result: terminals(['same', 'sibling command']) });

  await f.emit(
    turnFrame('two', 'inProgress', threadId),
    commandFrame('pending', 'two', threadId),
    status('idle'),
    turnFrame('two', 'completed', threadId),
  );

  await f.written('list-3.json');
  assert.equal(f.commands().length, 2);
  await f.emit(status('notLoaded'));
  await f.reply(3, { result: terminals(['pending', 'late command']) });

  await f.emit(
    commandFrame('same', 'one', threadId, 'failed', 7),
    commandFrame('same', 'other', 'sibling', 'completed'),
  );

  assert.deepEqual(
    f.commands().map(({ id, status }) => [id, status]),
    [
      ['child/same', 'running'],
      ['sibling/same', 'running'],
      ['child/same', 'stopped'],
      ['sibling/same', 'completed'],
    ],
  );

  assert.equal(f.session.backgroundActive, false);
});

for (const stopped of [false, true])
  test(`a child unload confirms a switching brew's shutdown ${stopped ? 'after' : 'before'} the command registry stops`, async (t) => {
    const f = await controlledFixture();
    t.onTestFinished(() => close(f.session, f.cwd));
    const threadId = 'child';

    await f.emit(
      turnFrame('one', 'inProgress', threadId),
      commandFrame('build', 'one', threadId),
      turnFrame('one', 'completed', threadId),
    );

    const result = terminals(['build', 'child build']);
    await f.reply(1, { result });
    const [brew] = f.commands();
    assert.ok(brew);
    const commands = f.session.commands!;

    commands.switching = (id, startedAt) =>
      id === brew.id && startedAt === brew.startedAt;

    const closing = f.session.close();
    await f.written('list-2.json');

    if (stopped) stopCommands(f.session);

    await f.emit({
      method: 'thread/status/changed',
      params: { threadId, status: { type: 'notLoaded' } },
    });

    await writeMarker(f.cwd, 'list-reply-2.json', { result });
    await closing;
    assert.equal(commands.terminated?.(brew.id, brew.startedAt), true);

    await assert.rejects(access(join(f.cwd, 'terminated.jsonl')), {
      code: 'ENOENT',
    });
  });

test('terminal discovery failure preserves the turn and retries at the next turn end', async () => {
  const f = await controlledFixture();

  try {
    for (let index = 1; index <= 3; index++) {
      const sending = f.session.send(`turn ${index}`);
      await f.written(`turn-${index}.json`);

      if (index === 1) await f.emit(commandFrame('command'));

      await f.emit(turnFrame(`turn-${index}`));
      assert.equal((await sending).status, 'completed');

      await f.reply(
        index,
        index === 1
          ? { error: { message: 'list rejected' } }
          : {
              result:
                index === 2
                  ? { data: [{ itemId: 'command', command: 5 }] }
                  : terminals(['command', 'eventual command']),
            },
      );

      assert.equal(f.commands().length, index === 3 ? 1 : 0);
    }

    assert.equal(
      f.events.filter(
        (event) =>
          event.type === 'notice' && event.text.includes('could not list'),
      ).length,
      2,
    );

    assert.deepEqual(
      f.commands().map(({ description, status }) => [description, status]),
      [['eventual command', 'running']],
    );
  } finally {
    await close(f.session, f.cwd);
  }
});

describe('closing or losing Codex clears brews and ignores pending discovery', () => {
  for (const loss of [false, true])
    test(loss ? 'process exit' : 'close', async () => {
      const f = await controlledFixture();

      try {
        const first = f.session.send('first');
        await f.written('turn-1.json');
        await f.emit(commandFrame('listed'), turnFrame());
        await first;
        await f.reply(1, { result: terminals(['listed', 'listed command']) });
        const second = f.session.send('second');
        await f.written('turn-2.json');
        await f.emit(commandFrame('pending', 'turn-2'), turnFrame('turn-2'));
        await second;
        await f.written('list-2.json');

        if (loss) {
          await writeMarker(f.cwd, 'exit');
          await f.received((event) => event.type === 'closed');
          assert.equal(f.session.closed, true);
        } else {
          const third = f.session.send('third');
          await f.written('turn-3.json');
          const closing = f.session.close();
          await f.written('interrupt.json');
          await f.reply(2, { result: terminals(['pending', 'late command']) });
          await writeMarker(f.cwd, 'allow-interrupt');
          await within(closing, 2000, 'closing without discovery');
          await third;
        }

        assert.deepEqual(
          f.commands().map(({ description, status }) => [description, status]),
          [
            ['listed command', 'running'],
            ['listed command', 'stopped'],
          ],
        );

        assert.equal(
          f.events.some(
            (event) =>
              event.type === 'notice' && event.text.includes('could not list'),
          ),
          false,
        );
      } finally {
        await close(f.session, f.cwd);
      }
    });
});

for (const resume of [undefined, 'native-thread']) {
  test(`${resume ? 'resumed' : 'new'} threads receive current roots, load every model page and configure only the memory warning hook`, async () => {
    const warningStateRoot = await scratch('codex-warnings-');

    const { session, cwd } = await fixture(undefined, {
      resume,
      warningStateRoot,
    });

    try {
      assert.deepEqual(
        (await session.models()).map((model) => [model.id, model.efforts]),
        [
          ['model-a', ['low']],
          ['model-b', ['high']],
        ],
      );

      const request = JSON.parse(
        await readFile(join(cwd, 'connect.json'), 'utf8'),
      );

      assert.equal(request.method, resume ? 'thread/resume' : 'thread/start');
      assert.equal(request.params.threadId, resume);

      assert.deepEqual(request.params.runtimeWorkspaceRoots, [
        cwd,
        '/shared/global',
        '/shared/project',
      ]);

      const { config } = request.params;
      assert.deepEqual(Object.keys(config), ['hooks']);
      const command = config.hooks.PreToolUse[0].hooks[0].command;
      assert.match(command, /warning-hook\.(ts|js)/);
      assert.ok(command.includes(`${warningStateRoot}/witch-warnings-`));

      const handler = {
        additionalContextLimit: 0,
        command,
        timeout: 10,
        type: 'command',
      };

      const trustedHash = createHash('sha256')
        .update(
          JSON.stringify({
            event_name: 'pre_tool_use',
            hooks: [
              {
                additionalContextLimit: 0,
                async: false,
                command,
                timeout: 10,
                type: 'command',
              },
            ],
          }),
        )
        .digest('hex');

      assert.deepEqual(config.hooks, {
        PreToolUse: [{ hooks: [handler] }],
        state: {
          '/<session-flags>/config.toml:pre_tool_use:0:0': {
            trusted_hash: `sha256:${trustedHash}`,
          },
        },
      });

      for (const key of [
        'baseInstructions',
        'developerInstructions',
        'sandbox',
        'permissions',
        'approvalPolicy',
        'approvalsReviewer',
      ])
        assert.equal(request.params[key], undefined);
    } finally {
      await close(session, cwd);
    }
  });
}
