import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFile, readdir, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { test, vi } from 'vitest';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { controlPrefix, parseCommand } from '../../src/cli/cli-control.js';
import { ControlHost, callControl } from '../../src/persistence/control.js';
import { CoordinationStore } from '../../src/persistence/coordination.js';
import type { ControlOutcome } from '../../src/persistence/control.js';
import {
  cliDeadlineHook,
  shortControlWindow,
} from '../fixtures/cli-deadline.js';
import { coordinationFixture } from '../fixtures/coordination.js';
import { selectionTurn } from '../fixtures/task-selection.js';
import { eventually, until, within } from '../fixtures/within.js';
import { orderedCleanup } from '../fixtures/cleanup.js';
import type { RegisterCleanup } from '../fixtures/cleanup.js';

const execute = promisify(execFile);

function invoke(
  register: RegisterCleanup,
  prefix: string,
  cwd: string,
  args: string,
  timeout?: number,
  preload?: string,
) {
  const env = { ...process.env };

  if (preload)
    env.NODE_OPTIONS = `${env.NODE_OPTIONS ?? ''} --import=${preload}`.trim();

  const operation = execute('/bin/zsh', ['-c', `${prefix} ${args} --json`], {
    cwd,
    env,
    timeout,
  });

  const child = operation.child;

  const ended = new Promise<void>((resolve) =>
    child.once('exit', () => resolve()),
  );

  register(async () => {
    if (child.exitCode === null && child.signalCode === null)
      child.kill('SIGKILL');

    await ended;
  });

  const result = operation
    .then(
      (result) => ({ ...result, code: 0 }),
      (error: unknown) => {
        if (
          !error ||
          typeof error !== 'object' ||
          !('stdout' in error) ||
          !('stderr' in error) ||
          !('code' in error)
        )
          throw error;

        return {
          stdout: String(error.stdout),
          stderr: String(error.stderr),
          code: error.code,
        };
      },
    )
    .then((result) => {
      try {
        return {
          ...result,
          outcome: JSON.parse(result.stdout) as ControlOutcome,
        };
      } catch {
        throw new Error(
          `unparsable control output (exit ${result.code}): ${JSON.stringify(result)}`,
        );
      }
    });

  // a test that fails before awaiting the result would otherwise report its parse failure against a later test
  result.catch(() => {});

  return { result, child };
}

test('a later selection uses the retained prefix and rejects the previous turn id', async (t) => {
  const cleanup = orderedCleanup(t.onTestFinished);
  const f = await coordinationFixture(cleanup);
  const client = await f.start();
  await client.coordinator.send('Seed native history');
  const first = client.a.inputs.at(-1)!.context!;
  const prefix = /^Control command: (.+)$/m.exec(first)?.[1];
  const previousTurn = /^Selection turn: (.+)$/m.exec(first)?.[1];
  assert.ok(prefix);
  assert.ok(previousTurn);
  const next = await selectionTurn(cleanup, client);
  assert.equal(next.prefix, prefix);
  assert.notEqual(next.turn, previousTurn);
  assert.doesNotMatch(client.a.inputs.at(-1)!.context!, /Control command:/);

  const stale = await invoke(
    cleanup,
    prefix,
    f.root,
    `--select-next ${previousTurn}`,
  ).result;

  assert.notEqual(stale.code, 0);

  if (stale.outcome.kind !== 'error') assert.fail(JSON.stringify(stale));

  assert.match(stale.outcome.message, /selection turn is no longer current/);

  const current = await invoke(
    cleanup,
    prefix,
    f.root,
    `--select-next ${next.turn}`,
  ).result;

  assert.equal(current.code, 0);

  if (current.outcome.kind !== 'selection')
    assert.fail(JSON.stringify(current));

  assert.equal(current.outcome.selection.position, 1);
  await next.finish();
});

// a waiting helper outlives several source launches under load
const waitingHelper = 120_000;

test(
  'waiting helpers leave the host responsive beyond a request deadline and start work in FIFO order',
  async (t) => {
    const cleanup = orderedCleanup(t.onTestFinished);
    const polls = vi.spyOn(CoordinationStore.prototype, 'selection');
    const f = await coordinationFixture(cleanup);
    await f.checkout('D');

    const a = await f.start(),
      b = await f.start('B'),
      c = await f.start('D');

    const first = await selectionTurn(cleanup, a),
      second = await selectionTurn(cleanup, b),
      third = await selectionTurn(cleanup, c);

    const markers = join(f.root, 'selected');

    const choose = async (turn: typeof first, name: string) => {
      const result = await invoke(
        cleanup,
        turn.prefix,
        f.root,
        `--select-next ${turn.turn}`,
        waitingHelper,
        cliDeadlineHook('selection-request'),
      ).result;

      assert.equal(result.code, 0);

      if (result.outcome.kind !== 'selection')
        assert.fail(JSON.stringify(result));

      assert.equal(result.outcome.selection.position, 1);
      await appendFile(markers, `${name}\n`);

      return result.outcome;
    };

    const chosen = await choose(first, 'A');

    let secondDone = false,
      thirdDone = false;

    const waiting = choose(second, 'B').then((result) => {
      secondDone = true;

      return result;
    });

    await until(
      'second ticket',
      async () => (await f.registry.state()).selections.length === 2,
    );

    const secondQueued = Date.now();

    const last = choose(third, 'C').then((result) => {
      thirdDone = true;

      return result;
    });

    await until(
      'third ticket',
      async () => (await f.registry.state()).selections.length === 3,
    );

    const thirdQueued = Date.now();
    const [, queuedSecond, queuedThird] = (await f.registry.state()).selections;

    /** a poll made a window after the ticket was queued is a fresh request, since the helper's first one lapsed by then. */
    const polledLater = (id: string, queued: number) =>
      polls.mock.calls.some(
        ([, selection, deadline]) =>
          selection === id && deadline >= queued + 2 * shortControlWindow,
      );

    await eventually(
      t.signal,
      'status polls past the first request window',
      () =>
        polledLater(queuedSecond!.id, secondQueued) &&
        polledLater(queuedThird!.id, thirdQueued),
    );

    assert.equal(secondDone, false);
    assert.equal(thirdDone, false);

    const peers = await within(
      invoke(cleanup, second.prefix, f.root, '--peers').result,
      5000,
      'peers while helper waits',
    );

    assert.equal(peers.outcome.kind, 'peers');

    await invoke(
      cleanup,
      first.prefix,
      f.root,
      `--recommend https://github.com/acme/queue/issues/17 --selection ${chosen.selection.ticket.id} --summary 'Issue 17'`,
    ).result;

    await first.finish();
    const ready = await within(waiting, 5000, 'automatic second grant');

    assert.deepEqual(
      ready.snapshot.peers.find((peer) => peer.claim)?.claim?.references,
      ['github:acme/queue#17'],
    );

    assert.equal(a.coordinator.snapshot.phase, 'idle');
    await second.recommend(ready.selection.ticket.id, 18);
    await second.finish();
    const final = await within(last, 5000, 'automatic third grant');
    await third.recommend(final.selection.ticket.id, 19);
    await third.finish();
    assert.equal(await readFile(markers, 'utf8'), 'A\nB\nC\n');

    assert.deepEqual(
      (await f.registry.claims()).map((claim) => claim.references),
      [
        ['github:acme/queue#17'],
        ['github:acme/queue#18'],
        ['github:acme/queue#19'],
      ],
    );

    assert.deepEqual((await f.registry.state()).selections, []);
  },
  waitingHelper + 30_000,
);

test('a waiting helper can cancel without ending its native turn and rejoin at the tail', async (t) => {
  const cleanup = orderedCleanup(t.onTestFinished);
  const f = await coordinationFixture(cleanup);

  const a = await f.start(),
    b = await f.start('B');

  const first = await selectionTurn(cleanup, a),
    second = await selectionTurn(cleanup, b);

  const head = await first.select();

  const waiting = invoke(
    cleanup,
    second.prefix,
    f.root,
    `--select-next ${second.turn}`,
  );

  await until(
    'waiter enqueued',
    async () => (await f.registry.state()).selections.length === 2,
  );

  const queued = (await f.registry.state()).selections[1]!;

  const cancel = await within(
    invoke(cleanup, second.prefix, f.root, `--cancel-selection ${queued.id}`)
      .result,
    5000,
    'cancel while helper waits',
  );

  assert.equal(cancel.outcome.kind, 'selection-cancelled');
  const cancelled = await waiting.result;
  assert.equal(cancelled.code, 1);
  assert.equal(cancelled.outcome.kind, 'error');
  assert.match(cancelled.stderr, new RegExp(`${queued.id}: queued #2`));
  assert.equal(b.coordinator.snapshot.phase, 'running');
  const rejoined = await second.select();
  assert.equal(rejoined.position, 2);
  assert.notEqual(rejoined.ticket.id, queued.id);

  assert.deepEqual(
    (await f.registry.state()).selections.map((ticket) => ticket.id),
    [head.ticket.id, rejoined.ticket.id],
  );
});

test('SIGTERM cancels the waiting helper ticket with one final result', async (t) => {
  const cleanup = orderedCleanup(t.onTestFinished);
  const f = await coordinationFixture(cleanup);

  const a = await f.start(),
    b = await f.start('B');

  const first = await selectionTurn(cleanup, a),
    second = await selectionTurn(cleanup, b);

  const head = await first.select();

  const waiting = invoke(
    cleanup,
    second.prefix,
    f.root,
    `--select-next ${second.turn}`,
  );

  await until(
    'waiter published',
    async () => (await f.registry.state()).selections.length === 2,
  );

  waiting.child.kill('SIGTERM');
  const result = await within(waiting.result, 5000, 'helper termination');
  assert.equal(result.code, 130);
  assert.equal(result.outcome.kind, 'selection-cancelled');
  assert.equal(result.stdout.trim().split('\n').length, 1);
  assert.deepEqual((await f.registry.state()).selections, [head.ticket]);
  assert.equal(b.coordinator.snapshot.phase, 'running');
});

for (const [failure, signal] of [
  ['error', 'SIGINT'],
  ['malformed', 'SIGTERM'],
] as const)
  test(`${signal} cancels a known ticket after the ${failure} status reply`, async (t) => {
    const cleanup = orderedCleanup(t.onTestFinished);
    const f = await coordinationFixture(cleanup);

    const a = await f.start(),
      b = await f.start('B');

    const first = await selectionTurn(cleanup, a),
      second = await selectionTurn(cleanup, b);

    const head = await first.select();
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    cleanup(() => release.resolve());
    const binding = { ...second.binding, directory: join(f.root, 'proxy') };
    const actions: string[] = [];
    const failures: unknown[] = [];

    const host = await ControlHost.open(
      binding.directory,
      async (request) => {
        actions.push(request.action.kind);

        if (request.action.kind === 'selection-status') {
          entered.resolve();
          await release.promise;

          return failure === 'error'
            ? { kind: 'error', message: 'Temporary status failure' }
            : ({ kind: 'malformed-status' } as unknown as ControlOutcome);
        }

        return callControl(second.binding, request.action);
      },
      (error) => failures.push(error),
    );

    cleanup(() => host.close());

    const prefix = controlPrefix(
      binding,
      fileURLToPath(new URL('../../src/cli.ts', import.meta.url)),
    );

    const waiting = invoke(
      cleanup,
      prefix,
      f.root,
      `--select-next ${second.turn}`,
    );

    const early = await Promise.race([entered.promise, waiting.result]);

    assert.equal(
      early,
      undefined,
      `helper ended before its status request: ${JSON.stringify(early)}`,
    );

    const queued = (await f.registry.state()).selections[1]!;
    const inbox = join(binding.directory, 'inbox');
    let request = '';

    for (const name of await readdir(inbox))
      if (
        (await readFile(join(inbox, name), 'utf8').catch(() => '')).includes(
          '"selection-status"',
        )
      )
        request = join(inbox, name);

    assert.ok(request, 'the status request');
    let touched = (await stat(request)).mtimeMs;
    let touches = 0;
    waiting.child.kill(signal);

    // the helper renotifies a waiting request every 100 ms, so two touches after the signal mean its loop has handled it
    await eventually(
      t.signal,
      'the helper to wait on, and turn after, the signal',
      async () => {
        const latest = (await stat(request)).mtimeMs;

        if (latest !== touched) {
          touched = latest;
          touches++;
        }

        return touches >= 2;
      },
    );

    release.resolve();
    const result = await waiting.result;
    assert.equal(result.code, 130);
    assert.equal(result.outcome.kind, 'selection-cancelled');

    if (result.outcome.kind !== 'selection-cancelled')
      assert.fail(JSON.stringify(result));

    assert.equal(result.outcome.selection, queued.id);
    assert.equal(result.stdout.trim().split('\n').length, 1);
    assert.deepEqual((await f.registry.state()).selections, [head.ticket]);
    assert.equal(b.coordinator.snapshot.phase, 'running');

    assert.deepEqual(actions, [
      'select-next',
      'selection-status',
      'cancel-selection',
    ]);

    assert.deepEqual(failures, []);
  });

const pull = 'https://github.com/acme/queue/pull/5';

const issue = (number: number) =>
  `https://github.com/acme/queue/issues/${number}`;

type Started = Awaited<
  ReturnType<Awaited<ReturnType<typeof coordinationFixture>>['start']>
>;

/** the agent's session reports a running familiar, which blocks releasing its claim. */
function runningFamiliar(client: Started) {
  client.a.sessions.at(-1)!.options.onEvent({
    type: 'subagent',
    subagent: {
      id: 'worker',
      name: 'Worker',
      kind: 'review',
      status: 'running',
    },
  });
}

test('a conversation with an active claim and a running familiar waits, recommends and promotes beside it', async (t) => {
  const cleanup = orderedCleanup(t.onTestFinished);
  const f = await coordinationFixture(cleanup);
  await f.checkout('D');

  const a = await f.start(),
    b = await f.start('B'),
    c = await f.start('D');

  const held = await a.claim(pull, 'Open PR');

  if (held.kind !== 'claimed') assert.fail(JSON.stringify(held));

  const active = held.claim;
  const mine = await selectionTurn(cleanup, a);
  const theirs = await selectionTurn(cleanup, b);
  runningFamiliar(a);
  const head = await theirs.select();

  const waiting = invoke(
    cleanup,
    mine.prefix,
    f.root,
    `--select-next ${mine.turn}`,
  );

  await until(
    'A queued behind B',
    async () => (await f.registry.state()).selections.length === 2,
  );

  await theirs.recommend(head.ticket.id, 18);
  await theirs.finish();
  const granted = await within(waiting.result, 5000, 'A reaches position 1');
  assert.equal(granted.code, 0);

  if (granted.outcome.kind !== 'selection') assert.fail(granted.stdout);

  assert.equal(granted.outcome.selection.position, 1);

  const suggested = await invoke(
    cleanup,
    mine.prefix,
    f.root,
    `--recommend ${issue(17)} --selection ${granted.outcome.selection.ticket.id} --summary 'Issue 17'`,
  ).result;

  assert.equal(suggested.outcome.kind, 'claimed');
  await mine.finish();
  const again = await selectionTurn(cleanup, b);
  assert.equal((await again.select()).position, 1);

  const own = async () =>
    (await f.registry.claims()).filter(
      ({ owner }) => owner.conversation === active.owner.conversation,
    );

  const beside = await own();
  assert.deepEqual(beside[0], active);
  assert.deepEqual(beside[1]?.references, ['github:acme/queue#17']);
  assert.ok(beside[1]?.suggestion);

  const conflicts = async () => {
    for (const reference of [pull, issue(17)])
      assert.equal((await c.claim(reference, 'taken')).kind, 'conflict');
  };

  await conflicts();

  const promoted = await invoke(
    cleanup,
    mine.prefix,
    f.root,
    `--claim ${issue(17)} --summary 'Pull request and issue 17'`,
  ).result;

  if (promoted.outcome.kind !== 'claimed') assert.fail(promoted.stdout);

  assert.equal(promoted.outcome.claim.id, active.id);
  const [claim, ...rest] = await own();
  assert.deepEqual(rest, []);
  assert.equal(claim!.id, active.id);
  assert.deepEqual(claim!.owner, active.owner);
  assert.equal(claim!.createdAt, active.createdAt);

  assert.deepEqual(claim!.references, [
    ...active.references,
    'github:acme/queue#17',
  ]);

  assert.equal(claim!.summary, 'Pull request and issue 17');
  assert.equal(claim!.suggestion, undefined);
  await conflicts();
});

test('replacing and cancelling a suggestion beside an active claim leave the claim alone while a familiar runs', async (t) => {
  const cleanup = orderedCleanup(t.onTestFinished);
  const f = await coordinationFixture(cleanup);
  const a = await f.start();
  const held = await a.claim(pull, 'Open PR');

  if (held.kind !== 'claimed') assert.fail(JSON.stringify(held));

  const active = held.claim;
  const turn = await selectionTurn(cleanup, a);
  runningFamiliar(a);

  const run = async (args: string) => {
    const { outcome, stdout } = await invoke(cleanup, turn.prefix, f.root, args)
      .result;

    return { outcome, stdout };
  };

  const select = async () => {
    const { outcome, stdout } = await run(`--select-next ${turn.turn}`);

    if (outcome.kind !== 'selection') assert.fail(stdout);

    return outcome.selection.ticket.id;
  };

  const recommend = async (number: number) => {
    const { outcome, stdout } = await run(
      `--recommend ${issue(number)} --selection ${await select()} --summary 'Issue ${number}'`,
    );

    if (outcome.kind !== 'claimed') assert.fail(stdout);

    return outcome.claim;
  };

  const held17 = await recommend(17);
  const second = await recommend(18);
  assert.notEqual(second.id, held17.id);
  assert.deepEqual(await f.registry.claims(), [active, second]);

  const replaced = await run(
    `--claim task:side --with-claim ${pull} --summary 'Pull request and side work'`,
  );

  if (replaced.outcome.kind !== 'claimed') assert.fail(replaced.stdout);

  assert.equal(replaced.outcome.claim.id, active.id);
  const [side, ...rest] = await f.registry.claims();
  assert.deepEqual(rest, []);
  assert.equal(side!.id, active.id);
  assert.equal(side!.references.length, 2);
  assert.deepEqual((await f.registry.state()).selections, []);
  const third = await recommend(19);
  const released = await run(`--release ${third.id}`);
  assert.equal(released.outcome.kind, 'released');
  assert.deepEqual(await f.registry.claims(), [side]);
});

test('selection beside an active claim refuses while a live peer cannot hold a suggestion beside it', async (t) => {
  const cleanup = orderedCleanup(t.onTestFinished);
  const f = await coordinationFixture(cleanup);
  const publish = CoordinationStore.prototype.publish;

  vi.spyOn(CoordinationStore.prototype, 'publish').mockImplementation(function (
    this: CoordinationStore,
    presence,
  ) {
    const published = { ...presence };

    if (presence.cwd === join(f.root, 'B')) delete published.claimSelection;

    return publish.call(this, published);
  });

  const a = await f.start();
  const b = await f.start('B');
  const held = await a.claim(pull, 'Open PR');

  if (held.kind !== 'claimed') assert.fail(JSON.stringify(held));

  const turn = await selectionTurn(cleanup, a);

  const select = () =>
    callControl(turn.binding, { kind: 'select-next', turn: turn.turn });

  const refused = await select();

  if (refused.kind !== 'error') assert.fail(JSON.stringify(refused));

  assert.match(refused.message, /Restart or close these Witch sessions/);

  assert.match(
    refused.message,
    new RegExp(b.coordinator.snapshot.conversation!.id),
  );

  assert.deepEqual((await f.registry.state()).selections, []);

  const released = await callControl(turn.binding, {
    kind: 'release',
    claim: held.claim.id,
  });

  assert.equal(released.kind, 'released');
  assert.equal((await select()).kind, 'selection');
});

test('selection commands validate bindings and action-specific arguments before startup', () => {
  const turn = randomUUID(),
    ticket = randomUUID();

  const binding = [
    '--control-dir',
    '/private/control',
    '--control-conversation',
    'conversation',
    '--control-activation',
    randomUUID(),
  ];

  const action = (args: string[]) =>
    parseCommand([...binding, ...args]).control!.action;

  assert.deepEqual(action(['--select-next', turn]), {
    kind: 'select-next',
    turn,
  });

  assert.deepEqual(action(['--cancel-selection', ticket]), {
    kind: 'cancel-selection',
    selection: ticket,
  });

  assert.deepEqual(
    action([
      '--recommend',
      'task:chosen',
      '--selection',
      ticket,
      '--summary',
      'Chosen task',
      '--alias',
      'task:alias',
    ]),
    {
      kind: 'recommend',
      selection: ticket,
      input: {
        reference: 'task:chosen',
        summary: 'Chosen task',
        aliases: ['task:alias'],
      },
    },
  );

  for (const invalid of [
    ['--select-next', ''],
    ['--select-next', turn, '--peers'],
    ['--select-next', turn, '--claim', 'task:x'],
    ['--recommend', 'task:x', '--summary', 'X'],
    ['--recommend', 'task:x', '--selection', ticket],
    ['--claim', 'task:x', '--summary', 'X', '--selection', ticket],
    ['--cancel-selection', ticket, '--summary', 'X'],
    ['--select-next', turn, '--state-dir', '/other'],
  ])
    assert.throws(() => action(invalid));

  assert.throws(
    () => parseCommand(['--select-next', turn]),
    /complete control prefix/,
  );
});

test('peer request commands pair --message with --ask or --answer', () => {
  const claim = randomUUID(),
    request = randomUUID();

  const binding = [
    '--control-dir',
    '/private/control',
    '--control-conversation',
    'conversation',
    '--control-activation',
    randomUUID(),
  ];

  const action = (args: string[]) =>
    parseCommand([...binding, ...args]).control!.action;

  assert.deepEqual(action(['--ask', claim, '--message', ' What port? ']), {
    kind: 'ask',
    claim,
    message: 'What port?',
  });

  assert.deepEqual(action(['--answer', request, '--message', '4000']), {
    kind: 'answer',
    request,
    message: '4000',
  });

  assert.deepEqual(action(['--peer-request', request]), {
    kind: 'peer-request',
    request,
  });

  assert.throws(() => action(['--ask', claim]), {
    message: '--ask and --answer require --message.',
  });

  assert.throws(() => action(['--answer', request]), {
    message: '--ask and --answer require --message.',
  });

  for (const extra of [['--peers'], ['--peer-request', request]])
    assert.throws(() => action([...extra, '--message', 'x']), {
      message: '--message requires --ask, --answer or --launch-familiar.',
    });

  for (const message of ['', '   '])
    assert.throws(() => action(['--ask', claim, '--message', message]), {
      name: 'ZodError',
    });

  for (const pair of [
    ['--ask', claim, '--answer', request, '--message', 'x'],
    ['--ask', claim, '--message', 'x', '--peers'],
    ['--peer-request', request, '--release', claim],
  ])
    assert.throws(() => action(pair), /Choose exactly one control action/);
});

test('pause commands take --to only with --pause', () => {
  const pause = randomUUID();

  const binding = [
    '--control-dir',
    '/private/control',
    '--control-conversation',
    'conversation',
    '--control-activation',
    randomUUID(),
  ];

  const action = (args: string[]) =>
    parseCommand([...binding, ...args]).control!.action;

  assert.deepEqual(action(['--pause']), { kind: 'pause', to: undefined });

  assert.deepEqual(action(['--pause', '--to', 'b', '--to', 'c']), {
    kind: 'pause',
    to: ['b', 'c'],
  });

  assert.deepEqual(action(['--resume', pause]), { kind: 'resume', pause });

  assert.deepEqual(action(['--pause-status', pause]), {
    kind: 'pause-status',
    pause,
  });

  for (const args of [
    ['--to', 'b'],
    ['--resume', pause, '--to', 'b'],
  ])
    assert.throws(() => action(args), /--to requires --pause|exactly one/);

  for (const pair of [
    ['--pause', '--peers'],
    ['--resume', pause, '--pause-status', pause],
  ])
    assert.throws(() => action(pair), /Choose exactly one control action/);

  assert.throws(() => action(['--resume', 'not-a-uuid']), { name: 'ZodError' });
});
