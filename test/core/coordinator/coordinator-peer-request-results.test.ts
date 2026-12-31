import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import type { FileHandle } from 'node:fs/promises';
import { access, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeEach, test, vi } from 'vitest';
import { ClaudeAdapter } from '../../../src/agents/claude/adapter.js';
import { CodexAdapter } from '../../../src/agents/codex/adapter.js';
import { unreportedContextCatalog } from '../../fixtures/codex-adapter.js';
import { answerInstruction } from '../../../src/core/coordination/peer-requests.js';
import type { PeerRequest } from '../../../src/core/coordination/peer-requests.js';
import type { PullRequest } from '../../../src/core/repository/pull-requests.js';
import {
  CoordinationStore,
  DeadlineExpired,
} from '../../../src/persistence/coordination.js';
import { callControl } from '../../../src/persistence/control.js';
import { NotificationSchedule } from '../../../src/persistence/notifications.js';
import { watchTerminal } from '../../../src/ui/terminal/terminal.js';
import { TurnGate } from '../../fixtures/agent.js';
import {
  stubClaudeSideQueries,
  typedSend,
} from '../../fixtures/claude-adapter.js';
import { orderedCleanup } from '../../fixtures/cleanup.js';
import type { RegisterCleanup } from '../../fixtures/cleanup.js';
import {
  holdLedgerUntilDeadline,
  pauseDiscovery,
  refreshRequests,
  unitCoordinationFixture,
} from '../../fixtures/coordination.js';
import { scratch } from '../../fixtures/scratch.js';
import { onChange } from '../../fixtures/within.js';
import { pullRequest, repositoryRead } from '../../fixtures/repository.js';
import type { Client } from '../../fixtures/coordinator-peer-requests.js';
import { testWait } from '../../fixtures/probe-clock.js';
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

async function answer(client: Client, request: PeerRequest, message: string) {
  const result = await callControl(await client.binding(), {
    kind: 'answer',
    request: request.id,
    message,
  });

  if (result.kind !== 'peer-request') assert.fail(JSON.stringify(result));
}

const merged: PullRequest = {
  number: 17,
  url: 'https://github.com/example/project/pull/17',
  state: 'MERGED',
  branch: 'feat/events',
  base: 'main',
  commit: 'head-23',
};

test('peer answers keep context, handoffs, merges and answers and leave compaction to the owner', async (t) => {
  const { a, b, claim } = await owners(t.onTestFinished);
  await b.coordinator.send('start');
  await b.coordinator.selectModel({ agent: 'b', id: 'b-model' });
  assert.equal(b.coordinator.snapshot.conversation!.handoff?.to, 'b');

  const { project } = await a.coordinator.memory.scopePaths(
    a.coordinator.snapshot.conversation!.cwd,
  );

  a.coordination.updateRepository(
    repositoryRead({
      branch: merged.branch,
      pullRequest: merged,
      pullRequestProject: project,
    }),
  );

  const own = await ask(b, await claimed(a, 'a-work'), 'From B?');
  await answer(a, own, 'From A');
  await a.coordination.events.publishMerges();
  await refreshed(b);
  const id = b.coordinator.snapshot.conversation!.id;
  assert.equal(b.coordination.events.mergeEvents(id).length, 1);
  assert.ok(notice(b, `peer-answer/${own.id}`));
  const session = b.b.sessions.at(-1)!.session;
  const send = session.send;

  session.send = async () => ({
    status: 'interrupted',
    text: '',
    unreadContext: ['<bash-input>already-ran</bash-input>'],
  });

  await b.coordinator.send('seed');
  session.send = send;
  const usage = vi.spyOn(session, 'contextUsage').mockResolvedValue(90);

  b.coordination.updateRepository(
    repositoryRead({
      pullRequest: pullRequest({ staleChecks: ['verify'] }),
      pullRequestProject: project,
    }),
  );

  await ask(a, claim, 'Answer now?');
  await refreshed(b);

  await onChange(
    b.coordinator.subscribe,
    () => b.b.inputs.some(isPeerAnswer) && settled(b),
    t.signal,
  );

  assert.equal(usage.mock.calls.length, 0);
  assert.equal(b.b.compactions.length, 0);

  const paragraphs = [
    'Avoid waiting on gh pr checks --watch',
    'Pending task context from',
    'Context retained from before an interrupt',
    'Witch observed these project merges',
    'These peer requests have recorded answers',
  ];

  const answered = b.b.inputs.find(isPeerAnswer)!;

  for (const paragraph of paragraphs)
    assert.ok(!answered.context!.includes(paragraph), paragraph);

  await b.coordinator.send('after');
  const user = b.b.inputs.at(-1)!;

  for (const paragraph of paragraphs)
    assert.ok(user.context!.includes(paragraph), paragraph);

  assert.equal(b.b.compactions.length, 1);
});

test("the owner's control requests are admitted while an automatic answer is in flight", async (t) => {
  const { f, a, b, claim } = await owners(t.onTestFinished);

  b.a.peerReply = (requests) =>
    JSON.stringify({
      answers: requests.map(({ id, message }) => ({
        id,
        message: `Automatic: ${message}`,
      })),
    });

  const gate = new TurnGate();
  b.a.gate = gate;
  const request = await ask(a, claim, 'Hold on?');
  const second = await ask(a, claim, 'Second question');
  await refreshed(b);
  await gate.entered;
  assert.equal(b.coordinator.snapshot.answering, true);
  const binding = await b.binding();
  const peers = await callControl(binding, { kind: 'peers' });
  assert.equal(peers.kind, 'peers', JSON.stringify(peers));

  const read = await callControl(binding, {
    kind: 'peer-request',
    request: request.id,
  });

  assert.equal(read.kind, 'peer-request', JSON.stringify(read));
  await answer(b, request, 'Mid-turn');
  assert.equal((await stored(f, request)).answer?.message, 'Mid-turn');

  const opened = await callControl(binding, {
    kind: 'claim',
    openedPr: true,
    withClaim: claim.references[0],
    input: {
      reference: 'https://github.com/pulsedemon/witch/pull/1',
      summary: 'Opened',
    },
  });

  assert.equal(opened.kind, 'claimed', JSON.stringify(opened));

  assert.ok(
    (await f.registry.claims())
      .find(({ id }) => id === claim.id)
      ?.references.includes('github:pulsedemon/witch#1'),
  );

  gate.open();
  await onChange(b.coordinator.subscribe, () => settled(b), t.signal);
  assert.equal((await stored(f, request)).answer?.message, 'Mid-turn');

  assert.equal(
    (await stored(f, second)).answer?.message,
    'Automatic: Second question',
  );

  await refreshed(b);
  assert.equal(answerTurns(b).length, 1);
  assert.equal((await b.query()).ownClaim?.id, claim.id);
});

test('answers follow native session receipts', async (t) => {
  const { f, a, b, claim } = await owners(t.onTestFinished);
  const first = await ask(a, claim, 'First?');
  const gate = new TurnGate();
  a.a.gate = gate;
  const working = a.coordinator.send('working');
  await gate.entered;
  await answer(b, first, 'First answer');
  await refreshed(a);
  gate.open();
  await working;
  a.a.gate = undefined;
  assert.deepEqual(listed(a.a.inputs.at(-1)!.context), []);
  await a.coordinator.send('next');
  assert.deepEqual(listed(a.a.inputs.at(-1)!.context), [first.id]);
  await a.coordinator.send('again');
  assert.deepEqual(listed(a.a.inputs.at(-1)!.context), []);
  const second = await ask(a, claim, 'Second?');
  await answer(b, second, 'Second answer');
  await refreshed(a);
  a.a.interruptNext = true;
  await a.coordinator.send('interrupted');
  assert.deepEqual(listed(a.a.inputs.at(-1)!.context), [second.id]);
  await a.coordinator.send('resumed');
  assert.deepEqual(listed(a.a.inputs.at(-1)!.context), [second.id]);
  await a.coordinator.send('settled');
  assert.deepEqual(listed(a.a.inputs.at(-1)!.context), []);
  await a.coordinator.selectModel({ agent: 'b', id: 'b-model' });
  await a.coordinator.send('on b');
  assert.deepEqual(listed(a.b.inputs.at(-1)!.context), [first.id, second.id]);
  await a.coordinator.send('again on b');
  assert.deepEqual(listed(a.b.inputs.at(-1)!.context), []);
  await a.coordinator.compact();
  await a.coordinator.send('compacted');
  assert.deepEqual(listed(a.b.inputs.at(-1)!.context), [first.id, second.id]);
  await a.coordinator.send('once');
  assert.deepEqual(listed(a.b.inputs.at(-1)!.context), []);
  const conversation = a.coordinator.snapshot.conversation!.id;
  await a.coordinator.close({ restart: true });
  const restarted = await f.start('A', { conversation });
  await refreshed(restarted);

  assert.equal(
    restarted.coordination.events.peerRequests(conversation).length,
    2,
  );

  await restarted.coordinator.send('restarted');
  assert.deepEqual(listed(restarted.b.inputs.at(-1)!.context), []);
  const native = restarted.b.sessions.at(-1)!;

  native.options.onEvent({
    type: 'info',
    info: { ...native.session.info, id: 'replaced' },
  });

  await restarted.coordinator.send('replaced');

  assert.deepEqual(listed(restarted.b.inputs.at(-1)!.context), [
    first.id,
    second.id,
  ]);
});

test('peer notices stay single across restart', async (t) => {
  const { f, a, b, claim } = await owners(t.onTestFinished);
  const request = await ask(a, claim, 'Once?');
  await answer(b, request, 'Only once');
  const clients = { a, b };

  const ids = {
    a: `peer-answer/${request.id}`,
    b: `peer-request/${request.id}`,
  };

  const rows = async (conversation: string, id: string) =>
    (
      await readFile(
        join(f.store.root, 'conversations', conversation, 'history.jsonl'),
        'utf8',
      )
    )
      .trim()
      .split('\n')
      .filter((line) => (JSON.parse(line) as { id: string }).id === id).length;

  for (const name of ['a', 'b'] as const) {
    let client = clients[name];
    await refreshed(client);
    assert.ok(notice(client, ids[name]));
    const conversation = client.coordinator.snapshot.conversation!.id;
    await client.coordinator.close({ restart: true });
    assert.equal(await rows(conversation, ids[name]), 1);
    client = await f.start(name.toUpperCase(), { conversation });
    await refreshed(client);
    await refreshed(client);

    assert.equal(
      client.coordinator.snapshot.items.filter(({ id }) => id === ids[name])
        .length,
      1,
    );

    await client.coordinator.close({ restart: true });
    assert.equal(await rows(conversation, ids[name]), 1);
  }
});

test('peer notices escape peer text', async (t) => {
  const { a, b, claim } = await owners(
    t.onTestFinished,
    '[x](https://example.com)',
  );

  b.a.peerReply = (requests) =>
    JSON.stringify({
      answers: requests.map(({ id }) => ({
        id,
        message: 'see [y](https://example.com)\nnext',
      })),
    });

  const request = await ask(
    a,
    claim,
    'line one\n  line two [x](https://example.com)',
  );

  await refreshed(b);
  await waitForAnswers(b, t.signal);
  const about = 'about task:\\[x\\](https://example.com)';

  assert.equal(
    notice(b, `peer-request/${request.id}`)!.text,
    `Peer request ${request.id} from session ${request.from} ${about}: line one line two \\[x\\](https://example.com)`,
  );

  await refreshed(a);

  assert.equal(
    notice(a, `peer-answer/${request.id}`)!.text,
    `Answer to peer request ${request.id} from session ${request.to} ${about}: see \\[y\\](https://example.com) next`,
  );
});

test('invalid native answers publish nothing and consume their one automatic attempt', async (t) => {
  const { a, b, claim, f } = await owners(t.onTestFinished);
  b.a.peerReply = () => '{"answers":[]}';
  const request = await ask(a, claim, 'Malformed?');
  await refreshed(b);
  await waitForAnswers(b, t.signal);
  const stored = await f.registry.peerRequests(request.project, request.to);
  assert.ok(stored.find(({ id }) => id === request.id)?.attemptedAt);
  assert.equal(stored.find(({ id }) => id === request.id)?.answer, undefined);

  assert.equal(
    b.coordinator.snapshot.conversation!.sessions.a!.deliveredRevision,
    undefined,
  );

  await refreshed(b);
  assert.equal(answerTurns(b).length, 1);
});

test('an answer whose write runs out of time waiting for the ledger is recorded once the lock frees', async (t) => {
  const { a, b, claim, f, refreshes } = await owners(t.onTestFinished);
  const write = b.coordination.answerPeers.bind(b.coordination);
  let release: (() => Promise<void>) | undefined;

  b.a.peerReply = (requests) =>
    JSON.stringify({
      answers: requests.map(({ id }) => ({ id, message: 'Port 4000' })),
    });

  vi.spyOn(b.coordination, 'answerPeers').mockImplementationOnce(
    async (answers) => {
      release = await holdLedgerUntilDeadline(f.registry, 1000);

      return write(answers);
    },
  );

  const writes = vi.spyOn(b.coordination['registry'], 'answerPeers');
  const request = await ask(a, claim, 'Which port?');

  const held = async () => {
    const { attemptedAt, answer } = await stored(f, request);
    assert.ok(attemptedAt);
    assert.equal(answer, undefined);
    assert.equal(b.coordination.snapshot.error, undefined);
  };

  try {
    await refreshed(b);
    await waitForAnswers(b, t.signal);
    await held();
    // an immediate retry would hold the turn's end for another deadline
    assert.equal(writes.mock.calls.length, 1);

    assert.ok(
      !b.coordinator.snapshot.items.some(
        ({ kind, text }) =>
          kind === 'notice' && text === 'Coordination request expired.',
      ),
    );

    // a retry that also runs out of time keeps the answer queued
    for (const tick of refreshes) tick();

    await b.coordination['writes']['flushing'];
    await held();
  } finally {
    await release?.();
  }

  for (const tick of refreshes) tick();

  await b.coordination['writes']['flushing'];
  assert.equal((await stored(f, request)).answer?.message, 'Port 4000');
  await refreshed(a);
  assert.ok(notice(a, `peer-answer/${request.id}`));
  assert.equal(answerTurns(b).length, 1);
});

test('a queued answer leaves a reply recorded by hand in place', async (t) => {
  const { a, b, claim, f, refreshes } = await owners(t.onTestFinished);

  vi.spyOn(b.coordination['registry'], 'answerPeers').mockRejectedValueOnce(
    new DeadlineExpired(),
  );

  const request = await ask(a, claim, 'Which port?');
  await refreshed(b);
  await waitForAnswers(b, t.signal);
  await answer(b, request, 'Manual');

  for (const tick of refreshes) tick();

  await b.coordination['operations'];
  assert.equal((await stored(f, request)).answer?.message, 'Manual');
  assert.equal(b.coordination['writes']['queued'].length, 0);
  assert.equal(b.coordination.snapshot.error, undefined);
});

test('an answer write that fails for another reason fails the turn and queues nothing', async (t) => {
  const { a, b, claim, f, refreshes } = await owners(t.onTestFinished);

  vi.spyOn(b.coordination['registry'], 'answerPeers').mockRejectedValueOnce(
    new Error('disk full'),
  );

  const request = await ask(a, claim, 'Which port?');
  await refreshed(b);
  await waitForAnswers(b, t.signal);

  assert.ok(
    b.coordinator.snapshot.items.some(
      ({ kind, text }) => kind === 'notice' && text === 'disk full',
    ),
  );

  for (const tick of refreshes) tick();

  await b.coordination['operations'];
  assert.equal((await stored(f, request)).answer, undefined);
});

test('a queued answer whose last write fails at close fails the close', async (t) => {
  const { a, b, claim, f } = await owners(t.onTestFinished);

  vi.spyOn(b.coordination['registry'], 'answerPeers')
    .mockRejectedValueOnce(new DeadlineExpired())
    .mockRejectedValueOnce(new Error('disk full'));

  const request = await ask(a, claim, 'Which port?');
  await refreshed(b);
  await waitForAnswers(b, t.signal);
  await assert.rejects(b.coordinator.close(), /disk full/);
  assert.equal((await stored(f, request)).answer, undefined);
});

test('a queued answer still held by a busy ledger at close is recorded by the next Witch to start', async (t) => {
  const { a, b, claim, f } = await owners(t.onTestFinished);
  const write = b.coordination.answerPeers.bind(b.coordination);
  let release: (() => Promise<void>) | undefined;

  b.a.peerReply = (requests) =>
    JSON.stringify({
      answers: requests.map(({ id }) => ({ id, message: 'Port 4000' })),
    });

  vi.spyOn(b.coordination, 'answerPeers').mockImplementationOnce(
    async (answers) => {
      release = await holdLedgerUntilDeadline(f.registry, 1000);

      return write(answers);
    },
  );

  const request = await ask(a, claim, 'Which port?');

  try {
    await refreshRequests(b.coordination);
    await waitForAnswers(b, t.signal);
    // the claim release also waits on the held ledger
    await assert.rejects(b.coordinator.close(), DeadlineExpired);
    assert.equal((await stored(f, request)).answer, undefined);
  } finally {
    await release?.();
  }

  const c = await f.start('C');
  await c.coordination['writes']['flushing'];
  assert.equal((await stored(f, request)).answer?.message, 'Port 4000');
});

test('a queued answer whose write fails during /clear is recorded on a later tick', async (t) => {
  const { a, b, claim, f, refreshes } = await owners(t.onTestFinished);

  vi.spyOn(b.coordination['registry'], 'answerPeers')
    .mockRejectedValueOnce(new DeadlineExpired())
    .mockRejectedValueOnce(new Error('disk full'));

  const request = await ask(a, claim, 'Which port?');
  await refreshed(b);
  await waitForAnswers(b, t.signal);
  await b.coordinator.clear();
  assert.equal((await stored(f, request)).answer, undefined);

  for (const tick of refreshes) tick();

  await b.coordination['writes']['flushing'];
  assert.ok((await stored(f, request)).answer);
});

test('a failed turn cleanup still removes the request file', async (t) => {
  const { a, b, claim } = await owners(t.onTestFinished);

  vi.spyOn(b.coordination, 'endTurn').mockRejectedValueOnce(
    new Error('Turn cleanup failed'),
  );

  await ask(a, claim, 'Cleanup?');
  await refreshed(b);

  await onChange(
    b.coordinator.subscribe,
    () =>
      b.coordinator.snapshot.error === 'Turn cleanup failed' &&
      !b.coordinator.snapshot.answering,
    t.signal,
  );

  await assert.rejects(access(answerTurns(b)[0]!.answer!.requestFile), {
    code: 'ENOENT',
  });
});

function failNextLockClose(client: Client) {
  const registry = client.coordination['registry'] as unknown as {
    lock(deadline: number): Promise<FileHandle>;
  };

  const lock = registry.lock.bind(registry);

  vi.spyOn(registry, 'lock').mockImplementationOnce(async (deadline) => {
    const handle = await lock(deadline);
    const close = handle.close.bind(handle);

    vi.spyOn(handle, 'close').mockImplementationOnce(async () => {
      await close();

      throw new Error('Peer lock close failed');
    });

    return handle;
  });
}

for (const write of ['admission', 'answer'])
  test(`a committed ${write} reports a lock close failure and completes the turn once`, async (t) => {
    const { f, a, b, claim } = await owners(t.onTestFinished);
    const request = await ask(a, claim, 'Still there?');
    const errors = new Set<string>();
    const turn = vi.spyOn(b.coordinator['turns'], 'run');

    t.onTestFinished(
      b.coordination.subscribe(() => {
        const { error } = b.coordination.snapshot;

        if (error) errors.add(error);
      }),
    );

    if (write === 'admission') failNextLockClose(b);
    else {
      const registry = b.coordination['registry'];
      const reply = registry.answerPeers.bind(registry);

      vi.spyOn(registry, 'answerPeers').mockImplementationOnce((...args) => {
        failNextLockClose(b);

        return reply(...args);
      });
    }

    await refreshRequests(b.coordination);
    await b.coordinator['delivery'].drained;
    const saved = await stored(f, request);
    assert.ok(errors.has('Peer lock close failed'));
    assert.equal((await turn.mock.results[0]?.value)?.status, 'completed');
    assert.ok(saved.attemptedAt);
    assert.equal(saved.answer?.message, 'Done.');

    if (write === 'answer') {
      assert.equal(b.coordination.snapshot.error, 'Peer lock close failed');
      await refreshRequests(b.coordination);
      assert.equal(b.coordination.snapshot.error, 'Peer lock close failed');
    }

    await refreshed(b);
    await b.coordinator['delivery'].drained;
    assert.equal(b.coordination.snapshot.error, undefined);
    assert.equal(answerTurns(b).length, 1);
  });

test('quiescing after admission preserves the lock close error', async (t) => {
  const { f, a, b, claim } = await owners(t.onTestFinished);
  const request = await ask(a, claim, 'Still there?');
  let quiescing: Promise<() => void> | undefined;

  t.onTestFinished(
    b.coordination.subscribe(() => {
      if (b.coordination.snapshot.error === 'Peer lock close failed')
        quiescing ??= b.coordination.quiesce();
    }),
  );

  failNextLockClose(b);
  await refreshRequests(b.coordination);
  await b.coordinator['delivery'].drained;
  assert.ok(quiescing);
  await quiescing;
  assert.equal(b.coordination.snapshot.error, 'Peer lock close failed');
  const saved = await stored(f, request);
  assert.ok(saved.attemptedAt);
  assert.equal(saved.answer, undefined);
  assert.deepEqual(answerTurns(b), []);
});

test('a failed admission clears and retries', async (t) => {
  const { f, a, b, claim } = await owners(t.onTestFinished);

  const attempts = vi
    .spyOn(CoordinationStore.prototype, 'attemptPeerRequests')
    .mockRejectedValueOnce(new Error('Peer requests unreadable'));

  // a refresh during the failed drain is dropped, but any coordination publish after it retries at once and clears the
  // error, so the failure is caught as it's published rather than polled for
  let failed = false;

  b.coordination.subscribe(() => {
    failed ||= (b.coordination.snapshot.error ?? '').includes(
      'Peer requests unreadable',
    );
  });

  const request = await ask(a, claim, 'Retry?');
  await refreshed(b);
  await onChange(b.coordinator.subscribe, () => failed && settled(b), t.signal);
  await refreshed(b);
  await waitForAnswers(b, t.signal);
  assert.equal(attempts.mock.calls.length, 2);
  assert.equal(b.coordination.snapshot.error, undefined);
  assert.ok((await stored(f, request)).attemptedAt);
});

test('a failed peer request read reports and clears', async (t) => {
  const { a, b, claim } = await owners(t.onTestFinished);
  const owner = b.coordinator.snapshot.conversation!.id;
  const read = CoordinationStore.prototype.peerRequests;
  let failing = true;

  vi.spyOn(CoordinationStore.prototype, 'peerRequests').mockImplementation(
    function (this: CoordinationStore, project, conversation) {
      if (!failing || conversation !== owner)
        return read.call(this, project, conversation);

      failing = false;

      return Promise.reject(new Error('Peer requests unreadable'));
    },
  );

  await ask(a, claim, 'Readable?');
  await refreshed(b);
  assert.match(b.coordination.snapshot.error ?? '', /Peer requests unreadable/);
  assert.deepEqual(answerTurns(b), []);
  await refreshed(b);
  await waitForAnswers(b, t.signal);
  assert.equal(b.coordination.snapshot.error, undefined);
});

test('a failed merge read leaves peer requests flowing', async (t) => {
  const { a, b, claim } = await owners(t.onTestFinished);
  const owner = b.coordinator.snapshot.conversation!.id;
  const read = CoordinationStore.prototype.mergeEvents;

  vi.spyOn(CoordinationStore.prototype, 'mergeEvents').mockImplementation(
    function (this: CoordinationStore, project, conversation) {
      return conversation === owner
        ? Promise.reject(new Error('Merge events unreadable'))
        : read.call(this, project, conversation);
    },
  );

  const request = await ask(a, claim, 'Despite merges?');
  await refreshed(b);
  assert.match(b.coordination.snapshot.error ?? '', /Merge events unreadable/);
  await waitForAnswers(b, t.signal);
  assert.ok(notice(b, `peer-request/${request.id}`));
});

test('a failed peer request read leaves merge events flowing', async (t) => {
  const { a, b } = await owners(t.onTestFinished);
  const owner = b.coordinator.snapshot.conversation!.id;
  const read = CoordinationStore.prototype.peerRequests;

  vi.spyOn(CoordinationStore.prototype, 'peerRequests').mockImplementation(
    function (this: CoordinationStore, project, conversation) {
      return conversation === owner
        ? Promise.reject(new Error('Peer requests unreadable'))
        : read.call(this, project, conversation);
    },
  );

  const { project } = await a.coordinator.memory.scopePaths(
    a.coordinator.snapshot.conversation!.cwd,
  );

  a.coordination.updateRepository(
    repositoryRead({
      branch: merged.branch,
      pullRequest: merged,
      pullRequestProject: project,
    }),
  );

  await a.coordination.events.publishMerges();
  await refreshed(b);
  assert.equal(b.coordination.events.mergeEvents(owner).length, 1);
  assert.match(b.coordination.snapshot.error ?? '', /Peer requests unreadable/);
});

test("an answer turn keeps a user turn's completion notice on time", async (t) => {
  const { a, b, claim } = await owners(t.onTestFinished);

  const schedule = await NotificationSchedule.open(
    join(await scratch('witch-peer-notify-'), 'notifications'),
  );

  const output: string[] = [];

  const stop = watchTerminal(
    b.coordinator,
    b.coordination,
    (data) => {
      output.push(data);
    },
    schedule,
  );

  t.onTestFinished(stop);
  const user = new TurnGate();
  b.a.gate = user;
  const working = b.coordinator.send('user work');
  await user.entered;
  await ask(a, claim, 'Meanwhile?');
  await refreshed(b);
  const answering = new TurnGate();
  b.a.gate = answering;
  t.onTestFinished(() => answering.open());
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'hrtime'] });

  t.onTestFinished(() => {
    vi.useRealTimers();
  });

  // a recent alert defers the next one past the answer turn's start
  await schedule.attempt(
    () => 'earlier alert',
    () => {},
  );

  const attempts = vi.spyOn(schedule, 'attempt');
  user.open();
  await answering.entered;
  const retry = await attempts.mock.results[0]?.value;
  assert.ok(retry && retry > 0);
  assert.ok(!output.some((data) => data.includes('Turn complete')));
  vi.advanceTimersByTime(retry);
  await attempts.mock.results[1]?.value;
  assert.ok(output.some((data) => data.includes('Turn complete')));
  assert.equal(b.coordinator.snapshot.answering, true);
  answering.open();
  await working;
});

async function nativeOwner(
  register: RegisterCleanup,
  name: 'claude' | 'codex',
) {
  pauseDiscovery(vi.spyOn);
  const f = await unitCoordinationFixture(orderedCleanup(register));
  const source = await f.start('A');
  const cwd = join(f.root, 'B');

  const executable = fileURLToPath(
    new URL(`../../fixtures/${name}.mjs`, import.meta.url),
  );

  const launch = (signal?: AbortSignal) =>
    spawn(process.execPath, [executable], { cwd, stdio: 'pipe', signal });

  const adapter =
    name === 'codex'
      ? new CodexAdapter(
          (_, __, signal) => launch(signal),
          unreportedContextCatalog,
        )
      : new ClaudeAdapter((options) => {
          if (options.args.includes('--tools=Read,Grep,Glob'))
            return spawn(process.execPath, [executable, 'peer-answer'], {
              cwd,
              stdio: 'pipe',
              signal: options.signal,
            });

          return launch(options.signal);
        });

  if (adapter instanceof ClaudeAdapter) stubClaudeSideQueries(adapter);

  const owner = await f.start('B', {}, [{ adapter, executable }]);
  const accepted = new Set<string>();

  register(
    owner.coordinator.subscribe(() => {
      for (const request of owner.coordinator.snapshot.requests) {
        if (accepted.has(request.id)) continue;

        accepted.add(request.id);
        void owner.coordinator.respond(request.id, { decision: 'accept' });
      }
    }),
  );

  const claim = await claimed(owner, 'native-work');

  const answerTurn = async (signal: AbortSignal) => {
    const request = await ask(source, claim, `Native? ${secret}`);
    await refreshed(owner);

    await onChange(
      owner.coordinator.subscribe,
      () =>
        owner.coordinator.snapshot.items.some(({ text }) =>
          text.startsWith('Witch started a turn to answer'),
        ) && settled(owner),
      signal,
    );

    assert.equal(owner.coordinator.snapshot.error, undefined);

    return request;
  };

  return { owner, cwd, answerTurn };
}

test("Claude answer turns are labeled as Witch's", async (t) => {
  const { owner, cwd, answerTurn } = await nativeOwner(
    t.onTestFinished,
    'claude',
  );

  const content = async () =>
    JSON.parse(await readFile(join(cwd, 'content.json'), 'utf8')) as string;

  await testWait(owner.coordinator.send('user turn'), 'user turn', 10_000);
  const user = await typedSend(cwd);
  assert.match(user.context, /Delegate work only through Witch/);
  assert.equal(user.prompt, 'user turn');
  const request = await answerTurn(t.signal);
  const input = await content();
  assert.ok(input.endsWith(`Witch request:\n${answerInstruction}`));
  assert.ok(input.includes(request.id));

  for (const absent of [
    'User request:',
    'Delegate work only through Witch',
    secret,
  ])
    assert.ok(!input.includes(absent), absent);
});

test('Codex answer turns keep peer text out of native input', async (t) => {
  const { cwd, answerTurn } = await nativeOwner(t.onTestFinished, 'codex');
  const request = await answerTurn(t.signal);

  const injection = JSON.parse(
    await readFile(join(cwd, 'context.json'), 'utf8'),
  ) as { items: { content: { text: string }[] }[] };

  const context = injection.items
    .flatMap(({ content }) => content.map(({ text }) => text))
    .join('\n');

  assert.ok(context.includes(request.id));
  assert.ok(!context.includes(secret));

  const start = JSON.parse(
    await readFile(join(cwd, 'prompt.json'), 'utf8'),
  ) as { params: { input: { text: string }[] } };

  assert.deepEqual(
    start.params.input.map(({ text }) => text),
    [answerInstruction],
  );
});
