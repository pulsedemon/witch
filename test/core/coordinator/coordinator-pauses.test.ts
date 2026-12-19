import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { basename, dirname, join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { beforeEach, onTestFinished, test, vi } from 'vitest';
import type { TestContext } from 'vitest';
import type {
  CoordinationAction,
  SessionPresence,
} from '../../../src/core/coordination/coordination-state.js';
import { pauseStatuses } from '../../../src/core/coordination/pauses.js';
import type { Pause } from '../../../src/core/coordination/pauses.js';
import { SessionCoordination } from '../../../src/core/coordination/coordination.js';
import { watchMerges } from '../../../src/core/repository/merge-watch.js';
import { CoordinationStore } from '../../../src/persistence/coordination.js';
import { callControl, ControlHost } from '../../../src/persistence/control.js';
import * as json from '../../../src/persistence/json.js';
import { TurnGate } from '../../fixtures/agent.js';
import { orderedCleanup } from '../../fixtures/cleanup.js';
import {
  fixedProjectScopes,
  unitCoordinationFixture,
  legacyLock,
  pauseDiscovery,
} from '../../fixtures/coordination.js';
import { holdSettlement, notices, when } from '../../fixtures/coordinator.js';
import { pullRequest, repositoryRead } from '../../fixtures/repository.js';
import { record } from '../../fixtures/store.js';
import { onChange } from '../../fixtures/within.js';
import type {
  Fixture,
  Client,
} from '../../fixtures/coordinator-peer-requests.js';
import {
  claimed,
  refreshed,
  answerTurns,
} from '../../fixtures/coordinator-peer-requests.js';

const pauseWrites = new Set<() => void>();

function onPauseWrite(notify: () => void) {
  pauseWrites.add(notify);

  return () => pauseWrites.delete(notify);
}

// directory notifications can arrive seconds late on a busy Mac
beforeEach(() => {
  const hosts = new Map<string, ControlHost>();
  const open = ControlHost.open;
  const write = json.writeJson;

  vi.spyOn(ControlHost, 'open').mockImplementation(async (...args) => {
    const host = await open(...args);
    hosts.set(join(host.directory, 'inbox'), host);

    return host;
  });

  vi.spyOn(json, 'writeJson').mockImplementation(async (...args) => {
    await write(...args);

    if (basename(args[0]) === 'pauses.json')
      for (const notify of pauseWrites) notify();

    const host = hosts.get(dirname(args[0]));

    if (!host) return;

    host['poll']('change');
  });
});

const id = (client: Client) => client.coordinator.snapshot.conversation!.id;

const prompts = (client: Client) =>
  client.a.inputs.filter(({ author }) => !author).map(({ prompt }) => prompt);

/** whether the client has started a Witch answer turn since this call; the turn publishes `answering` as it starts. */
function watchAnswering(client: Client) {
  let seen = false;

  const unsubscribe = client.coordinator.subscribe(() => {
    if (client.coordinator.snapshot.answering) seen = true;
  });

  onTestFinished(unsubscribe);

  return () => seen;
}

const interrupts = (client: Client) =>
  client.a.stops.filter(({ operation }) => operation === 'interrupt').length;

const shown = (client: Client, notice: string) =>
  client.coordinator.snapshot.items.some((item) => item.id === notice);

function control(client: Client, action: CoordinationAction) {
  return client.binding().then((binding) => callControl(binding, action));
}

async function pause(client: Client, to?: string[]): Promise<Pause> {
  const result = await control(client, { kind: 'pause', to });

  if (result.kind !== 'pause') assert.fail(JSON.stringify(result));

  return result.pause;
}

async function refused(client: Client, to: string[] | undefined) {
  const result = await control(client, { kind: 'pause', to });

  if (result.kind !== 'error') assert.fail(JSON.stringify(result));

  return result.message;
}

async function statuses(f: Fixture, issued: Pause) {
  return pauseStatuses(await f.registry.pause(issued.from, issued.id));
}

/** bounded by the test's `signal`, since a fake clock would hold a fixed timeout and leave the listener subscribed. */
function waitForStatus(
  signal: AbortSignal,
  f: Fixture,
  issued: Pause,
  conversation: string,
  status: 'paused' | 'resumed',
) {
  return onChange(
    onPauseWrite,
    async () => (await statuses(f, issued))[conversation] === status,
    signal,
  );
}

async function confirmed(
  signal: AbortSignal,
  f: Fixture,
  client: Client,
  issued: Pause,
) {
  await refreshed(client);
  await waitForStatus(signal, f, issued, id(client), 'paused');
}

/** a peer request reaches the client, which starts no answer turn for it. */
async function holdsAutomatic(from: Client, client: Client, name: string) {
  const claim =
    (await client.query()).ownClaim ?? (await claimed(client, name));

  const before = answerTurns(client).length;
  const answering = watchAnswering(client);

  const asked = await control(from, {
    kind: 'ask',
    claim: claim.id,
    message: `Still there, ${name}?`,
  });

  assert.equal(asked.kind, 'peer-request', JSON.stringify(asked));
  await refreshed(client);
  await refreshed(client);
  assert.equal(answering(), false);
  assert.equal(answerTurns(client).length, before);
}

async function arrange(t: TestContext) {
  const cleanup = orderedCleanup(t.onTestFinished);
  const ticks = pauseDiscovery(vi.spyOn);

  const f = await unitCoordinationFixture(cleanup, undefined, {
    nativeProcesses: false,
  });

  fixedProjectScopes(f, 'A', 'B', 'C', 'D', 'I');

  return { cleanup, ticks, f };
}

test('a pause stops and holds the sessions live when issued, and no session opened later', async (t) => {
  const { f } = await arrange(t);
  await f.checkout('I');
  await f.checkout('D');
  const i = await f.start('I');
  const a = await f.start('A');
  const b = await f.start('B');
  const c = await f.start('C');
  const sends: Promise<void>[] = [];

  for (const [name, client] of [
    ['a', a],
    ['b', b],
  ] as const) {
    client.a.gate = new TurnGate();
    client.a.refuseSteer = true;
    sends.push(client.coordinator.send(`${name} working`));
    await client.a.gate.entered;
    sends.push(client.coordinator.send(`${name} queued`));

    await when(
      client.coordinator,
      () => client.coordinator.snapshot.queue.length === 1,
    );
  }

  const issued = await pause(i);

  assert.deepEqual(
    issued.recipients.map(({ conversation }) => conversation).sort(),
    [id(a), id(b)].sort(),
  );

  assert.deepEqual(await statuses(f, issued), {
    [id(a)]: 'pending',
    [id(b)]: 'pending',
  });

  await confirmed(t.signal, f, a, issued);
  await confirmed(t.signal, f, b, issued);

  for (const [name, client] of [
    ['a', a],
    ['b', b],
  ] as const) {
    assert.equal(interrupts(client), 1);
    assert.ok(shown(client, `pause/${issued.id}`));
    client.a.gate!.open();
    await refreshed(client);
    assert.deepEqual(prompts(client), [`${name} working`]);
    assert.deepEqual(client.coordinator.snapshot.queue, [`${name} queued`]);
  }

  await holdsAutomatic(i, b, 'b-held');
  assert.equal(interrupts(c), 0);
  const d = await f.start('D');
  await d.coordinator.send('d works');
  assert.deepEqual(prompts(d), ['d works']);
  assert.equal(interrupts(d), 0);

  assert.deepEqual(
    (await f.registry.pause(id(i), issued.id)).recipients
      .map(({ conversation }) => conversation)
      .sort(),
    [id(a), id(b)].sort(),
  );

  await a.coordinator.send('a resumes');
  await when(a.coordinator, () => prompts(a).length === 3);
  assert.deepEqual(prompts(a), ['a working', 'a queued', 'a resumes']);
  await waitForStatus(t.signal, f, issued, id(a), 'resumed');
  await refreshed(b);
  assert.deepEqual(prompts(b), ['b working']);
  assert.equal((await statuses(f, issued))[id(b)], 'paused');
  const lifted = await control(i, { kind: 'resume', pause: issued.id });
  assert.equal(lifted.kind, 'pause', JSON.stringify(lifted));
  await refreshed(b);
  await when(b.coordinator, () => prompts(b).length === 2);
  assert.equal(prompts(b)[1], 'b queued');
  await when(b.coordinator, () => answerTurns(b).length === 1);
  assert.ok(shown(b, `pause-lifted/${issued.id}`));
  const stored = await f.registry.pause(id(i), issued.id);

  assert.deepEqual(
    Object.fromEntries(
      stored.recipients.map(({ conversation, resumedBy }) => [
        conversation,
        resumedBy,
      ]),
    ),
    { [id(a)]: 'user', [id(b)]: 'issuer' },
  );

  await Promise.all(sends);
});

test('a pause holds across switching conversations and a restart, until a prompt resumes it', async (t) => {
  const { f } = await arrange(t);
  await f.checkout('I');
  const i = await f.start('I');
  const a = await f.start('A');
  const b = await f.start('B');
  const issued = await pause(i);
  await confirmed(t.signal, f, a, issued);
  await confirmed(t.signal, f, b, issued);
  const conversation = id(a);
  const other = id(b);
  await a.coordinator.newConversation();
  const elsewhere = await claimed(a, 'elsewhere');
  await control(i, { kind: 'ask', claim: elsewhere.id, message: 'Free?' });
  await refreshed(a);

  await when(
    a.coordinator,
    () =>
      answerTurns(a).length === 1 &&
      a.coordinator.snapshot.phase === 'idle' &&
      !a.coordinator.snapshot.answering,
  );

  await a.coordinator.selectConversation(conversation);
  await refreshed(a);
  await holdsAutomatic(i, a, 'a-switched');
  await b.coordinator.close();
  await a.coordinator.selectConversation(other);
  await refreshed(a);
  await holdsAutomatic(i, a, 'b-in-a');
  await a.coordinator.send('b resumes');
  await waitForStatus(t.signal, f, issued, other, 'resumed');

  await when(
    a.coordinator,
    () =>
      a.coordinator.snapshot.phase === 'idle' &&
      !a.coordinator.snapshot.answering,
  );

  await a.coordinator.selectConversation(conversation);
  await refreshed(a);
  await holdsAutomatic(i, a, 'a-again');
  await a.coordinator.close({ restart: true });
  const restarted = await f.start('A', { conversation });
  await refreshed(restarted);
  await holdsAutomatic(i, restarted, 'a-restarted');
  const stored = await f.registry.pause(id(i), issued.id);

  assert.deepEqual(stored.recipients, [
    ...issued.recipients.map((recipient) => ({
      ...recipient,
      ...stored.recipients.find(
        ({ conversation }) => conversation === recipient.conversation,
      ),
    })),
  ]);

  assert.deepEqual(pauseStatuses(stored), {
    [conversation]: 'paused',
    [other]: 'resumed',
  });

  await restarted.coordinator.send('a resumes');

  await when(restarted.coordinator, () =>
    prompts(restarted).includes('a resumes'),
  );

  await waitForStatus(t.signal, f, issued, conversation, 'resumed');
});

test('a resume whose write failed is stored when the session restarts', async (t) => {
  const { f } = await arrange(t);
  await f.checkout('I');
  const i = await f.start('I');
  const a = await f.start('A');
  const issued = await pause(i);
  await confirmed(t.signal, f, a, issued);
  const conversation = id(a);

  vi.spyOn(CoordinationStore.prototype, 'resumeByUser').mockRejectedValueOnce(
    new Error('disk full'),
  );

  await a.coordinator.send('a resumes');

  await onChange(
    a.coordination.subscribe,
    () => (a.coordination.snapshot.error ?? '').includes('disk full'),
    t.signal,
  );

  // no tick runs before the restart, so closing stores it
  await a.coordinator.close({ restart: true });
  assert.equal((await statuses(f, issued))[conversation], 'resumed');
  const restarted = await f.start('A', { conversation });
  await refreshed(restarted);
  const claim = await claimed(restarted, 'after-restart');
  await control(i, { kind: 'ask', claim: claim.id, message: 'Back?' });
  await refreshed(restarted);
  await when(restarted.coordinator, () => answerTurns(restarted).length === 1);
});

test('a failed resume write retries on the tick while the prompt is delivered once', async (t) => {
  const { f, ticks } = await arrange(t);
  await f.checkout('I');
  const i = await f.start('I');
  const a = await f.start('A');
  const issued = await pause(i);
  await confirmed(t.signal, f, a, issued);
  const resume = CoordinationStore.prototype.resumeByUser;

  vi.spyOn(CoordinationStore.prototype, 'resumeByUser')
    .mockRejectedValueOnce(new Error('disk full'))
    .mockImplementation(function (this: CoordinationStore, ...args) {
      return resume.apply(this, args);
    });

  await a.coordinator.send('a resumes');
  assert.deepEqual(prompts(a), ['a resumes']);

  await onChange(
    a.coordination.subscribe,
    () => (a.coordination.snapshot.error ?? '').includes('disk full'),
    t.signal,
  );

  assert.equal((await statuses(f, issued))[id(a)], 'paused');
  await refreshed(a);
  await a.coordinator.send('still running');
  assert.deepEqual(prompts(a), ['a resumes', 'still running']);

  for (const tick of ticks) tick();

  await waitForStatus(t.signal, f, issued, id(a), 'resumed');

  await onChange(
    a.coordination.subscribe,
    () => !a.coordination.snapshot.error,
    t.signal,
  );
});

test('a recipient confirms only after its stopped turn settles, and retries a failed stop', async (t) => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const { f, cleanup } = await arrange(t);
  await f.checkout('I');
  const i = await f.start('I');
  const a = await f.start('A');
  const settlement = holdSettlement(a.a.sessions[0]!.session);
  cleanup(() => settlement.restore());
  const gate = new TurnGate();
  a.a.gate = gate;
  a.a.failInterrupt = true;
  const working = a.coordinator.send('working');
  await gate.entered;
  const issued = await pause(i);
  await refreshed(a);

  await when(a.coordinator, () =>
    a.coordinator.snapshot.items.some(({ text }) =>
      text.startsWith('Witch could not stop this conversation for its pause'),
    ),
  );

  a.a.failInterrupt = false;
  await vi.advanceTimersByTimeAsync(2000);
  assert.equal(interrupts(a), 2);
  await settlement.entered;
  await refreshed(a);
  assert.equal((await statuses(f, issued))[id(a)], 'pending');
  settlement.release();
  await working;
  await waitForStatus(t.signal, f, issued, id(a), 'paused');
});

test('a recipient that Claude Code runs on its own confirms once that run ends', async (t) => {
  const { f } = await arrange(t);
  await f.checkout('I');
  const i = await f.start('I');
  const a = await f.start('A');
  const emit = a.a.sessions.at(-1)!.options.onEvent;
  emit({ type: 'running', running: true });
  const issued = await pause(i);
  await refreshed(a);
  await refreshed(a);
  // an unheld confirmation is queued by the read and written by this flush
  await a.coordination['writes'].flush();
  assert.equal((await statuses(f, issued))[id(a)], 'pending');
  emit({ type: 'running', running: false });
  await waitForStatus(t.signal, f, issued, id(a), 'paused');
});

test('a quiet source with reserved input confirms a peer pause only after release', async (t) => {
  const { f } = await arrange(t);
  await f.checkout('I');
  const i = await f.start('I');
  const a = await f.start('A');
  const release = a.coordinator.reserveSource();
  const issued = await pause(i);
  await refreshed(a);
  await when(a.coordinator, () => interrupts(a) > 0);
  await refreshed(a);
  assert.equal((await statuses(f, issued))[id(a)], 'pending');
  release();
  await waitForStatus(t.signal, f, issued, id(a), 'paused');
});

test('an answer asked for while Claude Code runs on its own waits for that run to end', async (t) => {
  const { f } = await arrange(t);
  await f.checkout('I');
  const i = await f.start('I');
  const a = await f.start('A');
  const emit = a.a.sessions.at(-1)!.options.onEvent;
  emit({ type: 'running', running: true });
  await holdsAutomatic(i, a, 'a-running');
  const before = answerTurns(a).length;
  emit({ type: 'running', running: false });
  await when(a.coordinator, () => answerTurns(a).length > before);
});

test('a resume cancels a scheduled stop retry, which never interrupts the next turn', async (t) => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const { f } = await arrange(t);
  await f.checkout('I');
  const i = await f.start('I');
  const a = await f.start('A');
  const gate = new TurnGate();
  a.a.gate = gate;
  a.a.failInterrupt = true;
  const working = a.coordinator.send('working');
  await gate.entered;
  await pause(i);
  await refreshed(a);

  await when(a.coordinator, () =>
    a.coordinator.snapshot.items.some(({ text }) =>
      text.startsWith('Witch could not stop this conversation for its pause'),
    ),
  );

  a.a.failInterrupt = false;
  const next = new TurnGate();
  a.a.gate = next;
  // the user's prompt resumes before the retry fires, and runs once the stopped turn ends
  const resuming = a.coordinator.send('carry on');
  gate.open();

  try {
    await next.entered;
    assert.deepEqual(prompts(a), ['working', 'carry on']);
    await vi.advanceTimersByTimeAsync(2500);
    assert.equal(interrupts(a), 1);
  } finally {
    next.open();
    await Promise.all([working, resuming]);
  }
});

test('--to pauses only the named sessions, in any project', async (t) => {
  const { f } = await arrange(t);
  const a = await f.start('A');
  const b = await f.start('B');
  const c = await f.start('C');
  const issued = await pause(a, [id(c), id(c)]);

  assert.deepEqual(
    issued.recipients.map(({ conversation }) => conversation),
    [id(c)],
  );

  await confirmed(t.signal, f, c, issued);
  await refreshed(b);
  assert.equal(interrupts(b), 0);
  assert.equal(interrupts(c), 1);
});

test('a session that goes live before a default pause is recorded is a recipient', async (t) => {
  const { f } = await arrange(t);
  await f.checkout('D');
  const a = await f.start('A');
  const b = await f.start('B');
  let d: Awaited<ReturnType<typeof f.start>> | undefined;
  // D opens in the same project after admission chose the recipients, before the pause is recorded
  const issue = CoordinationStore.prototype.issuePause;

  const spy = vi
    .spyOn(CoordinationStore.prototype, 'issuePause')
    .mockImplementationOnce(async function (this: CoordinationStore, ...args) {
      d = await f.start('D');

      return issue.apply(this, args);
    });

  const issued = await pause(a);
  spy.mockRestore();

  assert.deepEqual(
    new Set(issued.recipients.map(({ conversation }) => conversation)),
    new Set([id(b), id(d!)]),
  );
});

test('a pause that cannot reach every intended recipient records nothing', async (t) => {
  const { f, cleanup } = await arrange(t);
  const a = await f.start('A');

  const nothing = async () =>
    assert.deepEqual(await f.registry.pauses(id(a)), []);

  assert.equal(await refused(a, undefined), 'No other live session to pause.');
  assert.equal(await refused(a, [id(a)]), 'No other live session to pause.');
  const b = await f.start('B');
  const unknown = randomUUID();

  assert.match(
    await refused(a, [id(b), unknown]),
    new RegExp(`These are not live Witch sessions: ${unknown}`),
  );

  await nothing();
  // B closes after admission captured it, inside the locked check
  const issue = CoordinationStore.prototype.issuePause;

  const spy = vi
    .spyOn(CoordinationStore.prototype, 'issuePause')
    .mockImplementationOnce(async function (this: CoordinationStore, ...args) {
      await b.coordinator.close();

      return issue.apply(this, args);
    });

  assert.match(
    await refused(a, undefined),
    /These sessions closed before the pause was recorded/,
  );

  spy.mockRestore();
  await nothing();
  const legacy = record(randomUUID(), join(f.root, 'B'));
  await (await f.store.create(legacy)).close();
  const lock = await legacyLock(f.store, legacy.id);
  cleanup(() => lock.close());

  assert.match(
    await refused(a, undefined),
    /Restart or close these unregistered Witch sessions before pausing/,
  );

  await nothing();
});

test('a session whose Witch cannot be paused refuses the whole pause', async (t) => {
  const cleanup = orderedCleanup(t.onTestFinished);
  pauseDiscovery(vi.spyOn);
  const publish = CoordinationStore.prototype.publish;

  // B's presence comes from a Witch built before pauses
  vi.spyOn(CoordinationStore.prototype, 'publish').mockImplementation(function (
    this: CoordinationStore,
    presence: SessionPresence,
  ) {
    const older = { ...presence };

    if (presence.cwd.endsWith('/B')) delete older.pauses;

    return publish.call(this, older);
  });

  const f = await unitCoordinationFixture(cleanup);
  await f.checkout('I');
  const i = await f.start('I');
  await f.start('A');
  const b = await f.start('B');

  assert.match(
    await refused(i, undefined),
    new RegExp(`cannot be paused until their user restarts them.*${id(b)}`),
  );

  assert.deepEqual(await f.registry.pauses(id(i)), []);
});

test('a failed pause read is retried on the next tick without another write', async (t) => {
  const { f, ticks } = await arrange(t);
  await f.checkout('I');
  const i = await f.start('I');
  const a = await f.start('A');
  const read = CoordinationStore.prototype.pauses;
  let failed = false;

  vi.spyOn(CoordinationStore.prototype, 'pauses').mockImplementation(function (
    this: CoordinationStore,
    conversation: string,
  ) {
    if (conversation === id(a) && !failed) {
      failed = true;

      return Promise.reject(new Error('pauses unreadable'));
    }

    return read.call(this, conversation);
  });

  const issued = await pause(i);

  // only the first tick sees a new write
  for (const tick of ticks) tick();

  await onChange(
    a.coordination.subscribe,
    () => (a.coordination.snapshot.error ?? '').includes('pauses unreadable'),
    t.signal,
  );

  // a tick that finds a refresh still running leaves the next one to decide
  await Promise.all([
    a.coordination['refreshing']?.promise,
    a.coordination['events'].pending,
  ]);

  await a.coordination['writes'].flush();
  assert.equal((await statuses(f, issued))[id(a)], 'pending');

  for (const tick of ticks) tick();

  await waitForStatus(t.signal, f, issued, id(a), 'paused');
});

test('an issuer resume while a stopped, undelivered turn settles still runs the held queue', async (t) => {
  const { f, cleanup } = await arrange(t);
  await f.checkout('I');
  const i = await f.start('I');
  const a = await f.start('A');
  const session = a.a.sessions[0]!.session;
  // the pause lands before the runtime takes the input, so the drain requeues it
  const send = session.send.bind(session);
  let first = true;

  session.send = async (...args) => {
    const result = await send(...args);

    if (!first) return result;

    first = false;

    return { ...result, inputUnsent: true };
  };

  const settlement = holdSettlement(session);
  cleanup(() => settlement.restore());
  a.a.gate = new TurnGate();
  a.a.refuseSteer = true;
  const working = a.coordinator.send('working');
  await a.a.gate.entered;
  const queued = a.coordinator.send('queued');
  await when(a.coordinator, () => a.coordinator.snapshot.queue.length === 1);
  const issued = await pause(i);
  await refreshed(a);
  await settlement.entered;
  a.a.gate.open();
  const lifted = await control(i, { kind: 'resume', pause: issued.id });
  assert.equal(lifted.kind, 'pause', JSON.stringify(lifted));
  await refreshed(a);
  settlement.release();
  await Promise.all([working, queued]);
  await when(a.coordinator, () => prompts(a).length === 2);
  assert.deepEqual(prompts(a), ['working', 'working\nqueued']);
});

test("an issuer resume leaves the user's own Escape hold in place", async (t) => {
  const { f } = await arrange(t);
  await f.checkout('I');
  const i = await f.start('I');
  const a = await f.start('A');
  await a.coordinator.interrupt();
  const issued = await pause(i);
  await confirmed(t.signal, f, a, issued);
  const lifted = await control(i, { kind: 'resume', pause: issued.id });
  assert.equal(lifted.kind, 'pause', JSON.stringify(lifted));
  await refreshed(a);
  await holdsAutomatic(i, a, 'escaped');
  await a.coordinator.send('back');
  await when(a.coordinator, () => answerTurns(a).length === 1);
});

test('a pause arriving during an operation started while held stops it before confirming', async (t) => {
  const { f } = await arrange(t);
  await f.checkout('I');
  const i = await f.start('I');
  const a = await f.start('A');
  await confirmed(t.signal, f, a, await pause(i));
  a.a.gate = new TurnGate();
  let compacted = false;

  const compacting = a.coordinator.compact().finally(() => {
    compacted = true;
  });

  await a.a.gate.entered;
  const second = await pause(i);
  await confirmed(t.signal, f, a, second);
  assert.equal(compacted, true);
  await compacting.catch(() => {});
});

function watchMerge({ coordinator }: Client) {
  vi.useFakeTimers({
    toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
  });

  // restore the discovery spy before the suite restores all mocks
  onTestFinished(() => {
    vi.useRealTimers();
  });

  const merged = pullRequest({ state: 'MERGED' });
  const cleanup = vi.spyOn(coordinator, 'cleanUpMerge').mockResolvedValue(true);
  const retry = vi.spyOn(coordinator, 'cleaning').mockResolvedValue(undefined);
  const due = vi.fn(async () => 'main');

  onTestFinished(
    watchMerges(
      {
        snapshot: repositoryRead({ pullRequest: merged }),
        subscribe: () => () => {},
        unfollow: () => {},
      },
      coordinator,
      '/install',
      due,
    ),
  );

  return { merged, cleanup, retry, due };
}

test('a peer pause holds idle merge cleanup until release and a rebuild until its next tick', async (t) => {
  const { f } = await arrange(t);
  const a = await f.start('A');
  const issuer = await f.start('B');
  const issued = await pause(issuer);
  await refreshed(a);
  const { merged, cleanup, retry, due } = watchMerge(a);
  await setImmediate();
  vi.advanceTimersByTime(30_000);
  await setImmediate();
  assert.equal(a.coordinator.snapshot.phase, 'idle');
  assert.equal(cleanup.mock.calls.length, 0);
  assert.equal(due.mock.calls.length, 0);
  assert.equal(retry.mock.calls.length, 0);

  assert.ok(
    notices(a.coordinator).includes(
      '#7 merged, but its cleanup is waiting: a peer paused this conversation.',
    ),
  );

  const lifted = await control(issuer, { kind: 'resume', pause: issued.id });
  assert.equal(lifted.kind, 'pause', JSON.stringify(lifted));
  await refreshed(a);
  await setImmediate();
  assert.deepEqual(cleanup.mock.calls, [[merged, '/install', {}]]);
  assert.equal(retry.mock.calls.length, 0);
  vi.advanceTimersByTime(30_000);
  await setImmediate();
  assert.equal(retry.mock.calls.length, 1);
});

test('the first successful pause read wakes merge cleanup without a repository update', async (t) => {
  const { f } = await arrange(t);

  const read = vi
    .spyOn(CoordinationStore.prototype, 'pauses')
    .mockRejectedValue(new Error('pauses unreadable'));

  const a = await f.start('A');
  const { cleanup, due } = watchMerge(a);
  await setImmediate();
  vi.advanceTimersByTime(30_000);
  await setImmediate();
  assert.equal(cleanup.mock.calls.length, 0);
  assert.equal(due.mock.calls.length, 0);
  read.mockRestore();
  await refreshed(a);
  await setImmediate();
  assert.equal(cleanup.mock.calls.length, 1);
});

test('automatic work waits for a restarted recipient to read its pauses', async (t) => {
  const { f } = await arrange(t);
  await f.checkout('I');
  const i = await f.start('I');
  const a = await f.start('A');
  const claim = await claimed(a, 'restarting');
  await confirmed(t.signal, f, a, await pause(i));
  const conversation = id(a);
  await a.coordinator.close({ restart: true });
  const read = CoordinationStore.prototype.pauses;
  let failing = true;

  vi.spyOn(CoordinationStore.prototype, 'pauses').mockImplementation(function (
    this: CoordinationStore,
    recipient: string,
  ) {
    if (failing && recipient === conversation)
      return Promise.reject(new Error('pauses unreadable'));

    return read.call(this, recipient);
  });

  const restarted = await f.start('A', { conversation });
  const answering = watchAnswering(restarted);
  await control(i, { kind: 'ask', claim: claim.id, message: 'Awake?' });
  await refreshed(restarted);
  await refreshed(restarted);
  assert.equal(answering(), false);
  assert.deepEqual(answerTurns(restarted), []);
  failing = false;
  await refreshed(restarted);
  assert.equal(answering(), false);
  assert.deepEqual(answerTurns(restarted), []);
});

test("a failed pause read after switching away drops the previous conversation's hold", async (t) => {
  const { f } = await arrange(t);
  await f.checkout('I');
  const i = await f.start('I');
  const a = await f.start('A');
  await confirmed(t.signal, f, a, await pause(i));
  const conversation = id(a);
  const read = CoordinationStore.prototype.pauses;
  let failing = true;

  vi.spyOn(CoordinationStore.prototype, 'pauses').mockImplementation(function (
    this: CoordinationStore,
    recipient: string,
  ) {
    if (failing && recipient !== conversation && recipient !== id(i))
      return Promise.reject(new Error('pauses unreadable'));

    return read.call(this, recipient);
  });

  await a.coordinator.newConversation();
  await a.coordinator.send('elsewhere');
  assert.deepEqual(prompts(a), ['elsewhere']);
  failing = false;
  await a.coordinator.selectConversation(conversation);
  await refreshed(a);
  await holdsAutomatic(i, a, 'a-back');
});

test('a prompt that resumes a pause runs before automatic work its release wakes', async (t) => {
  const { f } = await arrange(t);
  await f.checkout('I');
  const i = await f.start('I');
  const a = await f.start('A');
  const claim = await claimed(a, 'waiting');
  await confirmed(t.signal, f, a, await pause(i));
  await control(i, { kind: 'ask', claim: claim.id, message: 'Later?' });
  await refreshed(a);
  await a.coordinator.send('resume');
  await when(a.coordinator, () => answerTurns(a).length === 1);

  assert.deepEqual(
    a.a.inputs.map(({ prompt, author }) => (author ? 'answer' : prompt)),
    ['resume', 'answer'],
  );
});

test('a prompt sent before a failed pause read resumes the pauses issued before it', async (t) => {
  const { f } = await arrange(t);
  await f.checkout('I');
  const i = await f.start('I');
  const a = await f.start('A');
  const issued = await pause(i);
  await confirmed(t.signal, f, a, issued);
  const conversation = id(a);
  await a.coordinator.close({ restart: true });
  const read = CoordinationStore.prototype.pauses;
  let failing = true;

  vi.spyOn(CoordinationStore.prototype, 'pauses').mockImplementation(function (
    this: CoordinationStore,
    recipient: string,
  ) {
    if (failing && recipient === conversation)
      return Promise.reject(new Error('pauses unreadable'));

    return read.call(this, recipient);
  });

  const restarted = await f.start('A', { conversation });
  await restarted.coordinator.send('after restart');
  assert.deepEqual(prompts(restarted), ['after restart']);
  failing = false;
  const later = await pause(i);
  await refreshed(restarted);
  await waitForStatus(t.signal, f, issued, conversation, 'resumed');
  await waitForStatus(t.signal, f, later, conversation, 'paused');
  await restarted.coordinator.send('after the later pause');
  await when(restarted.coordinator, () => prompts(restarted).length === 2);
});

test('a pause arriving during an in-flight stop gets its own stop before confirming', async (t) => {
  const { f } = await arrange(t);
  await f.checkout('I');
  const i = await f.start('I');
  const a = await f.start('A');
  const session = a.a.sessions[0]!.session;
  const interrupt = session.interrupt.bind(session);
  const held = Promise.withResolvers<void>();
  let first = true;

  session.interrupt = async (...args) => {
    if (first) {
      first = false;
      await held.promise;
    }

    return interrupt(...args);
  };

  const issued = await pause(i);
  await refreshed(a);
  const second = await pause(i);
  await refreshed(a);
  // an operation the user starts while the first stop is still in flight
  a.a.gate = new TurnGate();
  let compacted = false;

  const compacting = a.coordinator.compact().finally(() => {
    compacted = true;
  });

  await a.a.gate.entered;
  held.resolve();

  await onChange(
    onPauseWrite,
    async () =>
      (await statuses(f, issued))[id(a)] === 'paused' &&
      (await statuses(f, second))[id(a)] === 'paused',
    t.signal,
  );

  assert.equal(compacted, true);
  await compacting.catch(() => {});
});

test('a prompt sent while /clear reconnects coordination still stores its resume', async (t) => {
  const { f } = await arrange(t);
  await f.checkout('I');
  const i = await f.start('I');
  const a = await f.start('A');
  const issued = await pause(i);
  await confirmed(t.signal, f, a, issued);
  const activate = SessionCoordination.prototype.activate;
  let sending: Promise<void> | undefined;

  // the prompt lands after /clear deactivated coordination and before it reactivates
  vi.spyOn(SessionCoordination.prototype, 'activate').mockImplementationOnce(
    function (this: SessionCoordination, ...args) {
      sending = a.coordinator.send('resume');

      return activate.apply(this, args);
    },
  );

  await a.coordinator.clear();
  await sending;
  await waitForStatus(t.signal, f, issued, id(a), 'resumed');
});

test('automatic work after /clear waits for the new activation to read its pauses', async (t) => {
  const { f } = await arrange(t);
  await f.checkout('I');
  const i = await f.start('I');
  const a = await f.start('A');
  const claim = await claimed(a, 'clearing');
  // A last read no pauses; this one and the request land before it reads again
  await pause(i);
  await control(i, { kind: 'ask', claim: claim.id, message: 'Paused?' });
  const conversation = id(a);
  const read = CoordinationStore.prototype.pauses;

  vi.spyOn(CoordinationStore.prototype, 'pauses').mockImplementation(function (
    this: CoordinationStore,
    recipient: string,
  ) {
    if (recipient === conversation)
      return Promise.reject(new Error('pauses unreadable'));

    return read.call(this, recipient);
  });

  const answering = watchAnswering(a);
  await a.coordinator.clear();
  await refreshed(a);
  assert.equal(answering(), false);
  assert.deepEqual(answerTurns(a), []);
});

test('a pause drops the /review its stopped turn requested, so the resume runs no review', async (t) => {
  const { f } = await arrange(t);
  await f.checkout('I');
  const i = await f.start('I');
  const a = await f.start('A');
  const reviewed = vi.spyOn(a.coordinator, 'review');
  const gate = new TurnGate();
  a.a.gate = gate;
  const working = a.coordinator.send('working');
  await gate.entered;
  const requested = await control(a, { kind: 'review', files: 'plan.md' });
  assert.equal(requested.kind === 'review' && requested.admitted, true);
  await confirmed(t.signal, f, a, await pause(i));
  await working;

  assert.ok(
    a.coordinator.snapshot.items.some(
      ({ text }) =>
        text === 'Witch did not run /review plan.md: a peer paused the work',
    ),
  );

  a.a.gate = undefined;
  await a.coordinator.send('resume');

  await when(
    a.coordinator,
    () =>
      prompts(a).includes('resume') &&
      a.coordinator.snapshot.phase === 'idle' &&
      !a.coordinator.snapshot.automatic,
  );

  assert.equal(reviewed.mock.calls.length, 0);
});

test('a /review requested while a paused turn settles is refused', async (t) => {
  const { f, cleanup } = await arrange(t);
  await f.checkout('I');
  const i = await f.start('I');
  const a = await f.start('A');
  const settlement = holdSettlement(a.a.sessions[0]!.session);
  cleanup(() => settlement.restore());
  const gate = new TurnGate();
  a.a.gate = gate;
  const working = a.coordinator.send('working');
  await gate.entered;
  await pause(i);
  await refreshed(a);
  await settlement.entered;
  const requested = await control(a, { kind: 'review', files: 'plan.md' });
  settlement.release();
  await working;

  assert.deepEqual(requested, {
    ...requested,
    kind: 'error',
    message:
      "A peer paused this conversation, so Witch can't take a /review request until it resumes.",
  });
});
