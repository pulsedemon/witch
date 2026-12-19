import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { subscribe, unsubscribe } from 'node:diagnostics_channel';
import { once } from 'node:events';
import { constants } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test, vi } from 'vitest';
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
import { pauseProbe } from '../../fixtures/processes.js';
import type { RegisterCleanup } from '../../fixtures/cleanup.js';
import {
  git,
  holdLedgerPast,
  legacyLock,
} from '../../fixtures/coordination.js';
import { record } from '../../fixtures/store.js';
import { scratch } from '../../fixtures/scratch.js';
import { until, within } from '../../fixtures/within.js';
import type { PullRequest } from '../../../src/core/repository/pull-requests.js';

// a short budget, so a stalled serialized read gives up without the test waiting 10 s
vi.mock('../../../src/persistence/coordination.js', async (original) => ({
  ...(await original()),
  serializedReadBudget: 1500,
}));

const identity = (await identifyProcess(process.pid))!;
const input = { reference: 'task:chosen', summary: 'Chosen task' };
const requestTimeout = 1500;
const probeTimeout = /a coordination probe ran past its deadline/;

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
      if (child.spawnfile === '/bin/ps')
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
    });
  };

  subscribe('child_process', delaySpawn);
  const paused = pauseProbe((child) => child.spawnfile === '/bin/ps');
  const rejected = assert.rejects(ps('pid=', [process.pid], { timeout: 300 }));

  try {
    const child = await within(paused.started, 2000, 'probe started');
    await within(rejected, 2000, 'probe timed out');
    assert.equal(child.signalCode, 'SIGKILL');
    assert.equal(paused.ended, true);
  } finally {
    unsubscribe('child_process', delaySpawn);
    await paused.close();
    await rejected;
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

    const paused = pauseProbe(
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

    const rejected = assert.rejects(request, probeTimeout);

    try {
      const child = await within(paused.started, 5000, 'probe started');
      await within(rejected, 5000, 'request rejected');
      assert.equal(child.signalCode, 'SIGKILL');
      assert.equal(paused.ended, true);
      await assertUnlocked(root);
      assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), ledger);
    } finally {
      await paused.close();
      await rejected;
    }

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

    const paused = pauseProbe(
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
      const child = await within(paused.started, 5000, 'probe started');
      await within(rejected, 5000, 'request rejected');
      assert.equal(child.signalCode, 'SIGKILL');
      assert.equal(paused.ended, true);
      await assertUnlocked(f.store.root);
      assert.deepEqual(await f.registry.claims(), []);
    } finally {
      await paused.close();
      await rejected;
      await releasePeer?.();
    }

    const later = await f.claim();
    assert.equal(later.kind, 'claimed');

    if (later.kind !== 'claimed') assert.fail(JSON.stringify(later));

    assert.deepEqual(await f.registry.claims(), [later.claim]);
  });

test('a request cancels a stalled earlier project read and keeps the next project', async (t) => {
  const cleanup = orderedCleanup(t.onTestFinished);
  const f = await session(cleanup);
  const paused = pauseProbe((child) => child.spawnfile === 'git');

  const background = f.coordination['refreshProject'](
    f.coordination['active']!,
  ).catch(() => {});

  let rejected: Promise<void> | undefined;

  try {
    const child = await within(paused.started, 2000, 'background Git started');
    rejected = assert.rejects(f.claim(Date.now() + requestTimeout));
    await within(rejected, 5000, 'request rejected');
    await background;
    assert.equal(child.signalCode, 'SIGKILL');
    assert.equal(paused.ended, true);
    assert.equal(f.coordination['active']!.project, f.project);
    assert.deepEqual(await f.registry.claims(), []);
  } finally {
    await paused.close();
    await background;
    await rejected;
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
  assert.equal(later.kind, 'claimed');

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
    const paused = pauseProbe(stall.matches);
    f.coordination.events.observeMerge(f.project, source, merged);
    let claimed: ReturnType<typeof f.claim> | undefined;

    try {
      const child = await within(paused.started, 2000, `${stall.read} started`);
      claimed = f.claim(Date.now() + 4 * serializedReadBudget);

      const outcome = await within(
        claimed,
        3 * serializedReadBudget,
        'claim handled',
      );

      assert.equal(outcome.kind, 'claimed');
      assert.equal(child.signalCode, 'SIGKILL');
      assert.equal(paused.ended, true);
    } finally {
      await paused.close();
      await claimed?.catch(() => {});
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

    await until('the merge is published', async () => {
      await f.coordination.events.publishMerges();

      return (
        (await f.registry.mergeEvents(f.project, f.conversation.id)).length ===
        1
      );
    });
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

      await until('the lookup fails', () =>
        f.coordination['failures'].has('merge-publish'),
      );

      assert.equal(
        f.coordination['failures'].get('merge-publish')?.expired,
        lookup.expired,
      );
    } finally {
      reading.mockRestore();
    }

    await until('the merge is published', async () => {
      await f.coordination.events.publishMerges();

      return (
        (await f.registry.mergeEvents(f.project, f.conversation.id)).length ===
        1
      );
    });
  });

test('a turn context whose project read stalls lets a queued claim through', async (t) => {
  const cleanup = orderedCleanup(t.onTestFinished);
  const f = await session(cleanup);
  const paused = pauseProbe((child) => child.spawnfile === 'git');
  const context = f.coordination.context('projects/elsewhere');
  let claimed: ReturnType<typeof f.claim> | undefined;

  try {
    const child = await within(paused.started, 2000, 'context Git started');
    claimed = f.claim(Date.now() + 4 * serializedReadBudget);

    const outcome = await within(
      claimed,
      3 * serializedReadBudget,
      'claim handled',
    );

    assert.equal(outcome.kind, 'claimed');
    assert.equal(child.signalCode, 'SIGKILL');
    assert.equal(paused.ended, true);
  } finally {
    await paused.close();
    await claimed?.catch(() => {});
    await context.catch(() => {});
  }
});

test('a discovery error waits for its stalled lock probe before releasing the ledger', async (t) => {
  const cleanup = orderedCleanup(t.onTestFinished);
  const f = await session(cleanup);
  const failure = new Error('Presence read failed');

  const reading = vi
    .spyOn(CoordinationStore.prototype, 'presences')
    .mockRejectedValue(failure);

  const paused = pauseProbe(isLockProbe);

  const rejected = assert.rejects(f.claim(Date.now() + requestTimeout), {
    message: `Presence read failed. Nothing was applied, so the command can be run again once its cause is fixed.`,
  });

  try {
    const child = await within(paused.started, 5000, 'lock probe started');
    await within(rejected, 5000, 'request rejected');
    assert.equal(child.signalCode, 'SIGKILL');
    assert.equal(paused.ended, true);
    await assertUnlocked(f.store.root);
    assert.deepEqual(await f.registry.claims(), []);
  } finally {
    await paused.close();
    await rejected;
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
  const now = Date.now;
  let skew = 0;
  // when each named probe would be killed; session discovery, which names none, runs on its own budget
  const kills: (number | undefined)[] = [];
  let departed = false;
  // a second passes after the claim read's probe, so a fresh budget for a later probe lands a second late
  const clock = vi.spyOn(Date, 'now').mockImplementation(() => now() + skew);

  const probe = vi
    .spyOn(StateStore.prototype, 'openConversations')
    .mockImplementation(function (this: StateStore, ...args) {
      const [ids, options] = args;

      if (ids) {
        const { timeout } = options ?? {};
        kills.push(timeout === undefined ? undefined : Date.now() + timeout);
        departed ||= ids.includes('departed');
        skew = 1000;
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
  const [first] = kills;
  assert.ok(first !== undefined, 'the claim read had a deadline');

  for (const kill of kills)
    assert.ok(
      kill !== undefined && kill - first < 1000,
      `lock probe killed ${kill === undefined ? 'never' : `${kill - first} ms after the first`}`,
    );

  assert.deepEqual(await f.registry.claims(), []);
});
