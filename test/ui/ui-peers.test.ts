import { setImmediate } from 'node:timers/promises';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { beforeEach, test, vi } from 'vitest';
import { createElement } from 'react';
import type { CoordinationSnapshot } from '../../src/core/coordination/coordination-state.js';
import { callControl } from '../../src/persistence/control.js';
import { SidebarView } from '../fixtures/ui.js';
import { App } from '../../src/ui/App.js';
import { coordinationText } from '../../src/ui/commands/peers.js';
import { writeControl } from '../../src/cli/cli-control.js';
import { TurnGate } from '../fixtures/agent.js';
import {
  serveControlRequests,
  unitCoordinationFixture,
  git,
  pauseDiscovery,
} from '../fixtures/coordination.js';
import { orderedCleanup } from '../fixtures/cleanup.js';
import { turns } from '../fixtures/coordinator.js';
import { selectionTurn } from '../fixtures/task-selection.js';
import { fake, forgedLink, show, sidebarTerminal } from '../fixtures/ui.js';
import { onChange, until, within } from '../fixtures/within.js';

beforeEach(() => serveControlRequests());

function peer(index: number): CoordinationSnapshot['peers'][number] {
  return {
    presence: {
      version: 1,
      id: `peer-${index}`,
      title: `Conversation ${index}`,
      cwd: `/work/checkout-${index}`,
      agent: `agent-${index}`,
      project: 'project',
      activation: randomUUID(),
      process: { pid: 123, started: 'Tue Oct 20 01:00:00 2026' },
      phase: 'idle',
      requests: index === 3 ? 1 : 0,
      familiars: 0,
      brews: 0,
      branch: `branch-${index}`,
      openedAt: index,
      updatedAt: 1,
    },
    claim: {
      id: randomUUID(),
      owner: { conversation: `peer-${index}`, project: 'project' },
      summary: `Task ${index}`,
      references: [`github:example/demo#${index + 1}`],
      createdAt: 1,
    },
  };
}

function peersApp(initial: CoordinationSnapshot) {
  const { app, coordinator, calls } = fake({});
  const listeners = new Set<() => void>();

  const coordination = {
    snapshot: initial,
    subscribe(listener: () => void) {
      listeners.add(listener);

      return () => listeners.delete(listener);
    },
  };

  Object.assign(coordinator, { coordination });

  return {
    app,
    coordinator,
    calls,
    publish(snapshot: CoordinationSnapshot) {
      coordination.snapshot = snapshot;

      for (const listener of listeners) listener();
    },
  };
}

const snapshot = (
  peers: CoordinationSnapshot['peers'],
): CoordinationSnapshot => ({
  peers,
  reservations: [],
  unregistered: [],
});

const sidebar = (text: string) =>
  text.split('\n').map((row) => row.slice(82).trimEnd());

const enter = (ui: ReturnType<typeof show>, text: string) => {
  ui.stdin.write(text);
  ui.stdin.write('\x1b[13u');
};

test('peer sidebar uses the task, agent, actual status and linked checkout on two rows and removes its empty heading', async () => {
  const claimed = peer(3),
    unclaimed = peer(1);

  delete unclaimed.claim;
  const fixture = peersApp(snapshot([claimed, unclaimed]));

  const ui = show(
    createElement(App, { coordinator: fixture.app, onExit() {} }),
    sidebarTerminal,
    30,
  );

  try {
    await until('peer rows', () => ui.text().includes('SESSIONS'));

    assert.deepEqual(sidebar(ui.text()).slice(0, 5), [
      'SESSIONS [2]',
      'Task 3',
      'agent-3 | waiting | checkout-3',
      'Conversation 1 (unclaimed)',
      'agent-1 | idle | checkout-1',
    ]);

    assert.ok(ui.frame().includes('https://github.com/example/demo/issues/4'));
    assert.ok(ui.frame().includes('vscode://file/work/checkout-3'));
    fixture.publish(snapshot([]));
    await until('empty heading removed', () => !ui.text().includes('SESSIONS'));
  } finally {
    ui.unmount();
  }
});

for (const [height, expected] of [
  [
    23,
    [
      'SESSIONS [5]',
      '+2 MORE',
      'Task 2',
      'agent-2 | idle | checkout-2',
      'Task 3',
      'agent-3 | waiting | checkout-3',
      'Task 4',
      'agent-4 | idle | checkout-4',
      'BREWS',
      '+3 MORE',
      'FAMILIARS [1]',
      '+1 MORE',
    ],
  ],
  [
    19,
    [
      'SESSIONS [5]',
      '+4 MORE',
      'Task 4',
      'agent-4 | idle | checkout-4',
      'BREWS',
      '+3 MORE',
      'FAMILIARS [1]',
      '+1 MORE',
    ],
  ],
  [16, ['BREWS', '+2 MORE', '● 0S | brew 3', 'FAMILIARS [1]', '+1 MORE']],
] as const) {
  test(`at ${height} rows peers preserve local group counts and the whole pentacle`, async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const fixture = peersApp(snapshot([0, 1, 2, 3, 4].map(peer)));

    fixture.coordinator.publish({
      backgroundCommands: [1, 2, 3].map((i) => ({
        id: String(i),
        description: `brew ${i}`,
        status: 'running' as const,
        startedAt: Date.now(),
      })),
      subagents: [
        {
          id: 'f',
          name: 'local familiar',
          kind: 'review',
          status: 'running',
          startedAt: Date.now(),
          rows: { start: 's' },
        },
      ],
    });

    const ui = show(
      createElement(SidebarView, { coordinator: fixture.app, height }),
      sidebarTerminal,
      height,
    );

    try {
      await until('sidebar frame', () =>
        /[⠁-⣿]/.test(sidebar(ui.text()).join('')),
      );

      const rows = sidebar(ui.text());
      assert.deepEqual(rows.slice(0, height - 11), expected);

      assert.ok(
        rows.slice(height - 11, height).every((row) => /[⠁-⣿]/.test(row)),
        rows.join('\n'),
      );
    } finally {
      ui.unmount();
    }
  });
}

test('peer labels cannot insert extra rows or forged terminal links', async () => {
  const changed = peer(2);
  changed.claim!.summary = forgedLink('x-evil:task', 'Title') + '\nnext';
  changed.presence.agent = 'agent\nname';
  const fixture = peersApp(snapshot([changed]));

  const ui = show(
    createElement(App, { coordinator: fixture.app, onExit() {} }),
    sidebarTerminal,
    25,
  );

  try {
    await until('peer shown', () => ui.text().includes('SESSIONS'));
    assert.ok(sidebar(ui.text())[1]!.startsWith('Title'));
    assert.match(sidebar(ui.text())[2]!, /^agent name \| idle \| checkout-2/);
    assert.ok(!ui.frame().includes('\x1b]8;;x-evil'));
  } finally {
    ui.unmount();
  }
});

test('the narrow peers page stays live and read-only during work and describes reservations without invented session fields', async () => {
  const first = peer(0),
    outside = peer(1).claim!,
    legacy = peer(2).presence;

  const fixture = peersApp({
    ...snapshot([first]),
    reservations: [{ claim: outside, status: 'owner-outside-project' }],
    unregistered: [legacy],
  });

  fixture.coordinator.publish({ phase: 'running' });

  const ui = show(
    createElement(App, { coordinator: fixture.app, onExit() {} }),
    100,
    40,
  );

  try {
    enter(ui, '/peers');

    await until('peer details', () =>
      ui.text().includes('Repository sessions'),
    );

    assert.ok(!ui.text().includes('SESSIONS'));
    assert.ok(ui.text().includes('branch-0'));
    assert.ok(ui.text().includes('/work/checkout-0'));
    assert.ok(ui.text().includes('owner outside project'));
    assert.ok(ui.text().includes('Conversation 2 | unregistered'));
    assert.ok(!ui.text().includes('branch-1'));
    assert.ok(!ui.text().includes('/work/checkout-1'));
    assert.deepEqual(fixture.calls, []);

    fixture.publish({
      ...snapshot([]),
      reservations: [{ claim: first.claim!, status: 'unattended' }],
    });

    await until(
      'live reservation',
      () => ui.text().includes('unattended') && !ui.text().includes('branch-0'),
    );

    assert.ok(ui.text().includes(first.claim!.id));
    fixture.publish({ ...snapshot([]), error: 'Unreadable ownership' });

    await until('unavailable', () =>
      ui.text().includes('Coordination unavailable: Unreadable ownership'),
    );

    assert.deepEqual(fixture.calls, []);
  } finally {
    ui.unmount();
  }
});

test('a real peer updates its summary and keeps its reservation across an origin change until closing', async (t) => {
  const cleanup = orderedCleanup(t.onTestFinished);
  const ticks = pauseDiscovery(vi.spyOn);
  const { root, start, registry } = await unitCoordinationFixture(cleanup);

  /** runs every session's discovery tick on each poll instead of waiting for its 2 s interval. */
  const discovered = (what: string, predicate: () => boolean) =>
    until(what, () => {
      for (const tick of ticks) tick();

      return predicate();
    });

  const a = await start(),
    b = await start('B');

  await start('C');
  await a.claim('task:original', 'Owner task');
  const owned = (await registry.claims())[0]!;

  const ui = show(
    createElement(App, { coordinator: b.coordinator, onExit() {} }),
    sidebarTerminal,
    30,
  );

  try {
    await discovered('real sidebar', () => ui.text().includes('Owner task'));
    assert.ok(!sidebar(ui.text()).join('\n').includes(' | C'));
    enter(ui, '/peers');

    await discovered('open page', () =>
      ui.text().includes('Repository sessions'),
    );

    await a.claim('task:original', 'Updated live task');

    await discovered('live summary', () =>
      ui.text().includes('Updated live task'),
    );

    await git(
      '-C',
      join(root, 'A'),
      'remote',
      'set-url',
      'origin',
      join(root, 'other'),
    );

    assert.equal((await a.claim('task:different')).kind, 'error');

    await discovered(
      'outside owner',
      () =>
        ui.text().includes('owner outside project') &&
        !sidebar(ui.text()).join('\n').includes('Updated live task'),
    );

    assert.equal((await b.query()).reservations[0]!.claim.id, owned.id);
    ui.resize(100);

    await discovered(
      'narrow same claim',
      () => !ui.text().includes('SESSIONS') && ui.text().includes(owned.id),
    );

    await a.coordinator.close();
    await discovered('claim removed live', () => !ui.text().includes(owned.id));
    assert.ok(!ui.text().includes('Updated live task'));
    assert.equal((await b.claim('task:original')).kind, 'claimed');
  } finally {
    ui.unmount();
  }
});

test('task release refuses running or background work in chat without changing phase or stopping queued prompts, and then releases only this conversation', async (t) => {
  const cleanup = orderedCleanup(t.onTestFinished);
  const { start, registry } = await unitCoordinationFixture(cleanup);

  const a = await start(),
    b = await start('B');

  await a.claim('task:mine', 'My current task');
  await b.claim('task:theirs', 'Other current task');
  const own = (await a.query()).ownClaim!;

  const ui = show(
    createElement(App, { coordinator: a.coordinator, onExit() {} }),
    100,
    30,
  );

  const gate = new TurnGate();
  a.a.gate = gate;
  a.a.refuseSteer = true;
  const sending = a.coordinator.send('Held work');

  try {
    await within(gate.entered, 'held turn');
    await a.coordinator.send('queued followup');

    await until('queued followup', () =>
      ui.text().includes('❯ queued followup'),
    );

    enter(ui, '/task release');
    await until('idle refusal', () => ui.text().includes('Wait for idle'));
    assert.ok(!ui.text().includes('Current task'), ui.text());
    assert.equal(a.coordinator.snapshot.error, undefined);
    assert.equal(a.coordinator.snapshot.phase, 'running');
    assert.deepEqual((await a.query()).ownClaim, own);
    gate.open();
    await sending;

    assert.deepEqual(turns(a.a), [
      ['Held work', undefined],
      ['queued followup', undefined],
    ]);

    a.a.sessions.at(-1)!.options.onEvent({
      type: 'command',
      command: {
        id: 'brew',
        description: 'Work',
        status: 'running',
        startedAt: 0,
      },
    });

    enter(ui, '/task release');

    await until('background refusal', () =>
      ui.text().includes('Stop the running familiars'),
    );

    assert.equal(a.coordinator.snapshot.phase, 'idle');
    assert.deepEqual((await a.query()).ownClaim, own);

    a.a.sessions.at(-1)!.options.onEvent({
      type: 'command',
      command: {
        id: 'brew',
        description: 'Work',
        status: 'completed',
        startedAt: 0,
      },
    });

    enter(ui, '/task release');
    await until('released own', () => ui.text().includes('No task claimed.'));

    assert.deepEqual(
      (await registry.claims()).map((c) => c.summary),
      ['Other current task'],
    );

    assert.equal(
      (await callControl(await b.binding(), { kind: 'peers' })).kind,
      'peers',
    );
  } finally {
    gate.open();
    await sending;
    ui.unmount();
  }
});

test('a refused /task take stays in chat and leaves queued prompts runnable', async (t) => {
  const cleanup = orderedCleanup(t.onTestFinished);
  const { start } = await unitCoordinationFixture(cleanup);
  const a = await start();

  const ui = show(
    createElement(App, { coordinator: a.coordinator, onExit() {} }),
    100,
    30,
  );

  const gate = new TurnGate();
  a.a.gate = gate;
  a.a.refuseSteer = true;
  const sending = a.coordinator.send('Held work');

  try {
    await within(gate.entered, 'held turn');
    await a.coordinator.send('queued followup');

    await onChange(
      ui.onFrame,
      () => ui.text().includes('❯ queued followup'),
      'queued followup',
    );

    await setImmediate();
    enter(ui, '/task take task:other');

    await onChange(
      ui.onFrame,
      () =>
        ui
          .text()
          .includes(
            'Wait for idle and resolve memory recovery before taking a task.',
          ),
      'idle refusal',
    );

    assert.ok(!ui.text().includes('Current task'), ui.text());
    assert.equal(a.coordinator.snapshot.error, undefined);
    gate.open();
    await sending;

    assert.deepEqual(turns(a.a), [
      ['Held work', undefined],
      ['queued followup', undefined],
    ]);
  } finally {
    gate.open();
    await sending;
    ui.unmount();
  }
});

test('queue and suggestion rows preserve task links and detailed activity status', async () => {
  const choosing = peer(1),
    queued = peer(2),
    suggested = peer(3);

  for (const [entry, position] of [
    [choosing, 1],
    [queued, 2],
  ] as const) {
    delete entry.claim;
    entry.presence.phase = 'running';

    entry.selection = {
      ticket: {
        id: randomUUID(),
        owner: {
          conversation: entry.presence.id,
          project: entry.presence.project,
        },
        activation: entry.presence.activation,
        turn: randomUUID(),
      },
      position,
    };
  }

  suggested.presence.requests = 0;
  suggested.presence.brews = 1;
  suggested.claim!.process = suggested.presence.process;
  suggested.claim!.suggestion = { selection: randomUUID() };
  const fixture = peersApp(snapshot([choosing, queued, suggested]));

  const ui = show(
    createElement(App, { coordinator: fixture.app, onExit() {} }),
    sidebarTerminal,
    40,
  );

  try {
    await until('queue sidebar', () => ui.text().includes('queued #2'));

    assert.deepEqual(sidebar(ui.text()).slice(0, 7), [
      'SESSIONS [3]',
      'Conversation 1',
      'agent-1 | choosing | checkout-1',
      'Conversation 2',
      'agent-2 | queued #2 | checkout-2',
      'Task 3',
      'agent-3 | suggested | checkout-3',
    ]);

    enter(ui, '/peers');

    await until('detailed queue', () =>
      ui.text().includes('Repository sessions'),
    );

    assert.ok(ui.text().includes('agent-1 | choosing | running'));
    assert.ok(ui.text().includes('agent-2 | queued #2 | running'));
    assert.ok(ui.text().includes('agent-3 | suggested | background'));
    assert.ok(ui.text().includes('Suggested task'));
    assert.ok(ui.frame().includes('https://github.com/example/demo/issues/4'));
  } finally {
    ui.unmount();
  }
});

test('task selection advances live and suggested ownership stays visible at narrow width', async (t) => {
  const cleanup = orderedCleanup(t.onTestFinished);
  const f = await unitCoordinationFixture(cleanup);
  await f.checkout('D');

  const a = await f.start(),
    b = await f.start('B'),
    c = await f.start('D');

  const first = await selectionTurn(cleanup, a),
    second = await selectionTurn(cleanup, b),
    third = await selectionTurn(cleanup, c);

  const head = await first.select(),
    queued = await second.select();

  await third.select();
  await b.query();

  const ui = show(
    createElement(App, { coordinator: b.coordinator, onExit() {} }),
    sidebarTerminal,
    40,
  );

  try {
    enter(ui, '/task');
    await until('queued task view', () => ui.text().includes('Queued #2'));
    assert.ok(ui.text().includes(queued.ticket.id));
    await first.recommend(head.ticket.id);
    await first.finish();
    await b.query();

    await until('live advancement', () =>
      ui.text().includes('Choosing next task'),
    );

    assert.ok(ui.text().includes(queued.ticket.id));
    ui.stdin.write('\x1b');
    await until('task page closed', () => !ui.text().includes('Current task'));
    enter(ui, '/peers');
    await until('suggested peer', () => ui.text().includes('Suggested task'));
    assert.ok(ui.text().includes('queued #2'));
    assert.ok(ui.frame().includes('https://github.com/acme/queue/issues/17'));
    ui.resize(100);
    await until('narrow peers', () => !ui.text().includes('SESSIONS'));
    assert.ok(ui.text().includes('Suggested task'));
    assert.ok(ui.text().includes('Issue 17'));
  } finally {
    ui.unmount();
  }
});

test("/task take shows the idle owner's claim in this conversation's task view", async (t) => {
  const cleanup = orderedCleanup(t.onTestFinished);
  const ticks = pauseDiscovery(vi.spyOn);
  const { start, registry } = await unitCoordinationFixture(cleanup);

  const a = await start(),
    b = await start('B');

  await a.claim('task:shared', 'Shared work');

  const ui = show(
    createElement(App, { coordinator: b.coordinator, onExit() {} }),
    100,
    30,
  );

  try {
    enter(ui, '/task take task:shared');

    await until('transfer request', async () =>
      (await registry.claims()).some((claim) => claim.transfer),
    );

    ticks[0]!();
    await until('moved claim shown', () => ui.text().includes('Shared work'));

    assert.equal(
      (await registry.claims())[0]!.owner.conversation,
      b.coordinator.snapshot.conversation!.id,
    );
  } finally {
    ui.unmount();
  }
});

test('/task and /peers show a suggestion beside the active claim, and /task shows the queue position with both', () => {
  const owner = peer(1);
  const own = { ...owner.claim!, owner: { ...owner.claim!.owner } };

  const suggestion = {
    ...own,
    id: randomUUID(),
    summary: 'Next issue',
    references: ['github:example/demo#9'],
    suggestion: { selection: randomUUID() },
  };

  const ticket = {
    id: randomUUID(),
    owner: own.owner,
    activation: randomUUID(),
    turn: randomUUID(),
  };

  const task = coordinationText(
    {
      ...snapshot([]),
      ownClaim: own,
      ownSuggestion: suggestion,
      ownSelection: { ticket, position: 2 },
    },
    'task',
  );

  const rows = task.split('\n');
  assert.ok(rows.includes('Queued #2 for task selection'));
  assert.ok(rows.includes('Task 1'));
  assert.ok(rows.includes('Suggested task'));
  assert.ok(rows.includes('Next issue'));
  assert.ok(rows.includes(`Claim: ${own.id}`));
  assert.ok(rows.includes(`Claim: ${suggestion.id}`));
  assert.equal(rows.filter((row) => row === 'Suggested task').length, 1);

  const peers = coordinationText(
    snapshot([{ ...owner, claim: own, suggestion }]),
    'peers',
  ).split('\n');

  assert.ok(peers.includes(`Claim: ${own.id}`));
  assert.ok(peers.includes(`Claim: ${suggestion.id}`));
  assert.ok(peers.includes('Suggested task'));
  assert.ok(peers.includes('agent-1 | idle | branch-1'));
});

test('--peers text lists the suggestion beside its own and a peer active claim', () => {
  const owner = peer(1);

  const own = {
    ...owner.claim!,
    id: randomUUID(),
    summary: 'Own pull request',
  };

  const suggested = (summary: string) => ({
    ...own,
    id: randomUUID(),
    summary,
    suggestion: { selection: randomUUID() },
  });

  const mine = suggested('Own next issue');
  const theirs = suggested('Peer next issue');

  const write = vi
    .spyOn(process.stdout, 'write')
    .mockImplementation(() => true);

  try {
    writeControl(
      {
        kind: 'peers',
        snapshot: {
          ...snapshot([{ ...owner, suggestion: theirs }]),
          ownClaim: own,
          ownSuggestion: mine,
        },
      },
      false,
    );

    assert.deepEqual(String(write.mock.calls[0]![0]).split('\n').slice(0, 4), [
      `Current task: Own pull request (${own.id})`,
      `Suggested task: Own next issue (${mine.id})`,
      'Task 1 | agent-1 | idle | /work/checkout-1 | peer-1',
      `Suggested task: Peer next issue (${theirs.id})`,
    ]);
  } finally {
    write.mockRestore();
  }
});
