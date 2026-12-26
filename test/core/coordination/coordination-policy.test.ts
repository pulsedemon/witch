import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { beforeEach, test, vi } from 'vitest';
import {
  coordinationInstructions,
  watchClaimPolicy,
} from '../../../src/core/coordination/coordination-policy.js';
import {
  emptySnapshot,
  type CoordinationSnapshot,
} from '../../../src/core/coordination/coordination-state.js';
import {
  unitCoordinationFixture,
  git,
  legacyLock,
  pauseDiscovery,
  serveControlRequests,
} from '../../fixtures/coordination.js';
import { orderedCleanup } from '../../fixtures/cleanup.js';
import { record } from '../../fixtures/store.js';
import { selectionTurn } from '../../fixtures/task-selection.js';
import { until } from '../../fixtures/within.js';

beforeEach(() => serveControlRequests());

test('solo context retains PR claims and selection without requiring other task claims', async (t) => {
  const cleanup = orderedCleanup(t.onTestFinished);
  const { start } = await unitCoordinationFixture(cleanup);
  const a = await start();
  const choosing = await selectionTurn(cleanup, a);
  const input = a.a.inputs.at(-1)!;
  assert.equal(input.prompt, 'Choose the next task');
  assert.doesNotMatch(input.context!, /--release|Before starting a new task/);

  assert.match(
    input.context!,
    /New work needs no claim or pre-task peer query/,
  );

  for (const command of [
    '--select-next',
    '--recommend',
    '--cancel-selection',
    // a solo session can still pause sessions in other projects
    '--pause --json',
    '--to <session-id>',
    '--ownership <owner>/<repo> --json',
  ])
    assert.ok(input.context!.includes(command));

  assert.match(input.context!, /--claim/);
  assert.match(input.context!, /Open pull requests still need an active claim/);
  assert.match(input.context!, /Control command:/);
  assert.match(input.context!, /Session coordination:/);
  assert.ok(input.context!.includes(`Selection turn: ${choosing.turn}`));
  const selection = await choosing.select();
  assert.equal(selection.position, 1);
});

test('the control instructions keep report-only reviews separate from correcting reviews', async (t) => {
  const cleanup = orderedCleanup(t.onTestFinished);
  const { start } = await unitCoordinationFixture(cleanup);
  const a = await start();
  await a.coordinator.send('Initial task');
  const context = a.a.inputs.at(-1)!.context!;

  assert.match(
    context,
    /When the user asks only for review findings, review the files read-only or delegate a read-only review, then report the findings\./,
  );

  assert.match(
    context,
    /Use --review '<files>' --json when the task authorizes review corrections or when the push review rule requires it\./,
  );
});

test('the control instructions put the merge collision check before every base merge, with or without required claims', () => {
  for (const snapshot of [
    emptySnapshot,
    { ...emptySnapshot, error: 'discovery failed' },
  ]) {
    const text = coordinationInstructions(snapshot, 'control');

    assert.match(
      text,
      /Before every merge of a base branch into a session checkout, in any project, whether you or a familiar you launch would run the merge, fetch the base and run the control command with --merge-collisions <the fetched base commit> from that checkout/,
    );

    assert.match(
      text,
      /When the check lists a file or fails, stop before merging, leave those files where they are and report them\. Otherwise merge the commit you checked; don't git pull a base/,
    );
  }
});

test('task selection makes a ranked choice or runs the full check, with or without peers', () => {
  const fullCheck = [
    "Full check: check the project's open Dependabot alerts first",
    'Read every page of alerts even without an update pull request',
    'If any page is unavailable, report the incomplete check and continue',
    'Finish reading alerts before the full check starts any issue, pull request or other task search',
    'Then refresh reservations',
    'read every open issue',
    'paging past any listing limit',
    'Match alerts to existing issues, pull requests and reservations',
    'Refresh the code without switching branches',
    "latest revision of its fix's target branch: an existing pull request's base",
    'Weigh severity, the affected version',
    'build and runtime exposure',
    'Rank all unreserved work together by impact on the user',
  ];

  for (const snapshot of [solo, joined]) {
    const instructions = coordinationInstructions(snapshot, 'control');
    let previous = -1;

    for (const step of [
      '--select-next <selection-turn-id> --json before triage',
      "Run it in the foreground with your shell tool's longest timeout and, without an active claim, after running familiars and background commands finish and pending command exit reports arrive or time out, since they block the selection",
      "Witch keeps the ranking from a chooser's full check for up to 30 minutes, so later choosers don't repeat that check",
      "After position 1 is granted, the --select-next result either carries ranking or doesn't: make the ranked choice below when it does, and run the full check below when it doesn't",
      "Ranked choice: ranking lists the tasks from that full check that no claim holds, most important first, and replaces the full check's alert, issue and task source reads",
      'Take the tasks in order and choose the first that still needs work',
      'an issue or pull request must still be open, an alert open or auto-dismissed, and a named task undone',
      'Skip one that a claim, suggestion or reservation in the result covers under another reference',
      'Reserve your choice with the reference ranking gives as the primary reference or an --alias',
      'When no ranked task can be chosen, run the full check',
      ...fullCheck,
      'each alert as task:dependabot-<alert-number>',
      'issue or pull request URL as the primary reference',
      'Otherwise use one alert reference for a Dependabot fix',
      '--recommend <reference>',
      'before presenting it',
      'Use --alias only for other references to that same task',
      'Repeat --alias for each other issue, pull request and alert that identifies the same fix',
      'After a full check that read every page of alerts and every open issue, add --runner-up <reference> for each of the next most important unreserved tasks, most important first, up to 30',
      'They tell Witch a full check was done',
      'so add none after a ranked choice or an incomplete read',
      'choose another unreserved task, the next ranked one in a ranked choice',
    ]) {
      const position = instructions.indexOf(step);
      assert.ok(position > previous, step);
      previous = position;
    }

    const full = instructions
      .split('\n')
      .find((line) => line.startsWith('Full check: '));

    assert.ok(full);

    // a full-check step on any other line would bind a ranked choice too
    for (const step of fullCheck) {
      assert.ok(full.includes(step), step);
      assert.equal(instructions.split(step).length, 2, step);
    }
  }
});

test('a selection request that also asks to claim or work the chosen task continues past the choice, with or without peers', () => {
  for (const snapshot of [solo, joined]) {
    const instructions = coordinationInstructions(snapshot, 'control');
    let previous = instructions.indexOf('before presenting it');
    assert.ok(previous >= 0);

    for (const part of [
      'When the request also asks you to claim the chosen task, or to plan, investigate or implement it, do not stop at the choice',
      'promote it when the request asks for a claim or these rules require one',
      'start that work in the same turn',
      'Beside an active claim, promoting it adds it to that claim, so write a summary covering both pieces of work.',
      'Otherwise present the choice. Keep the suggestion reserved while awaiting the user.',
    ]) {
      const position = instructions.indexOf(part, previous + 1);
      assert.ok(position > previous, part);
      previous = position;
    }
  }
});

test('a solo suggestion beside an active claim keeps the promotion text, and selection no longer requires releasing', async (t) => {
  const cleanup = orderedCleanup(t.onTestFinished);
  const { start } = await unitCoordinationFixture(cleanup);
  const a = await start();
  assert.equal((await a.claim()).kind, 'claimed');
  const choosing = await selectionTurn(cleanup, a);
  const { ticket } = await choosing.select();
  await choosing.recommend(ticket.id);
  await choosing.finish();
  const { instructions, snapshot } = await a.coordination.context();
  assert.ok(snapshot.ownSuggestion);
  assert.match(instructions, /Selection keeps an active claim/);
  assert.doesNotMatch(instructions, /selection requires finishing/);
  assert.match(instructions, /Promote its suggestion to an active claim/);
  assert.match(instructions, /summary covering both pieces of work/);

  assert.match(
    instructions,
    /naming a reference the active claim holds also releases your recorded suggestion[^.]*; naming the suggestion's reference promotes it instead/,
  );
});

test('policy overrides survive fixed-instruction caching and ignore other projects', async (t) => {
  const cleanup = orderedCleanup(t.onTestFinished);
  const { start } = await unitCoordinationFixture(cleanup);
  const a = await start();

  const send = async (prompt: string, required: boolean, fixed: boolean) => {
    await a.coordinator.send(prompt);
    const input = a.a.inputs.at(-1)!;
    assert.equal(input.prompt, prompt);
    assert.equal(input.context!.includes('Control command:'), fixed);

    assert.equal(
      input.context!.includes('Claim coordination is required'),
      required,
    );

    assert.equal(input.context!.includes('New work needs no claim'), !required);
    assert.equal(input.context!.includes('--claim'), fixed);

    assert.equal(
      input.context!.includes('has no current verified usable credits'),
      required && fixed,
    );
  };

  await send('First solo request', false, true);
  await send('Second solo request', false, false);
  await start('C');
  await send('Another project is open', false, false);
  const b = await start('B');
  await send('A possible owner joined', true, true);
  await send('The same owner remains', true, false);
  await b.coordinator.close();
  await send('The possible owner left', false, true);
  await send('Still solo', false, false);
});

test('the claim instruction tells the agent to start the work under the solo and the claim-required policy', async (t) => {
  const cleanup = orderedCleanup(t.onTestFinished);
  const { start } = await unitCoordinationFixture(cleanup);
  const a = await start();

  const startsWork =
    /When your user asks you to claim an issue or pull request, they are asking you to take it and work it unless they say otherwise: claim it, then start its work in the same turn/;

  const solo = await a.coordination.context();
  assert.match(solo.context, /New work needs no claim/);
  assert.match(solo.instructions, startsWork);
  await start('B');
  const required = await a.coordination.context();
  assert.equal(required.snapshot.error, undefined);
  assert.equal(required.snapshot.peers.length, 1);
  assert.match(required.context, /Claim coordination is required/);
  assert.match(required.instructions, startsWork);
});

test('a reservation retains claim instructions without a same-project peer', async (t) => {
  const cleanup = orderedCleanup(t.onTestFinished);
  const { root, start } = await unitCoordinationFixture(cleanup);
  const a = await start();
  const b = await start('B');
  const held = await b.claim('task:reserved');
  assert.equal(held.kind, 'claimed');

  await git(
    '-C',
    join(root, 'B'),
    'remote',
    'set-url',
    'origin',
    join(root, 'other'),
  );

  await b.coordination.context();

  await until(
    'the peer published its new project',
    async () => (await a.query()).peers.length === 0,
  );

  const input = await a.coordination.context();
  assert.equal(input.snapshot.error, undefined);
  assert.deepEqual(input.snapshot.peers, []);
  assert.equal(input.snapshot.reservations.length, 1);
  assert.match(input.instructions, /Before starting a new task/);
  assert.match(input.context, /Claim any unclaimed task already underway/);
  assert.equal((await a.claim('task:reserved')).kind, 'conflict');
});

test('an unregistered owner retains claim instructions', async (t) => {
  const cleanup = orderedCleanup(t.onTestFinished);
  const { root, start, store } = await unitCoordinationFixture(cleanup);
  const a = await start();
  const legacy = record(randomUUID(), join(root, 'B'));
  await (await store.create(legacy)).close();
  const lock = await legacyLock(store, legacy.id);
  cleanup(() => lock.close());
  const input = await a.coordination.context();
  assert.equal(input.snapshot.error, undefined);
  assert.deepEqual(input.snapshot.peers, []);

  assert.deepEqual(
    input.snapshot.unregistered.map(({ id }) => id),
    [legacy.id],
  );

  assert.match(input.instructions, /Before starting a new task/);
  assert.match(input.context, /Claim coordination is required/);
});

test('failed discovery never grants solo policy', async (t) => {
  const cleanup = orderedCleanup(t.onTestFinished);
  pauseDiscovery(vi.spyOn);
  const { start, store } = await unitCoordinationFixture(cleanup);
  const a = await start();
  const id = randomUUID();

  const held = await store.create(
    record(id, a.coordinator.snapshot.conversation!.cwd),
  );

  cleanup(() => held.close());

  await writeFile(
    join(store.root, 'conversations', id, 'state.json'),
    '{broken',
  );

  const input = await a.coordination.context();
  assert.deepEqual(input.snapshot.peers, []);
  assert.deepEqual(input.snapshot.reservations, []);
  assert.ok(input.snapshot.error);
  assert.match(input.instructions, /Before starting a new task/);
  assert.match(input.context, /Coordination is unavailable/);
  assert.match(input.context, /Claim coordination is required/);
  assert.doesNotMatch(input.context, /New work needs no claim/);
});

for (const owned of ['active claim', 'recorded suggestion']) {
  test(`a solo ${owned} retains release instructions and its reservation`, async (t) => {
    const cleanup = orderedCleanup(t.onTestFinished);
    const { start, registry } = await unitCoordinationFixture(cleanup);
    const a = await start();

    if (owned === 'active claim')
      assert.equal((await a.claim()).kind, 'claimed');
    else {
      const choosing = await selectionTurn(cleanup, a);
      const { ticket } = await choosing.select();
      await choosing.recommend(ticket.id);
      await choosing.finish();
    }

    const before = await registry.claims();
    assert.equal(before.length, 1);
    const input = await a.coordination.context();
    assert.deepEqual(input.snapshot.ownClaim, before[0]);
    assert.match(input.instructions, /--release <claim-id>/);
    assert.match(input.instructions, /--release <claim-id> --reference/);

    assert.match(
      input.instructions,
      /preserves the continuing task and stops automatic handling/,
    );

    assert.match(
      input.instructions,
      /release only after the task and its delegated work have ended/,
    );

    assert.match(
      input.instructions,
      /--cancel-selection removes only its selection ticket/,
    );

    assert.match(input.instructions, /--claim/);
    const promotion = /Promote its suggestion to an active claim/;

    if (owned === 'active claim')
      assert.doesNotMatch(input.instructions, promotion);
    else assert.match(input.instructions, promotion);

    assert.match(input.context, /New work needs no claim/);
    assert.deepEqual(await registry.claims(), before);
    await a.coordinator.releaseTask();
    assert.deepEqual(await registry.claims(), []);

    assert.doesNotMatch(
      (await a.coordination.context()).instructions,
      /--release/,
    );
  });
}

const solo: CoordinationSnapshot = {
  peers: [],
  reservations: [],
  unregistered: [],
};

const peer: CoordinationSnapshot['peers'][number] = {
  presence: {
    id: 'peer-session',
    title: 'Peer',
    cwd: '/work/peer',
    agent: 'claude',
    version: 1,
    project: 'projects/p',
    activation: randomUUID(),
    process: { pid: 1, started: 'Mon Nov 16 20:03:38 2026' },
    phase: 'idle',
    requests: 0,
    familiars: 0,
    brews: 0,
    openedAt: 1,
    updatedAt: 1,
  },
};

const joined: CoordinationSnapshot = { ...solo, peers: [peer] };
const settled = () => new Promise((resolve) => setImmediate(resolve));

/** drives the watcher with hand-written snapshots; `publish` resolves once its steers have settled, unless `reply` holds one. */
function watched(
  initial: CoordinationSnapshot,
  reply: () => Promise<boolean> = () => Promise.resolve(true),
) {
  const steers: string[] = [];
  const listeners = new Set<() => void>();
  const source = { snapshot: initial };

  const watch = watchClaimPolicy(
    {
      get snapshot() {
        return source.snapshot;
      },
      subscribe: (listener) => {
        listeners.add(listener);

        return () => listeners.delete(listener);
      },
      commandPrefixes: () => ({ control: 'control', familiar: 'familiar' }),
    },
    initial,
    (text) => {
      steers.push(text);

      return reply();
    },
  );

  return {
    steers,
    stop: () => watch?.stop(),
    publish: async (snapshot: CoordinationSnapshot) => {
      source.snapshot = snapshot;

      for (const listener of listeners) listener();

      await settled();
    },
    delivered: async (snapshot: CoordinationSnapshot) => {
      watch?.delivered(snapshot);
      await settled();
    },
  };
}

/** holds the watcher's first steer until `settle` answers it; later steers are accepted. */
function heldSteer() {
  const first = Promise.withResolvers<boolean>();
  const replies = [first.promise];

  return {
    reply: () => replies.shift() ?? Promise.resolve(true),
    settle: async (accepted: boolean) => {
      first.resolve(accepted);
      await settled();
    },
  };
}

test('a turn that starts on a failure gets no update when it recovers alone', async () => {
  const turn = watched({
    ...solo,
    error: 'Coordination discovery failed: EACCES: permission denied.',
  });

  await turn.publish(solo);
  turn.stop();
  assert.deepEqual(turn.steers, []);
});

test('owners that vanish during a failure are released only once it clears', async () => {
  const turn = watched({ ...solo, peers: [peer] });

  await turn.publish({
    ...solo,
    error: 'Coordination discovery failed: EACCES: permission denied.',
  });

  assert.deepEqual(turn.steers, []);
  await turn.publish(solo);
  turn.stop();
  assert.equal(turn.steers.length, 1);
  assert.match(turn.steers[0]!, /Discovery found no other live session/);
});

test('an owner listed beside a failure enables claims at once and is named', async () => {
  const turn = watched(solo);

  await turn.publish({
    peers: [peer],
    reservations: [
      {
        status: 'unattended',
        claim: {
          id: randomUUID(),
          owner: { conversation: 'gone', project: 'projects/p' },
          references: ['task:projects/p:reserved'],
          summary: 'Reserved work',
          createdAt: 1,
        },
      },
    ],
    unregistered: [
      {
        id: 'legacy-session',
        title: 'Legacy',
        cwd: '/work/legacy',
        agent: 'codex',
      },
    ],
    error: 'Coordination discovery failed: EACCES: permission denied.',
  });

  turn.stop();
  assert.equal(turn.steers.length, 1);
  const [header, status, owners] = turn.steers[0]!.split('\n');
  assert.equal(header, 'Witch coordination update:');
  assert.match(status!, /^Claim coordination is required/);

  assert.match(
    status!,
    /Start new claimed work only after a --peers --json query succeeds/,
  );

  assert.match(owners!, /peer-session/);
  assert.match(owners!, /task:projects\/p:reserved/);
  assert.match(owners!, /legacy-session/);
});

test('delivered context that carried the current policy sends nothing', async () => {
  const turn = watched(solo);
  await turn.publish(joined);
  await turn.delivered(joined);
  turn.stop();
  assert.equal(turn.steers.length, 1);
});

test('context delivered during a refused steer is followed by the current policy', async () => {
  const steer = heldSteer();
  const turn = watched(solo, steer.reply);
  await turn.publish(joined);
  await turn.delivered(solo);
  await steer.settle(false);
  turn.stop();
  assert.equal(turn.steers.length, 2);

  for (const text of turn.steers)
    assert.match(
      text,
      /^Witch coordination update:\nClaim coordination is required/,
    );
});

test('context delivered during a steer with the same policy sends nothing more', async () => {
  const steer = heldSteer();
  const turn = watched(solo, steer.reply);
  await turn.publish(joined);
  await turn.delivered(joined);
  await steer.settle(true);
  turn.stop();
  assert.equal(turn.steers.length, 1);
});

test('context delivered during an accepted steer is followed by the current policy', async () => {
  const steer = heldSteer();
  const turn = watched(joined, steer.reply);
  await turn.publish(solo);
  // the later record matches the steer, which must not settle what the agent read last
  await turn.delivered(joined);
  await turn.delivered(solo);
  await steer.settle(true);
  turn.stop();
  assert.equal(turn.steers.length, 2);

  for (const text of turn.steers)
    assert.match(
      text,
      /^Witch coordination update:\nDiscovery found no other live session/,
    );
});
