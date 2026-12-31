import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { subscribe, unsubscribe } from 'node:diagnostics_channel';
import { once } from 'node:events';
import { constants } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, onTestFinished, test, vi } from 'vitest';
import { SessionCoordination } from '../../../src/core/coordination/coordination.js';
import type {
  SelectionTicket,
  TaskClaim,
} from '../../../src/core/coordination/coordination-state.js';
import { Memory } from '../../../src/memory/memory.js';
import {
  CoordinationStore,
  serializedReadBudget,
} from '../../../src/persistence/coordination.js';
import { tryOpenLocked } from '../../../src/persistence/lock.js';
import { identifyProcess, ps } from '../../../src/persistence/process.js';
import { StateStore } from '../../../src/persistence/store.js';
import { orderedCleanup } from '../../fixtures/cleanup.js';
import { isLockProbe, isProcessProbe } from '../../fixtures/probes.js';
import {
  closeProbes,
  expireProbe,
  useProbeClock,
  waitForProbe,
  testWait,
} from '../../fixtures/probe-clock.js';
import { pauseProbe } from '../../fixtures/processes.js';
import type { RegisterCleanup } from '../../fixtures/cleanup.js';
import {
  git,
  holdLedgerPast,
  legacyLock,
} from '../../fixtures/coordination.js';
import { record } from '../../fixtures/store.js';
import { cleanScratch, scratch } from '../../fixtures/scratch.js';
import type { PullRequest } from '../../../src/core/repository/pull-requests.js';

// the suite setup loads the lock reader before the child process mock
vi.hoisted(() => vi.resetModules());
afterAll(cleanScratch);

vi.mock('node:child_process', async (original) =>
  (await import('../../fixtures/probe-clock.js')).clockedProbes(original),
);

const identity = (await identifyProcess(process.pid))!;
const input = { reference: 'task:chosen', summary: 'Chosen task' };
const requestTimeout = 1500;
const probeTimeout = /a coordination probe ran past its deadline/;

function timedProbe(...args: Parameters<typeof pauseProbe>) {
  useProbeClock(testWait);

  vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
    const controller = new AbortController();

    setTimeout(
      () =>
        controller.abort(
          new DOMException('The operation timed out.', 'TimeoutError'),
        ),
      ms,
    );

    return controller.signal;
  });

  const paused = pauseProbe(...args);
  onTestFinished(paused.close);

  return paused;
}

function ledgerProbe(
  registry: CoordinationStore,
  name: string,
  ...args: Parameters<typeof pauseProbe>
) {
  const paused = timedProbe(...args);
  const store = registry as unknown as { lock: CoordinationStore['lock'] };
  const locking = vi.spyOn(store, 'lock');

  return async (rejected: Promise<void>) => {
    try {
      const child = await waitForProbe(paused.started, rejected, name);
      const lock = await locking.mock.results.at(-1)?.value;
      assert.ok(lock);
      let held = false;

      child.once('close', () => {
        held = lock.fd !== -1;
      });

      await expireProbe(child, requestTimeout);
      await rejected;
      assert.equal(child.signalCode, 'SIGKILL');
      assert.ok(held, 'the ledger must stay locked until the probe closes');
    } finally {
      locking.mockRestore();
      await paused.close();
      // let the request release the ledger before peer teardown without masking a failed deadline check
      await closeProbes(rejected).catch(() => {});
    }
  };
}

async function foreignProcess(cleanup: RegisterCleanup, cwd: string) {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
    cwd,
    stdio: 'ignore',
  });

  const closed = new Promise<void>((resolve) =>
    child.once('close', () => resolve()),
  );

  cleanup(async () => {
    if (child.exitCode === null && child.signalCode === null)
      child.kill('SIGKILL');

    await closed;
  });

  await once(child, 'spawn');

  return (await identifyProcess(child.pid!))!;
}

async function assertUnlocked(root: string) {
  const lock = await tryOpenLocked(
    join(root, 'coordination', 'lock'),
    constants.O_RDWR,
  );

  assert.ok(lock, 'the failed request released the ledger lock');
  await lock.close();
}

test('a stalled probe survives a delayed parent spawn notification', async () => {
  const delaySpawn = (message: unknown) => {
    const { process: child } = message as { process: ChildProcess };

    child.once('spawn', () => {
      if (child.spawnfile === '/bin/ps') vi.advanceTimersByTime(100);
    });
  };

  subscribe('child_process', delaySpawn);

  onTestFinished(() => {
    unsubscribe('child_process', delaySpawn);
  });

  const paused = timedProbe((child) => child.spawnfile === '/bin/ps');
  const rejected = assert.rejects(ps('pid=', [process.pid], { timeout: 300 }));

  try {
    const child = await waitForProbe(paused.started, rejected, 'ps');
    await expireProbe(child, 200);
    await rejected;
    assert.equal(child.signalCode, 'SIGKILL');
    assert.equal(paused.ended, true);
  } finally {
    await paused.close();
  }
});

for (const probe of ['process', 'conversation', 'activation'] as const)
  test(`a stalled ${probe} reconciliation probe closes before the ledger unlocks`, async (t) => {
    const cleanup = orderedCleanup(t.onTestFinished);
    const root = await scratch('witch-reconcile-deadline-');
    const store = await StateStore.open(root);
    const registry = await CoordinationStore.open(store);
    const held = await store.create(record('legacy', root));
    cleanup(() => held.close());
    const foreign = await foreignProcess(cleanup, root);

    const existing: TaskClaim[] = [
      {
        id: randomUUID(),
        owner: { conversation: 'existing', project: 'project-p' },
        references: ['task:project-p:existing'],
        summary: 'Existing owner',
        createdAt: 1,
        process: foreign,
      },
      {
        id: randomUUID(),
        owner: { conversation: 'legacy', project: 'project-p' },
        references: ['task:project-p:legacy'],
        summary: 'Legacy owner',
        createdAt: 2,
      },
    ];

    const ticket: SelectionTicket = {
      id: randomUUID(),
      owner: { conversation: 'selector', project: 'project-p' },
      activation: randomUUID(),
      turn: randomUUID(),
    };

    cleanup(await registry.holdActivation(ticket.activation));
    const ledger = { version: 2, claims: existing, selections: [ticket] };
    const file = join(root, 'coordination', 'claims.json');
    await writeFile(file, JSON.stringify(ledger));

    const expire = ledgerProbe(
      registry,
      `${probe} reconciliation`,
      probe === 'process' ? isProcessProbe : isLockProbe,
      probe === 'activation' ? 2 : 1,
    );

    const request = registry.claim(
      { conversation: 'timed-out', project: 'project-p' },
      input,
      identity,
      Date.now() + requestTimeout,
      async () => {},
    );

    await expire(assert.rejects(request, probeTimeout));
    await assertUnlocked(root);
    assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), ledger);

    const later = await registry.claim(
      { conversation: 'later', project: 'project-p' },
      input,
      identity,
      Date.now() + 2000,
      async () => {},
    );

    assert.deepEqual(await registry.state(), {
      claims: [...existing, later],
      selections: [ticket],
    });
  });

async function session(cleanup: RegisterCleanup) {
  const root = await scratch('witch-verify-deadline-');
  const cwd = join(root, 'project');
  await git('init', cwd);

  await git(
    '-C',
    cwd,
    'remote',
    'add',
    'origin',
    'https://example.com/one.git',
  );

  const store = await StateStore.open(join(root, 'state'));
  const registry = await CoordinationStore.open(store);
  const memory = new Memory(join(root, 'memory.git'));
  const conversation = record('claimant', cwd);
  const held = await store.create(conversation);

  const coordination = await SessionCoordination.open(
    store,
    memory,
    join(root, 'control'),
    () => '',
    async () => ({ assigned: [] }),
  );

  cleanup(async () => {
    await coordination.close();
    await held.close();
  });

  const { project } = await memory.scopePaths(cwd);
  const binding = await coordination.activate(conversation, project);
  clearInterval(coordination['timer']);

  const claim = (deadline = Date.now() + 2000) =>
    coordination['handle']({
      version: 1,
      id: randomUUID(),
      ...binding,
      deadline,
      action: { kind: 'claim', input },
    });

  return {
    root,
    cwd,
    store,
    registry,
    memory,
    conversation,
    coordination,
    project,
    claim,
  };
}

for (const probe of [
  'project',
  'conversation',
  'activation',
  'process',
  'legacy-project',
] as const)
  test(`a stalled ${probe} verification probe releases the ledger without claiming`, async (t) => {
    const cleanup = orderedCleanup(t.onTestFinished);
    const f = await session(cleanup);
    let releasePeer: (() => Promise<void>) | undefined;

    if (['activation', 'process', 'legacy-project'].includes(probe)) {
      const peer = record('peer', f.cwd);
      const held = await f.store.create(peer);

      if (probe === 'legacy-project') {
        await held.close();
        const lock = await legacyLock(f.store, peer.id);
        releasePeer = () => lock.close();
      } else {
        cleanup(() => held.close());
        const activation = randomUUID();
        cleanup(await f.registry.holdActivation(activation));

        await f.registry.publish({
          ...peer,
          version: 1,
          selectionQueue: 1,
          project: f.project,
          activation,
          process:
            probe === 'process'
              ? await foreignProcess(cleanup, f.root)
              : identity,
          phase: 'idle',
          requests: 0,
          familiars: 0,
          brews: 0,
          openedAt: 1,
          updatedAt: 1,
        });
      }
    }

    const expire = ledgerProbe(
      f.coordination['registry'],
      `${probe} verification`,
      (child) =>
        probe === 'project' || probe === 'legacy-project'
          ? child.spawnfile === 'git' && child.spawnargs.includes('remote')
          : (probe === 'process' ? isProcessProbe : isLockProbe)(child),
      probe === 'legacy-project'
        ? 3
        : probe === 'project' || probe === 'activation'
          ? 2
          : 1,
    );

    const request = f.claim(Date.now() + requestTimeout);

    const rejected =
      probe === 'project' || probe === 'legacy-project'
        ? assert.rejects(request)
        : assert.rejects(request, probeTimeout);

    try {
      await expire(rejected);
      await assertUnlocked(f.store.root);
      assert.deepEqual(await f.registry.claims(), []);
    } finally {
      await releasePeer?.();
    }

    const later = await f.claim();

    if (later.kind !== 'claimed') assert.fail(JSON.stringify(later));

    assert.deepEqual(await f.registry.claims(), [later.claim]);
  });

test('a request cancels a stalled earlier project read and keeps the next project', async (t) => {
  const cleanup = orderedCleanup(t.onTestFinished);
  const f = await session(cleanup);
  const paused = timedProbe((child) => child.spawnfile === 'git');

  const background = f.coordination['refreshProject'](
    f.coordination['active']!,
  ).catch(() => {});

  try {
    const child = await waitForProbe(
      paused.started,
      background,
      'background Git',
    );

    const rejected = assert.rejects(f.claim(Date.now() + requestTimeout));
    await Promise.all([rejected, expireProbe(child, requestTimeout)]);
    await background;
    assert.equal(child.signalCode, 'SIGKILL');
    assert.equal(paused.ended, true);
    assert.equal(f.coordination['active']!.project, f.project);
    assert.deepEqual(await f.registry.claims(), []);
  } finally {
    await paused.close();
  }

  await git(
    '-C',
    f.cwd,
    'remote',
    'set-url',
    'origin',
    'https://example.com/two.git',
  );

  const { project } = await f.memory.scopePaths(f.cwd);
  assert.notEqual(project, f.project);
  const later = await f.claim();

  if (later.kind !== 'claimed') assert.fail(JSON.stringify(later));

  assert.equal(later.claim.owner.project, project);
  assert.equal(f.coordination['active']!.project, project);
  assert.deepEqual(await f.registry.claims(), [later.claim]);
});

const merged: PullRequest = {
  number: 17,
  url: 'https://github.com/example/project/pull/17',
  state: 'MERGED',
  branch: 'feat/merge',
  base: 'main',
  commit: 'head-1',
};

const isGit = (child: ChildProcess) => child.spawnfile === 'git';

async function claimBehindProbe(
  f: Awaited<ReturnType<typeof session>>,
  paused: ReturnType<typeof timedProbe>,
  child: ChildProcess,
) {
  const control = f.coordination['control'];
  const admit = control.admit;
  let closedAtAdmission = false;

  vi.spyOn(control, 'admit').mockImplementationOnce((request) => {
    closedAtAdmission = paused.ended;

    return admit(request);
  });

  const [outcome] = await Promise.all([
    f.claim(Date.now() + 4 * serializedReadBudget),
    expireProbe(child, serializedReadBudget),
  ]);

  assert.ok(
    closedAtAdmission,
    'the claim must start after the stalled probe closes',
  );

  assert.equal(outcome.kind, 'claimed');
  assert.equal(child.signalCode, 'SIGKILL');
}

// a merge from this conversation rereads its project first; one from another conversation starts with discovery, then the recipients' reads
for (const stall of [
  { read: 'source project read', matches: isGit, own: true },
  { read: 'discovery probe', matches: isLockProbe, own: false },
  { read: 'recipient project read', matches: isGit, own: false },
] as const)
  test(`a merge publication whose ${stall.read} stalls lets a queued claim through and publishes on a later attempt`, async (t) => {
    const cleanup = orderedCleanup(t.onTestFinished);
    const f = await session(cleanup);
    const source = stall.own ? f.conversation.id : 'merge-source';
    const paused = timedProbe(stall.matches);
    f.coordination.events.observeMerge(f.project, source, merged);

    try {
      const child = await waitForProbe(
        paused.started,
        f.coordination.events.publishMerges(),
        stall.read,
      );

      await claimBehindProbe(f, paused, child);
    } finally {
      await paused.close();
    }

    // a lookup cut off at its deadline is retried, so it isn't shown as coordination failing
    assert.equal(
      f.coordination['failures'].get('merge-publish')?.expired,
      true,
    );

    assert.deepEqual(
      await f.registry.mergeEvents(f.project, f.conversation.id),
      [],
    );

    await f.coordination.events.publishMerges();

    assert.equal(
      (await f.registry.mergeEvents(f.project, f.conversation.id)).length,
      1,
    );
  });

// a lookup that fails on its own shows; a read cut off between git commands throws AbortSignal.timeout's TimeoutError, which counts as expired
for (const lookup of [
  {
    failure: new Error('fatal: not a git repository'),
    outcome: 'shows the failure',
    expired: false,
  },
  {
    failure: new DOMException('The operation timed out.', 'TimeoutError'),
    outcome: 'counts as expired',
    expired: true,
  },
])
  test(`a merge publication whose recipient lookup rejects with ${lookup.failure.name} ${lookup.outcome} and publishes on a later attempt`, async (t) => {
    const cleanup = orderedCleanup(t.onTestFinished);
    const f = await session(cleanup);

    const reading = vi
      .spyOn(f.memory, 'scopePaths')
      .mockRejectedValueOnce(lookup.failure);

    try {
      f.coordination.events.observeMerge(f.project, f.conversation.id, merged);
      await f.coordination.events.publishMerges();

      assert.equal(
        f.coordination['failures'].get('merge-publish')?.expired,
        lookup.expired,
      );
    } finally {
      reading.mockRestore();
    }

    await f.coordination.events.publishMerges();

    assert.equal(
      (await f.registry.mergeEvents(f.project, f.conversation.id)).length,
      1,
    );
  });

test('a turn context whose project read stalls lets a queued claim through', async (t) => {
  const cleanup = orderedCleanup(t.onTestFinished);
  const f = await session(cleanup);
  const paused = timedProbe((child) => child.spawnfile === 'git');
  const context = f.coordination.context('projects/elsewhere');

  try {
    const child = await waitForProbe(paused.started, context, 'context Git');
    await claimBehindProbe(f, paused, child);
    await context;
  } finally {
    await paused.close();
  }
});

test('a discovery error waits for its stalled lock probe before releasing the ledger', async (t) => {
  const cleanup = orderedCleanup(t.onTestFinished);
  const f = await session(cleanup);
  const failure = new Error('Presence read failed');

  const reading = vi
    .spyOn(CoordinationStore.prototype, 'presences')
    .mockRejectedValue(failure);

  const expire = ledgerProbe(
    f.coordination['registry'],
    'discovery lock probe',
    isLockProbe,
  );

  const rejected = assert.rejects(f.claim(Date.now() + requestTimeout), {
    message: `Presence read failed. Nothing was applied, so the command can be run again once its cause is fixed.`,
  });

  try {
    await expire(rejected);
    await assertUnlocked(f.store.root);
    assert.deepEqual(await f.registry.claims(), []);
  } finally {
    reading.mockRestore();
  }

  assert.equal((await f.claim()).kind, 'claimed');
});

test('activation waits out a ledger lock held past 1 s and adopts a claim stored without a process', async (t) => {
  const f = await session(orderedCleanup(t.onTestFinished));
  assert.equal((await f.claim()).kind, 'claimed');
  await f.coordination.deactivate();
  const file = join(f.store.root, 'coordination', 'claims.json');

  const ledger = JSON.parse(await readFile(file, 'utf8')) as {
    claims: TaskClaim[];
  };

  delete ledger.claims[0]!.process;
  await writeFile(file, JSON.stringify(ledger));
  const release = await holdLedgerPast(f.registry);

  try {
    const binding = await f.coordination.activate(f.conversation, f.project);
    assert.equal(binding.conversation, f.conversation.id);
  } finally {
    await release();
  }

  assert.deepEqual(
    (await f.registry.claims())[0]!.process,
    f.coordination['process'],
  );
});

test("activation bounds its probes of a claim this process left by the activation's budget", async (t) => {
  const f = await session(orderedCleanup(t.onTestFinished));
  assert.equal((await f.claim()).kind, 'claimed');
  await f.coordination.deactivate();
  const file = join(f.store.root, 'coordination', 'claims.json');

  const ledger = JSON.parse(await readFile(file, 'utf8')) as {
    claims: TaskClaim[];
  };

  ledger.claims[0]!.owner.conversation = 'departed';
  await writeFile(file, JSON.stringify(ledger));
  const open = StateStore.prototype.openConversations;
  // the clock stands still except for a second after each probe, so a later probe given a fresh budget lands late
  const frozen = Date.now();
  let skew = 0;
  // when each of the claim loop's probes would be killed; the loop ends with the departed conversation's
  const kills: (number | undefined)[] = [];
  let departed = false;
  const clock = vi.spyOn(Date, 'now').mockImplementation(() => frozen + skew);

  const probe = vi
    .spyOn(StateStore.prototype, 'openConversations')
    .mockImplementation(function (this: StateStore, ...args) {
      const [ids, options] = args;

      if (ids && !departed) {
        const { timeout } = options ?? {};
        kills.push(timeout === undefined ? undefined : Date.now() + timeout);
        departed = ids.includes('departed');
        skew += 1000;
      }

      return open.apply(this, args);
    });

  try {
    await f.coordination.activate(f.conversation, f.project);
  } finally {
    probe.mockRestore();
    clock.mockRestore();
  }

  assert.ok(departed, 'activation probed the departed conversation');

  assert.deepEqual(
    kills,
    kills.map(() => frozen + 10_000),
  );

  assert.deepEqual(await f.registry.claims(), []);
});
