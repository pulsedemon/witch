import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { chmod, readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test, vi } from 'vitest';
import type {
  SelectionScope,
  SelectionState,
  TaskClaim,
} from '../../src/core/coordination/coordination-state.js';
import { CoordinationStore } from '../../src/persistence/coordination.js';
import { ClaimConflict } from '../../src/persistence/claim-ledger.js';
import { identifyProcess } from '../../src/persistence/process.js';
import type { Ranking } from '../../src/persistence/ranking.js';
import { StateStore } from '../../src/persistence/store.js';
import { record } from '../fixtures/store.js';
import { scratch } from '../fixtures/scratch.js';
import { orderedCleanup } from '../fixtures/cleanup.js';
import type { RegisterCleanup } from '../fixtures/cleanup.js';

const verify = async () => {};
// past the 60 s test timeout, so a store call under load fails at the timeout rather than on its own deadline
const span = 120_000;
const deadline = () => Date.now() + span;

const input = (number: number) => ({
  reference: `https://github.com/acme/queue/issues/${number}`,
  summary: `Issue ${number}`,
});

const url = (number: number) => input(number).reference;

const stored = async (file: string) =>
  JSON.parse(await readFile(file, 'utf8')) as { rankings?: Ranking[] };

/** the rankings `file` holds for `project`, of which a ledger keeps at most one. */
const saved = async (file: string, project = 'project-p') =>
  ((await stored(file)).rankings ?? []).filter(
    (ranking) => ranking.project === project,
  );

async function fixture(register: RegisterCleanup) {
  const root = await scratch('witch-selection-');
  const store = await CoordinationStore.open(await StateStore.open(root));
  const identity = (await identifyProcess(process.pid))!;

  const scope = async (conversation: string, project = 'project-p') => {
    const value = {
      owner: { conversation, project },
      activation: randomUUID(),
      turn: randomUUID(),
    };

    const release = await store.holdActivation(value.activation);
    register(release);

    return value;
  };

  return {
    store,
    root,
    identity,
    scope,
    file: join(root, 'coordination', 'claims.json'),
    begin: (scope: SelectionScope) =>
      store.beginSelection(scope, deadline(), verify),
    recommend: (
      scope: SelectionScope,
      id: string,
      number: number,
      runnersUp?: string[],
    ) =>
      store.recommend(
        scope,
        id,
        input(number),
        identity,
        deadline(),
        verify,
        runnersUp,
      ),
    claim: (scope: SelectionScope, number: number) =>
      store.claim(scope.owner, input(number), identity, deadline(), verify),
  };
}

function contender(
  register: RegisterCleanup,
  root: string,
  name: string,
  signal: AbortSignal,
) {
  const child = fork(
    new URL('../fixtures/task-selector.mts', import.meta.url),
    [root, name, String(span)],
    {
      cwd: root,
      execArgv: ['--import', import.meta.resolve('tsx')],
      env: { ...process.env, NODE_TEST_CONTEXT: undefined },
      stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
    },
  );

  const exited = once(child, 'exit');

  register(async () => {
    if (child.exitCode === null && child.signalCode === null)
      child.kill('SIGKILL');

    await exited;
  });

  /** the child's next message, failing at once if the child exits first. */
  const reply = (what: string) =>
    Promise.race([
      once(child, 'message', { signal }),
      exited.then(([code, killed]) => {
        throw new Error(`${what}: the selector exited with ${code ?? killed}`);
      }),
    ]);

  const ready = reply('selector ready');
  void ready.catch(() => {});

  return {
    ready,
    async call(kind: string, issue?: number) {
      const response = reply('selector response');
      child.send({ kind, issue });

      const [message] = (await response) as [
        { value?: SelectionState | TaskClaim; error?: string },
      ];

      assert.equal(message.error, undefined);

      return message.value!;
    },
    async stop() {
      child.kill('SIGKILL');
      await exited;
    },
  };
}

test('three processes advance in enqueue order and reserve distinct tasks', async (t) => {
  const cleanup = orderedCleanup(t.onTestFinished);
  const f = await fixture(cleanup);
  const a = contender(cleanup, f.root, 'A', t.signal);
  const b = contender(cleanup, f.root, 'B', t.signal);
  const c = contender(cleanup, f.root, 'C', t.signal);
  await Promise.all([a.ready, b.ready, c.ready]);

  const states = [
    await a.call('begin'),
    await b.call('begin'),
    await c.call('begin'),
  ] as SelectionState[];

  assert.deepEqual(
    states.map((state) => state.position),
    [1, 2, 3],
  );

  assert.deepEqual(await a.call('begin'), states[0]);

  for (const [client, position] of [
    [b, 2],
    [c, 3],
    [c, 3],
    [b, 2],
  ] as const)
    assert.equal(
      ((await client.call('status')) as SelectionState).position,
      position,
    );

  const first = await a.call('recommend', 17);
  assert.deepEqual(await a.call('recommend', 17), first);
  assert.equal(((await b.call('status')) as SelectionState).position, 1);
  await b.call('recommend', 18);
  assert.equal(((await c.call('status')) as SelectionState).position, 1);
  await c.call('recommend', 19);
  const state = await f.store.state();

  assert.deepEqual(
    state.claims.map((claim) => claim.references),
    [
      ['github:acme/queue#17'],
      ['github:acme/queue#18'],
      ['github:acme/queue#19'],
    ],
  );

  assert.deepEqual(
    state.claims.map((claim) => claim.owner.conversation),
    ['A', 'B', 'C'],
  );

  assert.deepEqual(state.selections, []);
});

test('a dead head advances the next process while other live claims remain', async (t) => {
  const cleanup = orderedCleanup(t.onTestFinished);
  const f = await fixture(cleanup);
  const a = contender(cleanup, f.root, 'A', t.signal);
  const b = contender(cleanup, f.root, 'B', t.signal);
  await Promise.all([a.ready, b.ready]);
  await a.call('begin');
  assert.equal(((await b.call('begin')) as SelectionState).position, 2);

  const active = await f.store.claim(
    { conversation: 'other-live', project: 'project-p' },
    input(90),
    f.identity,
    deadline(),
    verify,
  );

  await a.stop();
  assert.equal(((await b.call('status')) as SelectionState).position, 1);
  assert.deepEqual(await f.store.claims(), [active]);
});

test('a crashed active owner releases its task while another process keeps its claim', async (t) => {
  const cleanup = orderedCleanup(t.onTestFinished);
  const f = await fixture(cleanup);

  const a = contender(cleanup, f.root, 'A', t.signal),
    b = contender(cleanup, f.root, 'B', t.signal);

  await Promise.all([a.ready, b.ready]);
  await a.call('claim', 90);
  const live = await b.call('claim', 91);
  assert.equal((await f.store.claims()).length, 2);
  await a.stop();
  assert.deepEqual(await f.store.claims(), [live]);
  const next = await f.scope('C');
  await f.claim(next, 90);

  assert.deepEqual(
    (await f.store.claims()).map((claim) => claim.references[0]),
    ['github:acme/queue#91', 'github:acme/queue#90'],
  );
});

test('non-head and alias-conflicting recommendations preserve every byte and ticket', async (t) => {
  const cleanup = orderedCleanup(t.onTestFinished);
  const f = await fixture(cleanup);

  const a = await f.scope('A'),
    b = await f.scope('B');

  const first = await f.begin(a),
    second = await f.begin(b);

  await f.store.claim(
    { conversation: 'other', project: 'project-q' },
    input(18),
    f.identity,
    deadline(),
    verify,
  );

  const before = await readFile(f.file, 'utf8');
  await assert.rejects(f.recommend(b, second.ticket.id, 17), /first position/);

  await assert.rejects(
    f.store.recommend(
      a,
      first.ticket.id,
      { ...input(17), aliases: [input(18).reference] },
      f.identity,
      deadline(),
      verify,
    ),
    ClaimConflict,
  );

  assert.equal(await readFile(f.file, 'utf8'), before);

  assert.deepEqual(
    (await f.store.state()).selections.map((ticket) => ticket.id),
    [first.ticket.id, second.ticket.id],
  );
});

test('separate projects choose independently and recommendation retries cannot revise ownership', async (t) => {
  const cleanup = orderedCleanup(t.onTestFinished);
  const f = await fixture(cleanup);

  const a = await f.scope('A'),
    b = await f.scope('B', 'project-q');

  await f.begin(a);
  const second = await f.begin(b);
  assert.equal(second.position, 1);
  const recommended = await f.recommend(b, second.ticket.id, 18);
  const before = await readFile(f.file, 'utf8');
  assert.deepEqual(await f.recommend(b, second.ticket.id, 18), recommended);
  await assert.rejects(f.recommend(b, second.ticket.id, 19), /does not match/);
  await assert.rejects(f.recommend(a, second.ticket.id, 18), /does not match/);

  await assert.rejects(
    f.store.recommend(
      b,
      second.ticket.id,
      input(18),
      { ...f.identity, started: 'other incarnation' },
      deadline(),
      verify,
    ),
    /does not match/,
  );

  assert.equal(await readFile(f.file, 'utf8'), before);
});

test('owner, activation and turn fence status, recommendation and cancellation', async (t) => {
  const cleanup = orderedCleanup(t.onTestFinished);
  const f = await fixture(cleanup);
  const a = await f.scope('A');
  const first = await f.begin(a);
  const before = await readFile(f.file, 'utf8');

  for (const wrong of [
    { ...a, owner: { ...a.owner, conversation: 'B' } },
    { ...a, owner: { ...a.owner, project: 'other' } },
    { ...a, activation: randomUUID() },
    { ...a, turn: randomUUID() },
  ]) {
    await assert.rejects(
      f.store.selection(wrong, first.ticket.id, deadline(), verify),
      /no longer current/,
    );

    await assert.rejects(
      f.recommend(wrong, first.ticket.id, 17),
      /no longer current/,
    );

    await assert.rejects(
      f.store.cancelSelection(wrong, first.ticket.id, deadline(), verify),
      /no longer current/,
    );
  }

  assert.equal(await readFile(f.file, 'utf8'), before);
  await f.store.cancelSelection(a, first.ticket.id, deadline(), verify);
  const next = await f.begin(a);
  await f.store.cancelSelection(a, first.ticket.id, deadline(), verify);
  assert.deepEqual((await f.store.state()).selections, [next.ticket]);
  await f.store.cancelSelection(a, undefined, deadline(), verify);
  const later = { ...a, turn: randomUUID() };
  const newest = await f.begin(later);
  await f.store.cancelSelection(a, undefined, deadline(), verify);
  assert.deepEqual((await f.store.state()).selections, [newest.ticket]);

  await assert.rejects(
    f.store.selection(a, first.ticket.id, deadline(), verify),
    /no longer current/,
  );
});

test('promotion keeps identity and aliases while different work replaces a suggestion', async (t) => {
  const cleanup = orderedCleanup(t.onTestFinished);
  const f = await fixture(cleanup);
  const a = await f.scope('A');
  const first = await f.begin(a);

  const suggestion = await f.store.recommend(
    a,
    first.ticket.id,
    { ...input(17), aliases: ['task:chosen'] },
    f.identity,
    deadline(),
    verify,
  );

  const promoted = await f.claim(a, 17);
  assert.equal(promoted.id, suggestion.id);

  assert.deepEqual(promoted.references, [
    'github:acme/queue#17',
    'task:project-p:chosen',
  ]);

  assert.equal(promoted.suggestion, undefined);
  await f.store.releaseConversation(a.owner, f.identity, deadline(), verify);
  assert.deepEqual(await f.store.claims(), []);
  const second = await f.begin(a);
  const old = await f.recommend(a, second.ticket.id, 18);
  const replacement = await f.claim(a, 19);
  assert.notEqual(replacement.id, old.id);
  assert.deepEqual(await f.store.claims(), [replacement]);
  assert.equal(replacement.suggestion, undefined);
});

test('failed replacement preserves a suggestion and reselect releases it at the tail', async (t) => {
  const cleanup = orderedCleanup(t.onTestFinished);
  const f = await fixture(cleanup);

  const a = await f.scope('A'),
    b = await f.scope('B');

  const first = await f.begin(a);
  const suggestion = await f.recommend(a, first.ticket.id, 17);
  const second = await f.begin(b);

  await f.store.claim(
    { conversation: 'other', project: 'project-p' },
    input(18),
    f.identity,
    deadline(),
    verify,
  );

  const before = await readFile(f.file, 'utf8');
  await assert.rejects(f.claim(a, 18), ClaimConflict);
  assert.equal(await readFile(f.file, 'utf8'), before);
  assert.equal((await f.begin(a)).position, 2);

  assert.ok(
    !(await f.store.claims()).some((claim) => claim.id === suggestion.id),
  );

  assert.equal(
    (await f.store.selection(b, second.ticket.id, deadline(), verify)).position,
    1,
  );
});

test('only a successful direct claim removes its selection', async (t) => {
  const cleanup = orderedCleanup(t.onTestFinished);
  const f = await fixture(cleanup);

  const a = await f.scope('A'),
    b = await f.scope('B');

  const first = await f.begin(a);
  await f.claim(b, 18);
  await assert.rejects(f.claim(a, 18), ClaimConflict);
  assert.deepEqual((await f.store.state()).selections, [first.ticket]);
  const claim = await f.claim(a, 17);
  assert.equal(claim.suggestion, undefined);
  assert.deepEqual((await f.store.state()).selections, []);
});

for (const active of [false, true])
  test(`a ${active ? 'claim' : 'suggestion'} survives activation loss but not a different process incarnation`, async (t) => {
    const cleanup = orderedCleanup(t.onTestFinished);
    const f = await fixture(cleanup);

    const a = {
      owner: { conversation: 'A', project: 'project-p' },
      activation: randomUUID(),
      turn: randomUUID(),
    };

    const release = await f.store.holdActivation(a.activation);
    cleanup(release);
    const first = await f.begin(a);
    const reserved = await f.recommend(a, first.ticket.id, 17);
    const suggestion = active ? await f.claim(a, 17) : reserved;
    await release();
    assert.deepEqual(await f.store.claims(), [suggestion]);

    await f.store.releaseConversation(
      a.owner,
      { ...f.identity, started: 'wrong' },
      deadline(),
      verify,
    );

    assert.deepEqual(await f.store.claims(), [suggestion]);

    await f.store.releaseConversation(
      { ...a.owner, project: 'wrong' },
      f.identity,
      deadline(),
      verify,
    );

    assert.deepEqual(await f.store.claims(), [suggestion]);
    const bytes = JSON.parse(await readFile(f.file, 'utf8'));
    bytes.claims[0].process.started = 'previous incarnation';
    await writeFile(f.file, JSON.stringify(bytes));
    const before = await readFile(f.file, 'utf8');
    assert.deepEqual(await f.store.claims(), []);
    assert.equal(await readFile(f.file, 'utf8'), before);
    await f.claim(a, 18);

    assert.deepEqual(
      (await f.store.claims()).map((claim) => claim.references),
      [['github:acme/queue#18']],
    );
  });

test('deadline and unknown activation failures preserve the ledger', async (t) => {
  const cleanup = orderedCleanup(t.onTestFinished);
  const f = await fixture(cleanup);
  const a = await f.scope('A');
  const first = await f.begin(a);
  const before = await readFile(f.file, 'utf8');
  const expires = Date.now() + 1000;

  await assert.rejects(
    f.store.recommend(
      a,
      first.ticket.id,
      input(17),
      f.identity,
      expires,
      async () => {
        vi.spyOn(Date, 'now').mockImplementation(() => expires);
      },
    ),
    /expired/,
  );

  vi.restoreAllMocks();
  assert.equal(await readFile(f.file, 'utf8'), before);
  const lock = join(f.root, 'coordination', 'sessions', `${a.activation}.lock`);
  await chmod(lock, 0o000);

  try {
    await assert.rejects(f.store.state(), /EACCES/);
    await assert.rejects(f.recommend(a, first.ticket.id, 17), /EACCES/);
    assert.equal(await readFile(f.file, 'utf8'), before);
  } finally {
    await chmod(lock, 0o600);
  }
});

test('version one migrates only on a change and unsupported ledgers stay untouched', async (t) => {
  const cleanup = orderedCleanup(t.onTestFinished);
  const f = await fixture(cleanup);
  const conversations = await StateStore.open(f.root);
  const opened = await conversations.create(record('old', f.root));
  cleanup(() => opened.close());

  const old = {
    id: randomUUID(),
    owner: { conversation: 'old', project: 'project-p' },
    references: ['github:acme/queue#90'],
    summary: 'Existing work',
    createdAt: 1,
  };

  const original = JSON.stringify({ version: 1, claims: [old] });
  await writeFile(f.file, original);
  assert.deepEqual(await f.store.state(), { claims: [old], selections: [] });
  assert.equal(await readFile(f.file, 'utf8'), original);
  const a = await f.scope('A');
  const lock = join(f.root, 'conversations', 'old', 'lock');
  await chmod(lock, 0o000);

  try {
    await assert.rejects(f.store.state(), /EACCES/);
    await assert.rejects(f.begin(a), /EACCES/);
    assert.equal(await readFile(f.file, 'utf8'), original);
  } finally {
    await chmod(lock, 0o600);
  }

  await f.begin(a);
  const migrated = JSON.parse(await readFile(f.file, 'utf8'));
  assert.equal(migrated.version, 2);
  assert.deepEqual(migrated.claims, [old]);
  await opened.close();
  await writeFile(f.file, original);
  assert.deepEqual(await f.store.claims(), []);
  assert.equal(await readFile(f.file, 'utf8'), original);
  await f.claim(a, 90);

  assert.deepEqual(
    (await f.store.claims()).map((claim) => claim.owner),
    [a.owner],
  );

  for (const invalid of [
    '{"version":3,"claims":[],"selections":[]}',
    '{"version":2,"claims":[],"selections":[{}]}',
    '{',
  ]) {
    await writeFile(f.file, invalid);
    await assert.rejects(f.begin(a));
    assert.equal(await readFile(f.file, 'utf8'), invalid);
  }
});

const pr = {
  reference: 'https://github.com/acme/queue/pull/5',
  summary: 'Open pull request',
};

const prKey = 'github:acme/queue#5';
const issueKey = (number: number) => `github:acme/queue#${number}`;

/** `a` holds an active claim on pull request 5. */
async function holding(register: RegisterCleanup) {
  const f = await fixture(register);
  const a = await f.scope('A');

  const active = await f.store.claim(
    a.owner,
    pr,
    f.identity,
    deadline(),
    verify,
  );

  return { f, a, active };
}

test('an active claim waits in the queue, reserves a recommendation and promotes it into the same claim', async (t) => {
  const { f, a, active } = await holding(orderedCleanup(t.onTestFinished));
  const b = await f.scope('B');
  const c = await f.scope('C');
  const ahead = await f.begin(b);
  const mine = await f.begin(a);
  assert.equal(mine.position, 2);
  await f.store.cancelSelection(b, ahead.ticket.id, deadline(), verify);

  assert.equal(
    (await f.store.selection(a, mine.ticket.id, deadline(), verify)).position,
    1,
  );

  const suggestion = await f.recommend(a, mine.ticket.id, 17);
  const next = await f.begin(b);
  assert.equal(next.position, 1);
  assert.notEqual(suggestion.id, active.id);
  assert.deepEqual((await f.store.state()).claims, [active, suggestion]);

  for (const reference of [pr.reference, input(17).reference])
    await assert.rejects(
      f.store.claim(
        c.owner,
        { reference, summary: 'taken' },
        f.identity,
        deadline(),
        verify,
      ),
      ClaimConflict,
    );

  const promoted = await f.store.claim(
    a.owner,
    { ...input(17), summary: 'Pull request and issue 17' },
    f.identity,
    deadline(),
    verify,
  );

  assert.equal(promoted.id, active.id);
  assert.deepEqual(promoted.owner, active.owner);
  assert.equal(promoted.createdAt, active.createdAt);
  assert.deepEqual(promoted.references, [prKey, issueKey(17)]);
  assert.equal(promoted.summary, 'Pull request and issue 17');
  assert.equal(promoted.suggestion, undefined);
  assert.deepEqual((await f.store.state()).claims, [promoted]);
  assert.deepEqual((await f.store.state()).selections, [next.ticket]);
});

test('reselecting, claiming named work and releasing replace or cancel the suggestion without touching the active claim', async (t) => {
  const { f, a, active } = await holding(orderedCleanup(t.onTestFinished));
  const first = await f.begin(a);
  const old = await f.recommend(a, first.ticket.id, 17);
  const second = await f.begin(a);
  assert.deepEqual((await f.store.state()).claims, [active]);
  const again = await f.recommend(a, second.ticket.id, 18);
  assert.notEqual(again.id, old.id);

  const side = await f.store.claim(
    a.owner,
    {
      reference: 'task:side',
      aliases: [pr.reference],
      summary: 'Side work',
    },
    f.identity,
    deadline(),
    verify,
    undefined,
    true,
  );

  assert.equal(side.id, active.id);
  assert.deepEqual(side.references, [prKey, 'task:project-p:side']);
  assert.deepEqual((await f.store.state()).claims, [side]);
  const third = await f.begin(a);
  const last = await f.recommend(a, third.ticket.id, 19);
  await f.store.release(a.owner, last.id, deadline(), verify);
  assert.deepEqual((await f.store.state()).claims, [side]);
});

test("a recommendation naming the conversation's own active reference is refused", async (t) => {
  const { f, a } = await holding(orderedCleanup(t.onTestFinished));
  const selection = await f.begin(a);
  const before = await readFile(f.file, 'utf8');

  await assert.rejects(
    f.store.recommend(
      a,
      selection.ticket.id,
      { reference: pr.reference, summary: 'again' },
      f.identity,
      deadline(),
      verify,
    ),
    /already holds this task/,
  );

  assert.equal(await readFile(f.file, 'utf8'), before);
});

test('a claim that overlaps only the active claim keeps the suggestion and the selection ticket', async (t) => {
  const { f, a } = await holding(orderedCleanup(t.onTestFinished));
  const first = await f.begin(a);
  const suggestion = await f.recommend(a, first.ticket.id, 17);

  const refreshed = await f.store.claim(
    a.owner,
    { ...pr, summary: 'Refreshed' },
    f.identity,
    deadline(),
    verify,
  );

  assert.equal(refreshed.summary, 'Refreshed');
  assert.deepEqual((await f.store.state()).claims, [refreshed, suggestion]);
  const ticket = (await f.begin(a)).ticket;

  await f.store.claim(
    a.owner,
    { ...pr, summary: 'Refreshed again' },
    f.identity,
    deadline(),
    verify,
  );

  assert.deepEqual((await f.store.state()).selections, [ticket]);
});

test('different named work claimed beside an active claim ends its queued place', async (t) => {
  const { f, a } = await holding(orderedCleanup(t.onTestFinished));
  const b = await f.scope('B');
  await f.begin(a);
  const behind = await f.begin(b);

  await f.store.claim(
    a.owner,
    { reference: 'task:side', aliases: [pr.reference], summary: 'Side work' },
    f.identity,
    deadline(),
    verify,
    undefined,
    true,
  );

  assert.deepEqual((await f.store.state()).selections, [behind.ticket]);
});

for (const [field, entry] of [
  ['transfer', 'active claim'],
  ['transfer', 'suggestion'],
  ['automaticTransfer', 'active claim'],
] as const)
  test(`promotion beside an active claim waits for a pending ${field} of the ${entry}`, async (t) => {
    const { f, a, active } = await holding(orderedCleanup(t.onTestFinished));
    const first = await f.begin(a);
    const suggestion = await f.recommend(a, first.ticket.id, 17);
    const b = await f.scope('B');

    await f.store.requestTransfer(
      b.owner,
      field === 'automaticTransfer'
        ? { field, claim: active, input: pr }
        : {
            field,
            reference:
              entry === 'active claim' ? pr.reference : input(17).reference,
          },
      {
        activation: b.activation,
        process: f.identity,
        expires: deadline,
      },
      deadline(),
      verify,
    );

    const before = await readFile(f.file, 'utf8');

    await assert.rejects(
      f.store.claim(a.owner, input(17), f.identity, deadline(), verify),
      /pending task transfer/,
    );

    assert.equal(await readFile(f.file, 'utf8'), before);

    assert.deepEqual(
      (await f.store.claims()).map(({ id }) => id),
      [active.id, suggestion.id],
    );
  });

test('adoption binds every entry a legacy owner holds', async (t) => {
  const cleanup = orderedCleanup(t.onTestFinished);
  const f = await fixture(cleanup);
  const conversations = await StateStore.open(f.root);
  const opened = await conversations.create(record('old', f.root));
  cleanup(() => opened.close());
  const owner = { conversation: 'old', project: 'project-p' };

  const legacy = (reference: string, suggestion?: boolean): TaskClaim => ({
    id: randomUUID(),
    owner,
    references: [reference],
    summary: reference,
    createdAt: 1,
    ...(suggestion ? { suggestion: { selection: randomUUID() } } : {}),
  });

  await writeFile(
    f.file,
    JSON.stringify({
      version: 2,
      claims: [legacy(prKey), legacy(issueKey(17), true)],
      selections: [],
    }),
  );

  await f.store.adoptClaim(owner, f.identity, deadline(), verify);
  const claims = await f.store.claims();
  assert.equal(claims.length, 2);

  assert.deepEqual(
    claims.map((claim) => claim.process),
    [f.identity, f.identity],
  );
});

test('a suggestion release never throws for an entry another owner holds or that is no longer a suggestion', async (t) => {
  const { f, a, active } = await holding(orderedCleanup(t.onTestFinished));
  const first = await f.begin(a);
  const suggestion = await f.recommend(a, first.ticket.id, 17);
  const b = await f.scope('B');
  await f.store.releaseSuggestion(b.owner, suggestion.id, deadline(), verify);
  await f.store.releaseSuggestion(a.owner, active.id, deadline(), verify);
  assert.deepEqual(await f.store.claims(), [active, suggestion]);
  await f.store.releaseSuggestion(a.owner, suggestion.id, deadline(), verify);
  assert.deepEqual(await f.store.claims(), [active]);
});

test("a ranking reaches a session at first position without the tasks any claim holds, and a claim's task stays out after its release", async (t) => {
  const cleanup = orderedCleanup(t.onTestFinished);
  const f = await fixture(cleanup);

  const a = await f.scope('A'),
    b = await f.scope('B'),
    c = await f.scope('C'),
    q = await f.scope('Q', 'project-q');

  const first = await f.begin(a);
  assert.equal('ranking' in first, false);
  // b selects beside its own claim on a task the ranking will hold
  await f.claim(b, 19);
  const second = await f.begin(b);

  // older Witches read the same ranking and accept only URLs and named tasks
  await f.store.recommend(
    a,
    first.ticket.id,
    {
      ...input(17),
      reference: 'github:acme/queue#17',
      aliases: ['task:chosen'],
    },
    f.identity,
    deadline(),
    verify,
    [
      url(18),
      ' task:Flaky suite ',
      pr.reference,
      url(19),
      'github:Acme/Queue#20',
      // other spellings of pull request 5, the recommended issue and its alias
      'https://github.com/Acme/Queue/issues/5/',
      `${url(17)}/`,
      'task:Chosen',
    ],
  );

  assert.deepEqual(
    (await saved(f.file)).map(({ tasks }) => tasks),
    [
      [
        url(17),
        url(18),
        'task:Flaky suite',
        pr.reference,
        url(19),
        'https://github.com/Acme/Queue/issues/20',
      ],
    ],
  );

  // another owner in another project holds a runner-up
  const other = await f.store.claim(
    { conversation: 'other', project: 'project-q' },
    input(18),
    f.identity,
    deadline(),
    verify,
  );

  const granted = await f.store.selection(
    b,
    second.ticket.id,
    deadline(),
    verify,
  );

  assert.equal(granted.position, 1);

  assert.deepEqual(granted.ranking, [
    'task:Flaky suite',
    pr.reference,
    'https://github.com/Acme/Queue/issues/20',
  ]);

  await f.store.release(other.owner, other.id, deadline(), verify);

  assert.deepEqual(
    (await f.store.selection(b, second.ticket.id, deadline(), verify)).ranking,
    granted.ranking,
  );

  assert.equal('ranking' in (await f.begin(c)), false);
  assert.equal('ranking' in (await f.begin(q)), false);
});

test('a ranking is offered for 30 minutes from its save, and a poll that finds it leaves the file alone', async (t) => {
  const cleanup = orderedCleanup(t.onTestFinished);
  const f = await fixture(cleanup);

  const a = await f.scope('A'),
    b = await f.scope('B');

  const start = Date.now();
  // held still so the save time and the cutoff are exact
  const clock = vi.spyOn(Date, 'now').mockReturnValue(start);
  const first = await f.begin(a);
  await f.recommend(a, first.ticket.id, 17, [url(18)]);
  const ticket = (await f.begin(b)).ticket.id;

  /** what `b` is offered `age` ms after the save, and whether that poll replaced the file. */
  const poll = async (age: number) => {
    clock.mockReturnValue(start + age);
    const { ino } = await stat(f.file);
    const { ranking } = await f.store.selection(b, ticket, deadline(), verify);

    return { ranking, replaced: (await stat(f.file)).ino !== ino };
  };

  assert.deepEqual(await poll(30 * 60_000 - 1), {
    ranking: [url(18)],
    replaced: false,
  });

  assert.deepEqual(await poll(30 * 60_000), {
    ranking: undefined,
    replaced: true,
  });

  assert.equal('rankings' in (await stored(f.file)), false);
});

test("only a recommendation's runners-up replace its project's ranking, and a replacement keeps its save time", async (t) => {
  const cleanup = orderedCleanup(t.onTestFinished);
  const f = await fixture(cleanup);

  const a = await f.scope('A'),
    b = await f.scope('B'),
    c = await f.scope('C'),
    d = await f.scope('D'),
    q = await f.scope('Q', 'project-q');

  /** what `scope` was offered at first position, before it recommended `number`. */
  const chosen = async (
    scope: SelectionScope,
    number: number,
    runnersUp?: string[],
  ) => {
    const { ticket, ranking } = await f.begin(scope);
    await f.recommend(scope, ticket.id, number, runnersUp);

    return ranking;
  };

  // another project's ranking, which no save below may touch
  assert.equal(await chosen(q, 30, [url(31)]), undefined);
  const first = await f.begin(a);

  const suggestion = await f.recommend(a, first.ticket.id, 17, [
    url(18),
    url(19),
  ]);

  const aged = Date.now() - 15 * 60_000;
  const ledger = await stored(f.file);

  for (const ranking of ledger.rankings!) ranking.savedAt = aged;

  await writeFile(f.file, JSON.stringify(ledger));

  const kept = [
    { project: 'project-p', savedAt: aged, tasks: [url(17), url(18), url(19)] },
  ];

  const other = [
    { project: 'project-q', savedAt: aged, tasks: [url(30), url(31)] },
  ];

  // a replay returns the recorded suggestion, whatever runners-up it carries
  await f.recommend(a, first.ticket.id, 17, [url(40)]);
  assert.deepEqual(await saved(f.file), kept);
  assert.deepEqual(await chosen(b, 18), [url(18), url(19)]);
  assert.deepEqual(await saved(f.file), kept);
  // a released suggestion returns its task to the head of the offer
  await f.store.release(a.owner, suggestion.id, deadline(), verify);
  // c was offered tasks and did a full check anyway
  assert.deepEqual(await chosen(c, 20, [url(21)]), [url(17), url(19)]);
  const [replaced, ...rest] = await saved(f.file);
  assert.deepEqual(rest, []);
  assert.deepEqual(replaced!.tasks, [url(20), url(21)]);
  assert.equal(replaced!.savedAt, aged);
  assert.deepEqual(await saved(f.file, 'project-q'), other);

  await f.store.claim(
    { conversation: 'other', project: 'project-p' },
    input(21),
    f.identity,
    deadline(),
    verify,
  );

  assert.equal(await chosen(d, 22), undefined);
});

test('a bad runner-up is named when it refuses the recommendation, and one without runners-up saves no ranking', async (t) => {
  const cleanup = orderedCleanup(t.onTestFinished);
  const f = await fixture(cleanup);
  const a = await f.scope('A');
  const first = await f.begin(a);
  const before = await readFile(f.file, 'utf8');

  await assert.rejects(
    f.recommend(a, first.ticket.id, 17, [url(18), ' issue 19 ']),
    /--runner-up issue 19: use a full GitHub issue or pr URL/,
  );

  assert.equal(await readFile(f.file, 'utf8'), before);
  await f.recommend(a, first.ticket.id, 17);
  assert.equal('rankings' in (await stored(f.file)), false);
});
