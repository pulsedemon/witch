import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { access, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { beforeEach, test, vi } from 'vitest';
import type { UserRequest } from '../../../src/agents/types.js';
import {
  answerInstruction,
  peerRequestStatus,
} from '../../../src/core/coordination/peer-requests.js';
import type { PeerRequest } from '../../../src/core/coordination/peer-requests.js';
import { untitled } from '../../../src/core/state.js';
import {
  CoordinationStore,
  transactionBudget,
} from '../../../src/persistence/coordination.js';
import { callControl } from '../../../src/persistence/control.js';
import { identifyProcess } from '../../../src/persistence/process.js';
import { TurnGate } from '../../fixtures/agent.js';
import {
  coordinationFixture,
  git,
  refreshRequests,
} from '../../fixtures/coordination.js';
import { onlyMemoryArchive } from '../../fixtures/coordinator-memory.js';
import { readRecord } from '../../fixtures/coordinator.js';
import { pauseProbe } from '../../fixtures/processes.js';
import { onChange } from '../../fixtures/within.js';
import type {
  Client,
  Fixture,
} from '../../fixtures/coordinator-peer-requests.js';
import {
  answerTurns,
  ask,
  claimed,
  isPeerAnswer,
  listed,
  notice,
  owners,
  refreshed,
  secret,
  servePeerRequests,
  settled,
  stored,
  waitForAnswers,
} from '../../fixtures/coordinator-peer-requests.js';

beforeEach(servePeerRequests);

const prompts = (client: Client) =>
  client.a.inputs.map((input) =>
    isPeerAnswer(input) ? 'answer' : input.prompt,
  );

/** the request reached B, which stays held through another refresh. */
async function holds(
  f: Fixture,
  b: Client,
  request: PeerRequest,
  seen: { answering: boolean },
) {
  await refreshed(b);
  assert.ok(notice(b, `peer-request/${request.id}`));
  await refreshed(b);
  assert.equal((await stored(f, request)).attemptedAt, undefined);
  assert.equal(seen.answering, false);
}

test('answer process registration preserves the owner identity and ignores reports after close', async (t) => {
  const { f, b } = await owners(t.onTestFinished);
  const helper = spawn('/bin/sleep', ['30'], { stdio: 'ignore' });
  const id = b.coordinator.snapshot.conversation!.id;
  const report = b.a.sessions[0]!.options.onAnswerProcess!;

  try {
    const before = await readRecord(f.root, id);
    assert.ok(before.process);
    assert.notEqual(helper.pid, before.process.pid);
    await report(helper.pid);
    const registered = await readRecord(f.root, id);

    assert.deepEqual(
      registered.answerProcess,
      await identifyProcess(helper.pid!),
    );

    assert.deepEqual(registered.process, before.process);
    await report(undefined);
    const cleared = await readRecord(f.root, id);
    assert.equal(cleared.answerProcess, undefined);
    assert.deepEqual(cleared.process, before.process);
    await b.coordinator.close();
    await report(helper.pid);
    assert.equal((await readRecord(f.root, id)).answerProcess, undefined);
  } finally {
    await report(undefined);
    const closed = once(helper, 'close');
    helper.kill('SIGKILL');
    await closed;
  }
});

test.for(['unfinished', 'completed'] as const)(
  'a peer answer leaves the owner’s %s run to settle its own note',
  async (run, t) => {
    const { a, b, claim, f } = await owners(
      t.onTestFinished,
      'b-work',
      coordinationFixture,
    );

    await b.coordinator.send('Seed owner history');

    const receipt =
      b.coordinator.snapshot.conversation!.sessions.a!.deliveredRevision;

    assert.ok(receipt);
    const gate = new TurnGate();
    b.a.gate = gate;
    const { options, session } = b.a.sessions.at(-1)!;
    vi.spyOn(session, 'contextUsage').mockResolvedValue(90);
    const accepted = await f.memory.resolve('main');
    let admission: boolean | undefined;

    const off = b.coordinator.subscribe(() => {
      const { automatic, answering } = b.coordinator.snapshot;

      if (automatic) admission ??= !!answering;
    });

    t.onTestFinished(off);
    const question = await ask(a, claim, 'Which port?');
    await refreshed(b);
    await gate.entered;
    options.onEvent({ type: 'running', running: true });

    try {
      await b.coordinator['workspace']!.baseline;

      await writeFile(
        join(options.memoryDirectories[0]!, 'owner.md'),
        'owner draft',
      );
    } finally {
      options.onEvent({ type: 'running', running: false, run });
      gate.open();
    }

    await waitForAnswers(b, t.signal);
    assert.equal(admission, true);
    assert.equal((await stored(f, question)).answer?.message, 'Done.');
    assert.equal(b.a.compactions.length, 0);

    if (run === 'completed') {
      assert.equal(
        b.coordinator.snapshot.conversation!.sessions.a!.deliveredRevision,
        receipt,
      );

      assert.equal(
        await f.memory.git(f.memory.root, ['show', 'main:global/owner.md']),
        'owner draft',
      );

      return;
    }

    assert.equal(await f.memory.resolve('main'), accepted);
    const retained = await onlyMemoryArchive(b.coordinator['workspace']!);

    assert.equal(
      await readFile(join(retained, 'global', 'owner.md'), 'utf8'),
      'owner draft',
    );
  },
);

test('idle owner answers in one attributed turn', async (t) => {
  const { f, a, b, claim } = await owners(t.onTestFinished);
  let supplied: PeerRequest[] = [];

  b.a.peerReply = (requests) => {
    supplied = requests;

    return JSON.stringify({
      answers: requests.map(({ id }) => ({
        id,
        message: `Port 4000 ${secret}`,
      })),
    });
  };

  const request = await ask(a, claim, `Which port? ${secret}`);
  await refreshed(b);
  await waitForAnswers(b, t.signal);
  const [input] = answerTurns(b);
  assert.equal(input!.author, 'witch');
  assert.equal(input!.prompt, answerInstruction);

  assert.ok(
    input!.context!.includes(JSON.stringify(input!.answer!.requestFile)),
  );

  assert.equal(supplied[0]!.id, request.id);
  assert.equal(supplied[0]!.message, `Which port? ${secret}`);
  await assert.rejects(access(input!.answer!.requestFile), { code: 'ENOENT' });

  assert.equal(
    b.coordinator.snapshot.conversation!.sessions.a!.deliveredRevision,
    undefined,
  );

  assert.equal(
    b.coordinator.snapshot.conversation!.sessions.a!
      .deliveredInstructionsRevision,
    undefined,
  );

  assert.ok(input!.context!.includes(request.id));

  for (const absent of [
    secret,
    "To ask the owner of another session's claimed task",
    'Before starting a new task',
    'Save only new lasting',
    'Record a temporary execution hold',
    'Selection turn:',
  ])
    assert.ok(!input!.context!.includes(absent), absent);

  assert.match(input!.context!, /Read their messages from /);
  const items = b.coordinator.snapshot.items;

  assert.deepEqual(
    items.filter(({ kind }) => kind === 'user'),
    [],
  );

  assert.ok(
    items.some(
      ({ kind, text }) =>
        kind === 'notice' &&
        text === `Witch started a turn to answer peer request ${request.id}.`,
    ),
  );

  assert.equal(b.coordinator.snapshot.completedTurn, undefined);
  assert.equal(b.coordinator.snapshot.conversation!.title, untitled);
  const asker = a.coordinator.snapshot.conversation!.id;
  const owner = b.coordinator.snapshot.conversation!.id;
  assert.notEqual(asker, owner);

  assert.ok(
    notice(b, `peer-request/${request.id}`)!.text.startsWith(
      `Peer request ${request.id} from session ${asker} about task:b-work: Which port?`,
    ),
  );

  assert.equal(
    (await stored(f, request)).answer?.message,
    `Port 4000 ${secret}`,
  );

  await refreshed(a);

  assert.equal(
    notice(a, `peer-answer/${request.id}`)!.text,
    `Answer to peer request ${request.id} from session ${owner} about task:b-work: Port 4000 ${secret}`,
  );

  assert.equal(a.a.inputs.length, 0);
  await a.coordinator.send('next');
  assert.deepEqual(listed(a.a.inputs.at(-1)!.context), [request.id]);
  assert.ok(!a.a.inputs.at(-1)!.context!.includes(secret));
  await a.coordinator.send('after');
  assert.ok(!a.a.inputs.at(-1)!.context!.includes(request.id));
  await b.coordinator.send('owner work');
  const user = b.a.inputs.at(-1)!;
  assert.match(user.context!, /Accepted shared memory/);
  assert.equal(user.author, undefined);
  assert.deepEqual(listed(user.context), [request.id]);

  for (const present of [
    "To ask the owner of another session's claimed task",
    'Before starting a new task',
    'Save only new lasting',
    'Record a temporary execution hold',
  ])
    assert.ok(user.context!.includes(present), present);

  assert.equal(b.coordinator.snapshot.conversation!.title, 'owner work');
  assert.ok(b.coordinator.snapshot.completedTurn);
});

test('a delivery hold taken during admission still runs the admitted answer turn', async (t) => {
  const { f, a, b, claim } = await owners(t.onTestFinished);
  const begin = b.coordination.beginAnswer.bind(b.coordination);
  let release: (() => void) | undefined;

  b.coordination.beginAnswer = () => {
    release = b.coordinator.holdPromptDelivery();

    return begin();
  };

  const request = await ask(a, claim, 'Held?');
  await refreshed(b);
  await waitForAnswers(b, t.signal);
  assert.ok(answerTurns(b)[0]!.context!.includes(request.id));
  assert.ok((await stored(f, request)).attemptedAt);
  release!();
});

test('pending requests to one owner coalesce into one answer turn', async (t) => {
  const { f, a, b, claim } = await owners(t.onTestFinished);

  b.a.peerReply = (requests) =>
    JSON.stringify({
      answers: requests.map(({ id, message }) => ({
        id,
        message: message === 'First?' ? 'Answer one' : 'Answer two',
      })),
    });

  const gate = new TurnGate();
  b.a.gate = gate;
  const working = b.coordinator.send('working');
  await gate.entered;
  const first = await ask(a, claim, 'First?');
  const second = await ask(a, claim, 'Second?');
  await refreshed(b);
  assert.deepEqual(answerTurns(b), []);
  gate.open();
  await working;
  await waitForAnswers(b, t.signal);
  const [input] = answerTurns(b);
  assert.ok(input!.context!.includes(first.id));
  assert.ok(input!.context!.includes(second.id));
  assert.equal((await stored(f, first)).answer?.message, 'Answer one');
  assert.equal((await stored(f, second)).answer?.message, 'Answer two');

  assert.ok(
    b.coordinator.snapshot.items.some(
      ({ text }) =>
        text ===
        `Witch started a turn to answer peer requests ${first.id}, ${second.id}.`,
    ),
  );

  await refreshed(b);
  assert.equal(answerTurns(b).length, 1);
});

test('busy owner answers after queued prompts', async (t) => {
  const { a, b, claim } = await owners(t.onTestFinished);
  const gate = new TurnGate();
  b.a.gate = gate;
  b.a.refuseSteer = true;
  const sends = [b.coordinator.send('one')];
  await gate.entered;
  sends.push(b.coordinator.send('two'), b.coordinator.send('three'));

  await onChange(
    b.coordinator.subscribe,
    () => b.coordinator.snapshot.queue.length === 2,
    t.signal,
  );

  await ask(a, claim, 'Which branch?');
  await refreshed(b);
  gate.open();
  await Promise.all(sends);
  await waitForAnswers(b, t.signal);
  assert.deepEqual(prompts(b), ['one', 'two\nthree', 'answer']);
});

test('pending questions and failed turns hold answer turns until resolved', async (t) => {
  const { f, a, b, claim, seen } = await owners(
    t.onTestFinished,
    undefined,
    coordinationFixture,
  );

  const question: UserRequest = {
    id: 'question',
    kind: 'question',
    title: 'Questions',
    detail: '',
    questions: [{ id: 'target', title: 'Which target?', options: ['A'] }],
    replyAsPrompt: true,
  };

  b.a.sessions.at(-1)!.options.onEvent({ type: 'request', request: question });
  await holds(f, b, await ask(a, claim, 'During a question?'), seen);
  await b.coordinator.respond('question', { decision: 'decline' });
  await refreshed(b);
  await waitForAnswers(b, t.signal, 1);
  seen.answering = false;
  b.a.failNext = true;
  await b.coordinator.send('fails');
  await holds(f, b, await ask(a, claim, 'After a failure?'), seen);
  await b.coordinator.send('next');
  await waitForAnswers(b, t.signal, 2);
  assert.deepEqual(prompts(b).slice(-3), ['fails', 'next', 'answer']);
});

test('released claim is never admitted, and a prompt sent meanwhile still runs', async (t) => {
  const { f, a, b, claim } = await owners(t.onTestFinished);
  const request = await ask(a, claim, 'Still yours?');
  const attempt = CoordinationStore.prototype.attemptPeerRequests;
  const admission = Promise.withResolvers<void>();
  const admitting = Promise.withResolvers<void>();
  t.onTestFinished(() => admission.resolve());
  const results: ReturnType<typeof attempt>[] = [];

  vi.spyOn(
    CoordinationStore.prototype,
    'attemptPeerRequests',
  ).mockImplementation(async function (this: CoordinationStore, ...args) {
    admitting.resolve();

    await f.registry.release(
      claim.owner,
      claim.id,
      Date.now() + 5000,
      async () => {},
    );

    await admission.promise;
    const result = attempt.apply(this, args);
    results.push(result);

    return result;
  });

  await refreshed(b);
  await admitting.promise;
  const sent = b.coordinator.send('sent during admission');
  admission.resolve();
  await sent;

  await onChange(
    b.coordinator.subscribe,
    () => prompts(b).length === 1 && settled(b),
    t.signal,
  );

  assert.deepEqual((await results[0]!).attempted, []);
  assert.equal((await stored(f, request)).attemptedAt, undefined);
  assert.deepEqual(prompts(b), ['sent during admission']);
  assert.deepEqual(b.coordinator.snapshot.queue, []);
});

test('interrupted answer turn is not retried, and Escape holds answer turns', async (t) => {
  const { f, a, b, claim, seen } = await owners(t.onTestFinished);
  const gate = new TurnGate();
  b.a.gate = gate;
  const working = b.coordinator.send('working');
  await gate.entered;
  const waiting = await ask(a, claim, 'While working?');
  await refreshed(b);
  await b.coordinator.interrupt();
  // an answer turn the hold failed to stop runs through and is seen
  gate.open();
  await working;
  await holds(f, b, waiting, seen);
  await b.coordinator.send('continue');
  await waitForAnswers(b, t.signal);
  assert.deepEqual(prompts(b), ['working', 'continue', 'answer']);
  const answering = new TurnGate();
  b.a.gate = answering;
  const interrupted = await ask(a, claim, 'Interrupted?');
  await refreshed(b);
  await answering.entered;
  await b.coordinator.interrupt();
  await onChange(b.coordinator.subscribe, () => settled(b), t.signal);

  await assert.rejects(access(answerTurns(b)[1]!.answer!.requestFile), {
    code: 'ENOENT',
  });

  b.a.gate = undefined;
  seen.answering = false;
  await holds(f, b, await ask(a, claim, 'Later?'), seen);
  assert.equal(answerTurns(b).length, 2);

  const status = await callControl(await a.binding(), {
    kind: 'peer-request',
    request: interrupted.id,
  });

  assert.equal(status.kind === 'peer-request' && status.status, 'attempted');
  await b.coordinator.newConversation();
  const fresh = await ask(a, await claimed(b, 'b-next'), 'New conversation?');
  await refreshed(b);
  await waitForAnswers(b, t.signal, 3);
  assert.ok(answerTurns(b)[2]!.context!.includes(fresh.id));
});

test('a restart clears the hold but not the attempt', async (t) => {
  const { f, a, b, claim } = await owners(t.onTestFinished);
  const gate = new TurnGate();
  b.a.gate = gate;
  const first = await ask(a, claim, 'First?');
  await refreshed(b);
  await gate.entered;
  await b.coordinator.interrupt();
  await onChange(b.coordinator.subscribe, () => settled(b), t.signal);
  const second = await ask(a, claim, 'Second?');
  const conversation = b.coordinator.snapshot.conversation!.id;
  await b.coordinator.close({ restart: true });
  const restarted = await f.start('B', { conversation });
  await refreshed(restarted);
  await waitForAnswers(restarted, t.signal);
  const context = answerTurns(restarted)[0]!.context!;
  assert.ok(context.includes(second.id));
  assert.ok(!context.includes(first.id));
});

test('a restored queue holds answer turns until the composer takes it, which wakes them', async (t) => {
  const { f, a, b, claim } = await owners(t.onTestFinished);
  const gate = new TurnGate();
  b.a.gate = gate;
  b.a.refuseSteer = true;
  const sending = b.coordinator.send('Start');
  sending.catch(() => {});
  await gate.entered;
  await b.coordinator.send('held');
  const conversation = b.coordinator.snapshot.conversation!.id;
  await b.coordinator.close({ restart: true });
  gate.open();
  const restarted = await f.start('B', { conversation });
  assert.deepEqual(restarted.coordinator.snapshot.queue, ['held']);
  const seen = { answering: false };

  restarted.coordinator.subscribe(() => {
    if (restarted.coordinator.snapshot.answering) seen.answering = true;
  });

  await holds(f, restarted, await ask(a, claim, 'After a restart?'), seen);

  // no refresh follows, so only taking the queue can start the answer
  restarted.coordinator.unqueue(
    restarted.coordinator.snapshot.conversation!.id,
    'held',
  );

  await waitForAnswers(restarted, t.signal);
});

test('an expired project lookup releases the ledger and leaves the request for a fresh admission', async (t) => {
  const { f, a, b, claim } = await owners(t.onTestFinished);
  const request = await ask(a, claim, 'Same project?');
  const started = Promise.withResolvers<AbortSignal | undefined>();
  const late = Promise.withResolvers<void>();
  t.onTestFinished(() => late.resolve());

  // like realpath, this read ignores cancellation and can finish after the next lookup.
  const scope = vi
    .spyOn(f.memory, 'scopePaths')
    .mockImplementationOnce(async (_, signal) => {
      started.resolve(signal);
      await late.promise;

      return { global: 'global', project: 'projects/other' };
    });

  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });

  try {
    const admission = b.coordination.beginAnswer();
    const signal = await started.promise;
    vi.advanceTimersByTime(transactionBudget);
    assert.equal(signal?.aborted, true);
    assert.deepEqual(await admission, []);
    assert.equal((await stored(f, request)).attemptedAt, undefined);
    const next = await b.coordination.beginAnswer();

    assert.deepEqual(
      next.map(({ id }) => id),
      [request.id],
    );
  } finally {
    vi.useRealTimers();
    late.resolve();
  }

  await scope.mock.results[0]!.value;
  assert.equal(b.coordination['active']!.project, request.project);
});

const changeOrigin = (f: Fixture) =>
  git(
    '-C',
    join(f.root, 'B'),
    'remote',
    'set-url',
    'origin',
    join(f.root, 'other'),
  );

for (const { before, refresh } of [
  { before: true, refresh: true },
  { before: true, refresh: false },
  { before: false, refresh: true },
  { before: false, refresh: false },
]) {
  const timing = before ? 'before verification' : 'after stamping';
  const tick = refresh ? 'with' : 'without';

  test(`an origin change ${timing} prevents an automatic answer ${tick} a discovery tick`, async (t) => {
    const { f, a, b, claim, refreshes } = await owners(t.onTestFinished);
    const request = await ask(a, claim, 'Same project?');
    const registry = b.coordination['registry'];
    const attempt = registry.attemptPeerRequests.bind(registry);
    const begin = vi.spyOn(b.coordination, 'beginAnswer');
    const answer = vi.spyOn(b.coordinator['turns'], 'answerPeers');

    const move = async () => {
      await changeOrigin(f);

      if (!refresh) return;

      // a pending presence write still belongs to the real clock.
      const presence = b.coordination['presence'];
      presence.cancel();
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

      try {
        for (const tick of refreshes) tick();

        await b.coordination['projecting']?.promise;
        vi.advanceTimersByTime(100);
        await presence.idle();
      } finally {
        vi.useRealTimers();
      }
    };

    vi.spyOn(registry, 'attemptPeerRequests').mockImplementationOnce(
      async (...args) => {
        if (before) await move();

        const result = await attempt(...args);

        if (!before) await move();

        return result;
      },
    );

    await refreshRequests(b.coordination);
    await b.coordinator['delivery'].drained;
    const saved = await stored(f, request);
    assert.equal(!!saved.attemptedAt, !before);
    assert.equal(saved.answer, undefined);

    if (before && !refresh)
      assert.notEqual(b.coordination['active']!.project, request.project);
    else {
      const owner = (await f.registry.presences()).find(
        ({ id }) => id === request.to,
      );

      assert.ok(owner);
      assert.equal(owner.project !== request.project, refresh);
    }

    assert.deepEqual(
      await begin.mock.results[0]?.value,
      before || refresh ? [] : [saved],
    );

    assert.equal(await answer.mock.results[0]?.value, false);
    assert.deepEqual(answerTurns(b), []);
  });
}

function duringAnswerSetup(b: Client, action: () => Promise<unknown>) {
  const link = b.coordinator['link'];
  const connect = link.connect.bind(link);

  vi.spyOn(link, 'connect').mockImplementationOnce(async (...args) => {
    const owner = await connect(...args);
    await action();

    return owner;
  });
}

for (const timing of ['answer setup', 'native setup'])
  test(`an origin change during ${timing} keeps the admitted batch out of native input`, async (t) => {
    const { f, a, b, claim } = await owners(t.onTestFinished);
    const request = await ask(a, claim, 'Same project?');
    const answer = vi.spyOn(b.coordinator['turns'], 'answerPeers');
    const session = b.a.sessions.at(-1)!.session;
    const start = 'Witch started a turn to answer';
    let announced = false;

    t.onTestFinished(
      b.coordinator.subscribe(() => {
        announced ||= b.coordinator.snapshot.items.some(({ text }) =>
          text.startsWith(start),
        );
      }),
    );

    if (timing === 'answer setup') duringAnswerSetup(b, () => changeOrigin(f));
    else {
      const send = session.send.bind(session);

      vi.spyOn(session, 'send').mockImplementationOnce(async (...args) => {
        await changeOrigin(f);

        return send(...args);
      });
    }

    await refreshRequests(b.coordination);
    await b.coordinator['delivery'].drained;
    const scope = await f.memory.scopePaths(join(f.root, 'B'));
    assert.notEqual(scope.project, request.project);
    const saved = await stored(f, request);
    assert.ok(saved.attemptedAt);
    assert.equal(saved.answer, undefined);
    assert.equal(await answer.mock.results[0]?.value, false);
    assert.deepEqual(b.a.inputs, []);
    assert.equal(announced, false);
    const history = await b.coordinator['files']!.history();
    assert.ok(!history.some(({ text }) => text.startsWith(start)));
  });

for (const stop of ['Escape', 'session close', 'budget expiry'])
  test(`${stop} terminates the Git lookup before peer answer dispatch`, async (t) => {
    const { a, b, claim, f } = await owners(t.onTestFinished);
    const request = await ask(a, claim, 'Ready?');
    const session = b.a.sessions.at(-1)!.session;
    const send = vi.spyOn(session, 'send');
    const lookup = vi.spyOn(f.memory, 'scopePaths');
    const budget = new AbortController();
    const timeout = AbortSignal.timeout.bind(AbortSignal);

    // a real deadline could end the lookup before Escape or session close.
    vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) =>
      send.mock.calls.length && ms === transactionBudget
        ? budget.signal
        : timeout(ms),
    );

    const probe = pauseProbe(
      (child) =>
        send.mock.calls.length > 0 &&
        child.spawnfile === 'git' &&
        child.spawnargs.includes('get-url'),
    );

    t.onTestFinished(probe.close);
    await refreshRequests(b.coordination);
    const child = await probe.started;
    const signal = lookup.mock.lastCall?.[1];
    const closed = new Promise((resolve) => child.once('close', resolve));
    assert.equal(send.mock.calls[0]![1]?.purpose, 'peer-answer');
    assert.equal(signal?.aborted, false);

    if (stop === 'Escape') await b.coordinator.interrupt();
    else if (stop === 'session close') await session.close();
    else budget.abort();

    await b.coordinator['delivery'].drained;
    assert.equal(signal?.aborted, true);
    assert.ok(child.killed);
    await closed;
    assert.equal(child.signalCode, 'SIGKILL');
    assert.deepEqual(b.a.inputs, []);
    const saved = await stored(f, request);
    assert.ok(saved.attemptedAt);
    assert.equal(saved.answer, undefined);
  });

test('a refused answer retracts the start notice shown at the input write', async (t) => {
  const { a, b, claim } = await owners(t.onTestFinished);
  const request = await ask(a, claim, 'Ready?');
  const start = `Witch started a turn to answer peer request ${request.id}.`;
  const writes: boolean[] = [];

  const visible = () =>
    b.coordinator.snapshot.items.some(({ text }) => text === start);

  vi.spyOn(b.a.sessions.at(-1)!.session, 'send').mockImplementationOnce(
    async (_, options) => {
      options?.onWrite?.('context');
      writes.push(visible());
      options?.onWrite?.('input');
      writes.push(visible());

      return {
        status: 'failed',
        text: '',
        inputUnsent: true,
        error: 'Input refused',
      };
    },
  );

  await refreshRequests(b.coordination);
  await b.coordinator['delivery'].drained;
  assert.deepEqual(writes, [false, true]);
  assert.equal(visible(), false);
  const items = await b.coordinator['files']!.items();
  assert.ok(!items.some(({ text }) => text === start));
});

test('an owner session closed during answer setup reports no answer progress', async (t) => {
  const { f, a, b, claim } = await owners(t.onTestFinished);
  const request = await ask(a, claim, 'Still there?');
  const answer = vi.spyOn(b.coordinator['turns'], 'answerPeers');
  const session = b.a.sessions.at(-1)!.session;
  duringAnswerSetup(b, () => session.close());
  await refreshRequests(b.coordination);
  await b.coordinator['delivery'].drained;
  assert.ok(session.closed);
  assert.ok((await stored(f, request)).attemptedAt);
  assert.equal(await answer.mock.results[0]?.value, false);
  assert.deepEqual(b.a.inputs, []);
});

for (const after of [false, true])
  test(`closing ${after ? 'after' : 'before'} the attempt stamp admits no answer`, async (t) => {
    const { f, a, b, claim } = await owners(t.onTestFinished);
    const request = await ask(a, claim, 'Before you go?');
    const registry = b.coordination['registry'];
    const attempt = registry.attemptPeerRequests.bind(registry);
    const begin = vi.spyOn(b.coordination, 'beginAnswer');
    let closing: Promise<void> | undefined;

    const attempts = vi
      .spyOn(registry, 'attemptPeerRequests')
      .mockImplementationOnce(async (...args) => {
        if (!after) closing = b.coordinator.close();

        const result = await attempt(...args);

        if (after) closing = b.coordinator.close();

        return result;
      });

    await refreshRequests(b.coordination);
    await b.coordinator['delivery'].drained;
    assert.deepEqual(await begin.mock.results[0]?.value, []);
    assert.ok(closing);
    await closing;
    const saved = await stored(f, request);
    assert.equal(!!saved.attemptedAt, after);
    assert.equal(saved.answer, undefined);
    assert.deepEqual(b.a.inputs, []);

    if (after) assert.equal(b.coordination.snapshot.error, undefined);
    else {
      await assert.rejects(attempts.mock.results[0]!.value, {
        message:
          'This control activation is no longer current. Use the prefix from the current Witch context.',
      });

      assert.equal(
        peerRequestStatus(saved, await f.registry.claims()),
        'undeliverable',
      );
    }
  });

test('a prompt sent during an answer turn runs as its own turn after it', async (t) => {
  const { a, b, claim } = await owners(t.onTestFinished);
  const completed = new Set<string>();

  b.coordinator.subscribe(() => {
    const id = b.coordinator.snapshot.completedTurn;

    if (id) completed.add(id);
  });

  const attempt = CoordinationStore.prototype.attemptPeerRequests;
  const admission = Promise.withResolvers<void>();
  const admitting = Promise.withResolvers<void>();
  t.onTestFinished(() => admission.resolve());

  const spy = vi
    .spyOn(CoordinationStore.prototype, 'attemptPeerRequests')
    .mockImplementation(async function (this: CoordinationStore, ...args) {
      admitting.resolve();
      await admission.promise;

      return attempt.apply(this, args);
    });

  await ask(a, claim, 'During admission?');
  await refreshed(b);
  await admitting.promise;
  const duringAdmission = b.coordinator.send('sent during admission');
  admission.resolve();
  await duringAdmission;
  spy.mockRestore();

  await onChange(
    b.coordinator.subscribe,
    () => prompts(b).length === 2 && settled(b),
    t.signal,
  );

  assert.deepEqual(prompts(b), ['answer', 'sent during admission']);
  const gate = new TurnGate();
  b.a.gate = gate;
  await ask(a, claim, 'During the turn?');
  await refreshed(b);
  await gate.entered;
  const duringTurn = b.coordinator.send('sent during answer');

  await onChange(
    b.coordinator.subscribe,
    () => b.coordinator.snapshot.queue.length === 1,
    t.signal,
  );

  assert.deepEqual(b.a.steers, []);
  gate.open();
  await duringTurn;

  await onChange(
    b.coordinator.subscribe,
    () => prompts(b).length === 4 && settled(b),
    t.signal,
  );

  assert.deepEqual(prompts(b).slice(2), ['answer', 'sent during answer']);

  assert.deepEqual(
    b.coordinator.snapshot.items
      .filter(({ kind }) => kind === 'user')
      .map(({ text }) => text),
    ['sent during admission', 'sent during answer'],
  );

  assert.equal(completed.size, 2);
  const base = new TurnGate();
  b.a.gate = base;
  const session = b.a.sessions.at(-1)!.session;
  const { send, steer } = session;
  const steering = Promise.withResolvers<void>();

  // the refusal lands once the base turn has its result, as a late Codex reply does
  session.send = async (...args) => {
    const result = await send.apply(session, args);
    steering.resolve();

    return result;
  };

  const working = b.coordinator.send('base');
  await base.entered;
  await ask(a, claim, 'During a steer?');
  await refreshed(b);

  session.steer = async () => {
    await steering.promise;

    return false;
  };

  const steered = b.coordinator.send('steered');
  base.open();
  await working;
  await steered;
  session.steer = steer;
  session.send = send;

  await onChange(
    b.coordinator.subscribe,
    () => prompts(b).length === 7 && settled(b),
    t.signal,
  );

  assert.deepEqual(prompts(b).slice(4), ['base', 'steered', 'answer']);
  assert.deepEqual(b.coordinator.snapshot.queue, []);
  const failing = new TurnGate();
  b.a.gate = failing;
  b.a.failNext = true;
  await ask(a, claim, 'Fails?');
  await refreshed(b);
  await failing.entered;
  const kept = b.coordinator.send('after failure');

  await onChange(
    b.coordinator.subscribe,
    () => b.coordinator.snapshot.queue.length === 1,
    t.signal,
  );

  failing.open();
  await kept;
  await onChange(b.coordinator.subscribe, () => settled(b), t.signal);
  assert.deepEqual(b.coordinator.snapshot.queue, ['after failure']);
  assert.ok(!prompts(b).includes('after failure'));
});

test('an answer turn keeps a pending run completion, and a run ending during it announces one unless a stop came first', async (t) => {
  const { a, b, claim } = await owners(t.onTestFinished);
  await b.coordinator.send('first');
  await onChange(b.coordinator.subscribe, () => settled(b), t.signal);
  const { options } = b.a.sessions.at(-1)!;

  const run = () => {
    options.onEvent({ type: 'running', running: true });
    options.onEvent({ type: 'running', running: false, run: 'completed' });
  };

  run();

  await onChange(
    b.coordinator.subscribe,
    () => !!b.coordinator.snapshot.completedRun && settled(b),
    t.signal,
  );

  const earlier = b.coordinator.snapshot.completedRun;
  const gate = new TurnGate();
  b.a.gate = gate;
  await ask(a, claim, 'During a run?');
  await refreshed(b);
  await gate.entered;
  assert.equal(b.coordinator.snapshot.answering, true);
  assert.equal(b.coordinator.snapshot.completedRun, earlier);
  run();

  await onChange(
    b.coordinator.subscribe,
    () => {
      const current = b.coordinator.snapshot.completedRun;

      return !!current && current !== earlier;
    },
    t.signal,
  );

  // which process a stop reaches isn't known, so even one the answer takes counts against the run
  options.onEvent({ type: 'running', running: true });
  const stopping = b.coordinator.interrupt();
  options.onEvent({ type: 'running', running: false, run: 'completed' });

  await onChange(
    b.coordinator.subscribe,
    () => !b.coordinator.snapshot.nativeRunning,
    t.signal,
  );

  assert.equal(b.coordinator.snapshot.completedRun, undefined);
  gate.open();
  await stopping;
  await waitForAnswers(b, t.signal);
});
