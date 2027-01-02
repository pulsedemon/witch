import assert from 'node:assert/strict';
import { test, vi } from 'vitest';
import { createElement } from 'react';
import type { BackgroundCommand } from '../../src/agents/types.js';
import { updateBackgroundActivity } from '../../src/core/background-activity.js';
import type { Snapshot, TimedSubagent } from '../../src/core/snapshot.js';
import { App } from '../../src/ui/App.js';
import {
  show,
  fake,
  approval,
  composerReady,
  draft,
  openCommand,
  settle,
  DOWN,
  ENTER,
  SHIFT_ENTER,
} from '../fixtures/ui.js';
import { until } from '../fixtures/within.js';

// /ex runs from the list; a trailing space opens no list, so /quit resolves as an alias in submit
for (const typed of ['/ex', '/quit '])
  test(`${typed.trim()} exits without sending a prompt`, async () => {
    const { app, calls } = fake({});
    let exits = 0;

    const ui = show(
      createElement(App, {
        coordinator: app,
        onExit: () => {
          exits++;
        },
      }),
    );

    try {
      await composerReady(ui);
      await draft(ui, typed);
      ui.stdin.write('\r');
      await until('the exit', () => exits === 1);
      assert.deepEqual(calls, []);
    } finally {
      ui.unmount();
    }
  });

test('/restart restarts without exiting or sending a prompt', async () => {
  const { app, calls } = fake({});
  let exits = 0;
  let restarts = 0;

  const ui = show(
    createElement(App, {
      coordinator: app,
      onExit: () => {
        exits++;
      },
      onRestart: () => {
        restarts++;
      },
    }),
  );

  try {
    await composerReady(ui);
    await draft(ui, '/restart');
    ui.stdin.write('\r');
    await until('the restart', () => restarts === 1);
    assert.equal(exits, 0);
    assert.deepEqual(calls, []);
  } finally {
    ui.unmount();
  }
});

const brew = {
  id: 'b1',
  description: 'ls a*b*c https://example.com/?a=1&b=2',
  status: 'running',
  startedAt: 0,
} satisfies BackgroundCommand;

const familiar = {
  id: 's1',
  name: 'plan-review',
  kind: '',
  status: 'running',
  startedAt: 0,
  rows: { start: 'r1' },
} satisfies TimedSubagent;

const running = {
  backgroundCommands: [brew],
  subagents: [
    familiar,
    {
      id: 's2',
      name: 'finished',
      kind: '',
      status: 'completed',
      startedAt: 0,
      rows: { start: 'r2' },
    },
  ],
} satisfies Partial<Snapshot>;

const warning = 'A restart stops this running work:';
const goAhead = 'To go ahead';

/** renders App over running work, counting restarts. */
function restarting(
  snapshot: Partial<Snapshot> = running,
  ...size: [columns?: number, rows?: number]
) {
  const { app, calls, coordinator } = fake(snapshot);
  const state = { restarts: 0 };

  const ui = show(
    createElement(App, {
      coordinator: app,
      onExit: () => {},
      onRestart: () => {
        state.restarts++;
      },
    }),
    ...size,
  );

  return { ui, calls, coordinator, state };
}

/** renders App over a one-row brew and one whose entry is taller than the page, so no single frame shows all of it. */
const restartingTall = () =>
  restarting(
    {
      backgroundCommands: [
        { ...brew, id: 'b2', description: 'job-first' },
        {
          ...brew,
          id: 'b3',
          description: Array.from(
            { length: 400 },
            (_, part) => `part-${part}`,
          ).join(' '),
        },
      ],
    },
    100,
    20,
  );

const PAGE_DOWN = '\u001b[6~';

/** sends a scroll key and waits for the frame that shows the moved page. */
async function scroll(ui: ReturnType<typeof show>, key: string) {
  const shown = ui.text();
  ui.stdin.write(key);
  await ui.rendered('the moved page', () => ui.text() !== shown);
}

/** closes the open page, then types /restart into the composer and submits it. */
async function repeatRestart(ui: ReturnType<typeof show>) {
  ui.stdin.write('\u001b');
  await composerReady(ui);
  await draft(ui, '/restart');
  ui.stdin.write('\r');
}

test('/restart lists running brews and familiars on a page, and accepts a repeat across command updates', async () => {
  const { ui, calls, state, coordinator } = restarting({
    ...running,
    backgroundCommands: [
      brew,
      {
        ...brew,
        id: 'waiting',
        description: 'pending brew',
        awaitingExit: true,
      },
    ],
  });

  try {
    await composerReady(ui);
    await openCommand(ui, '/restart', warning);
    const page = ui.text();

    // as written: Markdown would drop the asterisks, and an escape would land in the address
    assert.match(
      page,
      /^ {3}background command ls a\*b\*c https:\/\/example\.com\/\?a=1&b=2 *$/m,
    );

    assert.ok(!page.includes('pending brew'));
    assert.match(page, /running background\s+command or familiar/);
    assert.match(page, /^ {3}familiar plan-review *$/m);
    assert.ok(!page.includes('finished'));
    assert.ok(!page.includes('did not run'));
    assert.equal(state.restarts, 0);

    for (const awaitingExit of [false, true, false]) {
      const update = updateBackgroundActivity(
        coordinator.snapshot,
        {
          type: 'command',
          command: { ...brew, familiars: [familiar.id], awaitingExit },
        },
        '/work',
      );

      coordinator.publish(update!.state);
    }

    await repeatRestart(ui);
    await until('the restart', () => state.restarts === 1);
    assert.deepEqual(calls, []);
  } finally {
    ui.unmount();
  }
});

test('/restart warns for a command Codex has yet to list, and counts it once listed', async () => {
  const unlisted = { description: 'unlisted job' };

  const { ui, coordinator, state } = restarting({
    unlistedCommands: [unlisted],
  });

  const listed = (run: typeof unlisted) =>
    coordinator.publish({
      unlistedCommands: [],
      backgroundCommands: [
        { ...brew, id: 'u', description: 'listed job', unlisted: run },
      ],
    });

  try {
    await composerReady(ui);
    await openCommand(ui, '/restart', warning);

    assert.match(
      ui.text(),
      /^ {3}unconfirmed background command unlisted job/m,
    );

    assert.equal(state.restarts, 0);
    // a replacement under the same id is a run the page never showed
    listed({ ...unlisted });
    ui.stdin.write('\u001b');
    await composerReady(ui);
    await openCommand(ui, '/restart', warning);
    assert.equal(state.restarts, 0);

    coordinator.publish({
      unlistedCommands: [unlisted],
      backgroundCommands: [],
    });

    ui.stdin.write('\u001b');
    await composerReady(ui);
    await openCommand(ui, '/restart', warning);
    assert.equal(state.restarts, 0);
    listed(unlisted);
    await repeatRestart(ui);
    await until('the restart', () => state.restarts === 1);
  } finally {
    ui.unmount();
  }
});

test("a repeated /restart warns again for a brew replaced under its id and for a familiar's new run", async () => {
  const { ui, coordinator, state } = restarting();

  // the replacement brew matches the first field for field, as one started in the same millisecond does
  const updates: Partial<Snapshot>[] = [
    { backgroundCommands: [{ ...brew }] },
    { subagents: [{ ...familiar, rows: { start: 'r3' } }] },
  ];

  try {
    await composerReady(ui);
    await openCommand(ui, '/restart', warning);

    for (const update of updates) {
      coordinator.publish(update);
      ui.stdin.write('\u001b');
      await composerReady(ui);
      await openCommand(ui, '/restart', warning);
      assert.equal(state.restarts, 0);
    }

    await repeatRestart(ui);
    await until('the restart', () => state.restarts === 1);
  } finally {
    ui.unmount();
  }
});

test("/restart's warning replaces an open page and lists the commands it dropped as typed", async () => {
  const { ui, calls, state } = restarting();

  try {
    await composerReady(ui);
    await draft(ui, '/help /restart /review "a  b');
    ui.stdin.write(SHIFT_ENTER);
    ui.stdin.write('c.md" a*b*c.md');
    await ui.rendered('the second line', () => ui.text().includes('a*b*c.md'));
    ui.stdin.write(ENTER);

    await ui.rendered('the dropped command', () =>
      ui.text().includes('These commands did not run:'),
    );

    const page = ui.text();
    assert.ok(page.includes(warning));
    // as typed: one space or an indent inside the quotes would name another file
    assert.match(page, /^ {3}\/review "a {2}b *\n c\.md" a\*b\*c\.md *$/m);
    assert.ok(!page.includes('Keyboard help'));
    assert.equal(state.restarts, 0);
    assert.deepEqual(calls, []);
  } finally {
    ui.unmount();
  }
});

test('a /restart repeated before a frame shows its warning warns again and lists what that warning dropped', async () => {
  const { ui, coordinator, state } = restarting();
  const compacting = Promise.withResolvers<boolean>();
  let compactions = 0;

  Object.assign(coordinator, {
    compact: () => {
      compactions++;

      return compacting.promise;
    },
  });

  try {
    await composerReady(ui);
    await draft(ui, '/compact /restart /review a.md');
    ui.stdin.write('\r');
    await until('the compaction', () => compactions === 1);
    compacting.resolve(true);

    // microtasks alone: the batch reaches /restart, whose page React commits in a later task
    for (
      let turn = 0;
      coordinator.snapshot.commandsPending && turn < 100;
      turn++
    )
      await Promise.resolve();

    assert.equal(coordinator.snapshot.commandsPending, false);
    assert.ok(!ui.text().includes(warning));
    ui.stdin.write('/restart');
    ui.stdin.write('\r');
    await ui.rendered('the warning', () => ui.text().includes(warning));
    assert.equal(state.restarts, 0);
    // the unseen warning was the only record of the command it dropped
    assert.match(ui.text(), /^ {3}\/review a\.md *$/m);
    await repeatRestart(ui);
    await until('the restart', () => state.restarts === 1);
  } finally {
    ui.unmount();
  }
});

test('a later warning lists only the dropped commands the last one had not shown', async () => {
  // more rows than the page holds, so the dropped commands start below it
  const { ui, coordinator, state } = restarting(
    {
      backgroundCommands: Array.from({ length: 12 }, (_, job) => ({
        ...brew,
        id: `b${job}`,
        description: `job-${job}`,
      })),
    },
    100,
    20,
  );

  try {
    await composerReady(ui);
    await draft(ui, '/restart /review "a');
    ui.stdin.write(SHIFT_ENTER);
    ui.stdin.write('b.md" /peers');

    await ui.rendered('the second line', () =>
      ui.text().includes('b.md" /peers'),
    );

    ui.stdin.write(ENTER);
    await ui.rendered('the warning', () => ui.text().includes(warning));

    // a row at a time: once /review's last row shows, /peers is the row below the page
    while (!ui.text().includes('b.md"')) await scroll(ui, DOWN);

    assert.ok(!ui.text().includes('/peers'));

    coordinator.publish({
      backgroundCommands: [{ ...brew, id: 'late', description: 'job-late' }],
    });

    ui.stdin.write('\u001b');
    await composerReady(ui);
    await openCommand(ui, '/restart', 'job-late');
    assert.match(ui.text(), /^ {3}\/peers *$/m);
    assert.ok(!ui.text().includes('/review'));
    assert.equal(state.restarts, 0);
  } finally {
    ui.unmount();
  }
});

test('a repeated /restart warns again until frames have shown every row of each entry', async () => {
  const { ui, state } = restartingTall();

  try {
    await composerReady(ui);
    await openCommand(ui, '/restart', 'job-first');
    assert.ok(ui.text().includes('part-0 '));
    assert.ok(!ui.text().includes(goAhead));
    ui.stdin.write('\u001b');
    await composerReady(ui);
    await openCommand(ui, '/restart', 'job-first');
    assert.equal(state.restarts, 0);

    // a page at a time, so each row is on screen once
    while (!ui.text().includes(goAhead)) await scroll(ui, PAGE_DOWN);

    await repeatRestart(ui);
    await until('the restart', () => state.restarts === 1);
  } finally {
    ui.unmount();
  }
});

test('a request that covers the warning keeps the rows frames had shown of it', async () => {
  const { ui, coordinator, state } = restartingTall();

  try {
    await composerReady(ui);
    await openCommand(ui, '/restart', 'job-first');
    // past the tall entry's first rows, so only frames before the request showed them
    await scroll(ui, PAGE_DOWN);
    assert.ok(!ui.text().includes('part-0 '));
    coordinator.publish({ requests: [approval] });
    await ui.rendered('the approval', () => ui.text().includes(approval.title));
    coordinator.publish({ requests: [] });

    await ui.rendered(
      'the warning again',
      () => !ui.text().includes(approval.title),
    );

    while (!ui.text().includes(goAhead)) await scroll(ui, PAGE_DOWN);

    await repeatRestart(ui);
    await until('the restart', () => state.restarts === 1);
  } finally {
    ui.unmount();
  }
});

test('/restart shows no warning when no restart is available', async () => {
  const { app } = fake(running);
  const ui = show(createElement(App, { coordinator: app, onExit: () => {} }));

  try {
    await composerReady(ui);
    await draft(ui, '/restart');
    ui.stdin.write('\r');
    await settle();
    assert.ok(ui.text().includes('Ask the agent, or type /help'));
    assert.ok(!ui.text().includes(warning));
  } finally {
    ui.unmount();
  }
});

/** renders App, counting exits. */
function exiting(snapshot: Parameters<typeof fake>[0]) {
  const { app, calls } = fake(snapshot);
  const state = { exits: 0 };

  const ui = show(
    createElement(App, {
      coordinator: app,
      onExit: () => {
        state.exits++;
      },
    }),
  );

  return { ui, calls, state };
}

const hint = 'PRESS CTRL+C AGAIN TO EXIT';

for (const phase of ['idle', 'cleaning'] as const)
  test(`Ctrl+C while ${phase} asks for a second press, which exits`, async () => {
    const { ui, calls, state } = exiting({ phase });

    try {
      await composerReady(ui);
      ui.stdin.write('\u0003');
      await until('the exit hint', () => ui.text().includes(hint));
      assert.equal(state.exits, 0);
      ui.stdin.write('\u0003');
      await until('the exit', () => state.exits === 1);
      assert.ok(!calls.some(([call]) => call === 'interrupt'));
    } finally {
      ui.unmount();
    }
  });

test('Ctrl+C while running interrupts and keeps the composer text', async () => {
  const { ui, calls, state } = exiting({ phase: 'running' });

  try {
    await composerReady(ui);
    await draft(ui, 'draft text');
    ui.stdin.write('\u0003');
    await until('the interrupt', () => calls.length > 0);

    assert.deepEqual(
      calls.filter(([call]) => call === 'interrupt'),
      [['interrupt']],
    );

    assert.ok(ui.text().includes('draft text'));
    assert.equal(state.exits, 0);
  } finally {
    ui.unmount();
  }
});

test('Ctrl+C with text in the composer clears it without exiting', async () => {
  const { ui, state } = exiting({});

  try {
    await composerReady(ui);
    await draft(ui, 'draft text');
    ui.stdin.write('\u0003');

    await until(
      'the cleared composer',
      () => !ui.text().includes('draft text'),
    );

    assert.ok(!ui.text().includes(hint));
    assert.equal(state.exits, 0);
  } finally {
    ui.unmount();
  }
});

test('Ctrl+C in the error phase keeps the recovered prompts', async () => {
  const { ui, state } = exiting({ phase: 'error', draft: 'recovered prompt' });

  try {
    await until('the recovered prompt', () =>
      ui.text().includes('recovered prompt'),
    );

    ui.stdin.write('\u0003');
    await until('the exit hint', () => ui.text().includes(hint));
    assert.ok(ui.text().includes('recovered prompt'));
    assert.equal(state.exits, 0);
  } finally {
    ui.unmount();
  }
});

test('a second Ctrl+C after the window arms again instead of exiting', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const { ui, state } = exiting({});

  try {
    await composerReady(ui);
    ui.stdin.write('\u0003');
    await until('the exit hint', () => ui.text().includes(hint));
    vi.advanceTimersByTime(1000);
    await until('the hint expires', () => !ui.text().includes(hint));
    ui.stdin.write('\u0003');
    await until('the hint again', () => ui.text().includes(hint));
    assert.equal(state.exits, 0);
  } finally {
    ui.unmount();
  }
});

test('Ctrl+C while closing quits instead of interrupting again', async () => {
  const { app, coordinator, calls } = fake({});
  let exits = 0;

  const ui = show(
    createElement(App, {
      coordinator: app,
      onExit: () => {
        exits++;
      },
    }),
  );

  try {
    await composerReady(ui);
    coordinator.publish({ phase: 'closing' });
    await until('the closing frame', () => ui.text().includes('CLOSING'));
    ui.stdin.write('\u0003');
    await until('the exit', () => exits === 1);
    assert.ok(!calls.some(([call]) => call === 'interrupt'));
  } finally {
    ui.unmount();
  }
});

test('Escape interrupts merge cleanup without exiting', async () => {
  const { app, calls } = fake({ phase: 'cleaning' });
  let exits = 0;

  const ui = show(
    createElement(App, {
      coordinator: app,
      onExit: () => {
        exits++;
      },
    }),
  );

  try {
    await composerReady(ui);
    ui.stdin.write('\u001b');
    await until('the cleanup interrupt', () => calls.length > 0);
    assert.deepEqual(calls, [['interrupt']]);
    assert.equal(exits, 0);
  } finally {
    ui.unmount();
  }
});

for (const [name, input] of [
  ['Escape', '\u001b'],
  ['Ctrl+C', '\u0003'],
] as const)
  test(`${name} takes back a prompt queued behind a self-started run`, async () => {
    const { app, calls } = fake({
      phase: 'idle',
      nativeRunning: true,
      queue: ['queued prompt'],
      queueOwned: true,
    });

    let exits = 0;

    const ui = show(
      createElement(App, {
        coordinator: app,
        onExit: () => {
          exits++;
        },
      }),
    );

    try {
      await settle();
      ui.stdin.write(input);
      await until('the interrupt', () => calls.length > 0);
      assert.deepEqual(calls, [['interrupt']]);
      assert.equal(exits, 0);
    } finally {
      ui.unmount();
    }
  });

test('Ctrl+C arms exit once the queue behind a self-started run is no longer owned', async () => {
  const { ui, state, calls } = exiting({
    phase: 'idle',
    nativeRunning: true,
    queue: ['queued prompt'],
    queueOwned: false,
  });

  try {
    await settle();
    // the first press clears the draft the unowned queue came back as
    ui.stdin.write('\u0003');

    await until(
      'the cleared draft',
      () => !ui.text().includes('queued prompt'),
    );

    ui.stdin.write('\u0003');
    await until('the exit hint', () => ui.text().includes(hint));
    assert.ok(!calls.some(([call]) => call === 'interrupt'));
    assert.equal(state.exits, 0);
  } finally {
    ui.unmount();
  }
});

test('/restart skips a command awaiting its exit report', async () => {
  const { ui, state } = restarting({
    backgroundCommands: [{ ...brew, awaitingExit: true }],
  });

  try {
    await composerReady(ui);
    await draft(ui, '/restart');
    ui.stdin.write('\r');
    await until('the restart', () => state.restarts === 1);
  } finally {
    ui.unmount();
  }
});
