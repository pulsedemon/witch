import assert from 'node:assert/strict';
import { beforeEach, test, vi } from 'vitest';
import { createElement } from 'react';
import { App } from '../../src/ui/App.js';
import { sidebarWidth } from '../../src/ui/status/sidebar-layout.js';
import type { UserRequest } from '../../src/agents/types.js';
import {
  show,
  fake,
  ENTER,
  DOWN,
  CTRL_P,
  approval,
  commands,
  openCommand,
  composerReady,
  settle,
  requestReady,
} from '../fixtures/ui.js';
import { eventually, until } from '../fixtures/within.js';

// the App's timers keep real pace, so only the 500 ms in which a new request ignores keys is stepped
beforeEach(() => {
  vi.useFakeTimers({
    toFake: ['setTimeout', 'clearTimeout'],
    shouldAdvanceTime: true,
  });
});

/** a clock only the test advances, so a guard's deadline can't pass under load. a published snapshot renders after a 40 ms advance. */
const frozenClock = () =>
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

const fileApproval = (id: string, title: string): UserRequest => ({
  ...approval,
  id,
  title,
  detail: 'reason: review this change\ngrant_root: /work',
  diff: [
    {
      path: '/work/new.txt',
      kind: 'add',
      hunks: [
        {
          oldStart: 0,
          newStart: 1,
          lines: Array.from({ length: 45 }, (_, i) => `+${title}_${i + 1}`),
        },
      ],
    },
  ],
});

test('a short question keeps its selected option visible and submits that option', async () => {
  const { app, calls } = fake({
    requests: [
      {
        id: 'q',
        kind: 'question',
        title: 'Question',
        detail: '',
        questions: [
          { id: 'answer', title: 'Choose one', options: ['first', 'second'] },
        ],
      },
    ],
  });

  const ui = show(createElement(App, { coordinator: app, onExit() {} }), 20, 8);

  try {
    await until('first visible option', () => ui.text().includes('› 1. first'));
    await requestReady();
    ui.stdin.write(DOWN);

    await until('second visible option', () =>
      ui.text().includes('› 2. second'),
    );

    assert.equal(ui.text().split('\n').length, 8);
    ui.stdin.write(ENTER);
    await until('selected answer', () => calls.length > 0);

    assert.deepEqual(calls, [
      ['respond', 'q', { decision: 'accept', answers: { answer: ['second'] } }],
    ]);
  } finally {
    ui.unmount();
  }
});

for (const height of [8, 12]) {
  test(`a free-form question stays visible at 20 by ${height}`, async ({
    signal,
  }) => {
    const { app, calls } = fake({
      requests: [
        {
          id: 'q',
          kind: 'question',
          title: 'Question',
          detail: '',
          questions: [{ id: 'name', title: 'What is your name?', options: [] }],
        },
      ],
    });

    const ui = show(
      createElement(App, { coordinator: app, onExit() {} }),
      20,
      height,
    );

    try {
      await until('question text', () =>
        ui.text().includes('What is your name?'),
      );

      await requestReady();
      // keys reaching the input before it commits as active are dropped, so probes confirm it first; deleting one per probe
      // sent clears every one it took, since deleting from an empty input does nothing
      let probes = 0;

      await eventually(signal, 'an active input', () => {
        if (ui.text().includes('~')) return true;

        ui.stdin.write('~');
        probes++;

        return false;
      });

      for (let i = 0; i < probes; i++) ui.stdin.write('\u007f');

      await eventually(
        signal,
        'cleared probes',
        () => !ui.text().includes('~'),
      );

      ui.stdin.write('Ada' + ENTER);
      await eventually(signal, 'typed answer', () => calls.length > 0);

      assert.deepEqual(calls, [
        ['respond', 'q', { decision: 'accept', answers: { name: ['Ada'] } }],
      ]);
    } finally {
      ui.unmount();
    }
  });
}

test('a question preserves manual scrolling across resize and follows a changed selection', async () => {
  const { app } = fake({
    requests: [
      {
        id: 'q',
        kind: 'question',
        title: 'Question',
        detail: '',
        questions: [
          {
            id: 'choice',
            title: 'Pick one',
            options: Array.from(
              { length: 90 },
              (_, i) =>
                `option ${i + 1} with a description that wraps in a narrow window`,
            ),
          },
        ],
      },
    ],
  });

  const ui = show(createElement(App, { coordinator: app, onExit() {} }));
  const firstOption = () => ui.text().match(/\d+\. option \d+/)?.[0];

  try {
    await until('question options', () => firstOption() === '1. option 1');
    await requestReady();
    ui.stdin.write('\u001b[6~');
    await until('next page', () => firstOption() === '29. option 29');

    for (const [width, height] of [
      [100, 35],
      [20, 40],
      [100, 40],
    ] as const) {
      ui.resize(width, height);

      await until(
        'resized question',
        () =>
          ui.text().split('\n').length === height &&
          ui.text().includes('option 29 with a description') ===
            (width === 100),
      );

      assert.equal(firstOption(), '29. option 29');
    }

    ui.stdin.write(DOWN);
    await until('changed selection', () => ui.text().includes('› 2. option 2'));
  } finally {
    ui.unmount();
  }
});

for (const [width, allow, decline] of [
  [1, 'A', 'D'],
  [3, 'All', 'Dec'],
] as const) {
  test(`an approval distinguishes the selected decision at ${width} columns`, async () => {
    const { app, calls } = fake({ requests: [approval] });

    const ui = show(
      createElement(App, { coordinator: app, onExit() {} }),
      width,
      1,
    );

    try {
      await until('allow selection', () => ui.text() === allow);
      await requestReady();
      ui.stdin.write(DOWN);
      await until('decline selection', () => ui.text() === decline);
      ui.stdin.write(ENTER);
      await until('declined', () => calls.length > 0);
      assert.deepEqual(calls, [['respond', 'r1', { decision: 'decline' }]]);
    } finally {
      ui.unmount();
    }
  });
}

test('approval diffs scroll and expand without responding', async () => {
  const request = fileApproval('file-approval', 'proposal');

  request.diff!.unshift({
    path: '/work/old.txt',
    kind: 'update',
    hunks: [
      { oldStart: 2, newStart: 2, lines: ['-removed marker', '+added marker'] },
    ],
  });

  const { app, calls } = fake({ phase: 'running', requests: [request] });

  const ui = show(
    createElement(App, { coordinator: app, onExit: () => {} }),
    120,
    30,
  );

  try {
    await until('the proposal', () => ui.text().includes('2 +added marker'));
    assert.match(ui.text(), /2 -removed marker/);
    assert.ok(ui.frame().includes('\u001b[48;2;34;92;43m'));
    assert.ok(ui.frame().includes('\u001b[48;2;122;41;54m'));
    ui.stdin.write('\u001b[111;5u');
    await until('full mode', () => ui.text().includes('CTRL+O SHOW PREVIEW'));
    ui.stdin.write('\u001b[<65;1;1M');
    ui.stdin.write('\u001b[6~'.repeat(4));

    await until('last supplied line', () =>
      ui.text().includes('45 +proposal_45'),
    );

    assert.match(ui.text(), /reason: review this change/);
    assert.match(ui.text(), /grant_root: \/work/);
    assert.match(ui.text(), /Allow once.*Decline.*Cancel turn/);
    const frames = ui.frames().length;
    ui.resize(80);
    await until('the resized frame', () => ui.frames().length > frames);
    await settle();
    assert.match(ui.text(), /45 \+proposal_45/);
    assert.deepEqual(calls, []);
    ui.stdin.write('\u001b[111;5u');

    await until(
      'preview at the top',
      () =>
        ui.text().includes('2 +added marker') &&
        ui.text().includes('CTRL+O SHOW ALL LINES'),
    );

    assert.doesNotMatch(ui.text(), /proposal_45/);
    await requestReady();
    ui.stdin.write(DOWN + ENTER);
    await until('decline', () => calls.length > 0);

    assert.deepEqual(calls, [
      ['respond', 'file-approval', { decision: 'decline' }],
    ]);
  } finally {
    ui.unmount();
  }
});

test('file approval expansion resets for the next request', async () => {
  frozenClock();

  const { app, coordinator, calls } = fake({
    phase: 'running',
    requests: [fileApproval('first', 'first')],
  });

  const ui = show(createElement(App, { coordinator: app, onExit: () => {} }));

  try {
    await until('first preview', () => ui.text().includes('first_10'));
    ui.stdin.write('\u001b[111;5u');

    await until('first full mode', () =>
      ui.text().includes('CTRL+O SHOW PREVIEW'),
    );

    ui.stdin.write('\u001b[6~'.repeat(3));
    await until('first final line', () => ui.text().includes('45 +first_45'));
    coordinator.publish({ requests: [fileApproval('second', 'second')] });
    await vi.advanceTimersByTimeAsync(40);

    await until(
      'second preview',
      () =>
        ui.text().includes('second_10') &&
        ui.text().includes('CTRL+O SHOW ALL LINES'),
    );

    ui.stdin.write('y');
    await settle();
    assert.deepEqual(calls, []);
    assert.doesNotMatch(ui.text(), /first_45|second_11|second_45/);
  } finally {
    ui.unmount();
  }
});

test('modified approval letters do not answer', async () => {
  const { app, calls } = fake({ phase: 'running', requests: [approval] });
  const ui = show(createElement(App, { coordinator: app, onExit: () => {} }));

  try {
    await requestReady();
    ui.stdin.write('\u001b[121;5u\u001b[110;3u\u001b[121;9u');
    await settle();
    assert.deepEqual(calls, []);
    ui.stdin.write('y');
    await until('plain approval', () => calls.length > 0);
    assert.deepEqual(calls, [['respond', 'r1', { decision: 'accept' }]]);
  } finally {
    ui.unmount();
  }
});

for (const [name, keys, decision] of [
  ['Enter accepts', ENTER, 'accept'],
  ['Down and Enter in one read decline', DOWN + ENTER, 'decline'],
  ['Down, Down and Enter cancel', DOWN + DOWN + ENTER, 'cancel'],
  ['n declines', 'n', 'decline'],
] as const)
  test(`${name} an approval`, async () => {
    const { app, calls } = fake({ phase: 'running', requests: [approval] });
    const ui = show(createElement(App, { coordinator: app, onExit: () => {} }));

    try {
      await requestReady();
      ui.stdin.write(keys);
      await until('the response', () => calls.length > 0);
      assert.deepEqual(calls, [['respond', 'r1', { decision }]]);
    } finally {
      ui.unmount();
    }
  });

test('two questions answered in one read each get their own option', async () => {
  const { app, calls } = fake({
    phase: 'running',
    requests: [
      {
        id: 'q',
        kind: 'question',
        title: 'Questions',
        detail: '',
        questions: [
          { id: 'first', title: 'First?', options: ['a1', 'b1'] },
          { id: 'second', title: 'Second?', options: ['a2', 'b2'] },
        ],
      },
    ],
  });

  const ui = show(createElement(App, { coordinator: app, onExit: () => {} }));

  try {
    await requestReady();
    ui.stdin.write(`1${ENTER}${DOWN}${ENTER}`);
    await until('the response', () => calls.length > 0);

    assert.deepEqual(calls, [
      [
        'respond',
        'q',
        { decision: 'accept', answers: { first: ['a1'], second: ['b2'] } },
      ],
    ]);
  } finally {
    ui.unmount();
  }
});

// the second has an 85-cell main column beside the sidebar
for (const [columns, body] of [
  [100, 98],
  [85 + sidebarWidth, 83],
] as const)
  test(`a request wraps at the body width at ${columns} columns`, async () => {
    const { app } = fake({
      phase: 'running',
      requests: [{ ...approval, detail: 'x'.repeat(body + 5) }],
    });

    const ui = show(
      createElement(App, { coordinator: app, onExit: () => {} }),
      columns,
    );

    try {
      await until('the request', () => ui.text().includes('Approval required'));
      assert.ok(ui.text().includes('x'.repeat(body)), ui.text());
      // the rest makes a row of 5, where Ink would re-wrap a wider wrap into rows of 2 and 3
      assert.match(ui.text(), /(?<!x)x{5}(?!x)/);
    } finally {
      ui.unmount();
    }
  });

test('a new request ignores keys for its first 500 ms', async () => {
  frozenClock();

  const { app, coordinator, calls } = fake({
    phase: 'running',
    requests: [approval],
  });

  const ui = show(createElement(App, { coordinator: app, onExit: () => {} }));

  try {
    await until('the request', () => ui.text().includes('Approval required'));
    ui.stdin.write('y');
    ui.stdin.write('\u001b');
    await vi.advanceTimersByTimeAsync(499);
    // a guard shorter than 500 ms would have lifted by this render
    await settle();
    ui.stdin.write('y');
    await settle();
    assert.deepEqual(calls, []);
    await vi.advanceTimersByTimeAsync(1);
    await settle();
    ui.stdin.write('y');
    await until('the accept', () => calls.length > 0);

    coordinator.publish({
      requests: [{ ...approval, id: 'r2', title: 'rm -rf dist' }],
    });

    await vi.advanceTimersByTimeAsync(40);
    await until('the next request', () => ui.text().includes('rm -rf dist'));
    await vi.advanceTimersByTimeAsync(499);
    await settle();
    ui.stdin.write('y');
    await settle();
    assert.deepEqual(calls, [['respond', 'r1', { decision: 'accept' }]]);
  } finally {
    ui.unmount();
  }

  const question = fake({
    phase: 'running',
    requests: [
      {
        id: 'q',
        kind: 'question',
        title: 'Question',
        detail: '',
        questions: [{ id: 'one', title: 'Pick?', options: ['only'] }],
      },
    ],
  });

  const asked = show(
    createElement(App, { coordinator: question.app, onExit: () => {} }),
  );

  try {
    await until('the question', () => asked.text().includes('Pick?'));
    await vi.advanceTimersByTimeAsync(499);
    await settle();
    asked.stdin.write(ENTER);
    await settle();
    assert.deepEqual(question.calls, []);
  } finally {
    asked.unmount();
  }
});

test('a new request scrolls with PageDown before its other keys work', async () => {
  const { app, calls } = fake({
    phase: 'running',
    requests: [
      {
        ...approval,
        detail: Array.from({ length: 200 }, (_, n) => `d${n + 1}`).join('\n'),
      },
    ],
  });

  const ui = show(createElement(App, { coordinator: app, onExit: () => {} }));

  const rows = () =>
    ui
      .text()
      .split('\n')
      .map((row) => row.trim());

  try {
    await until('the request', () => ui.text().includes('Approval required'));
    ui.stdin.write('\u001b[6~y');

    // one 30-row page down from the top, as in the page key test above
    await until('the page down', () => {
      const all = rows();

      return all[all.indexOf('Approval required') + 1] === 'd28';
    });

    assert.deepEqual(calls, []);
  } finally {
    ui.unmount();
  }
});

test('Escape declines a question and the turn continues', async () => {
  const { app, calls } = fake({
    phase: 'running',
    requests: [
      {
        id: 'q',
        kind: 'question',
        title: 'Question',
        detail: '',
        questions: [{ id: 'one', title: 'Pick?', options: ['only'] }],
      },
    ],
  });

  const ui = show(createElement(App, { coordinator: app, onExit: () => {} }));

  try {
    await requestReady();
    ui.stdin.write('\u001b');
    await until('the decline', () => calls.length > 0);
    assert.deepEqual(calls, [['respond', 'q', { decision: 'decline' }]]);
  } finally {
    ui.unmount();
  }
});

test('Ctrl+C cancels an idle question without exiting Witch', async () => {
  const { app, calls } = fake({
    phase: 'idle',
    requests: [
      {
        id: 'q',
        kind: 'question',
        title: 'Questions',
        detail: '',
        questions: [
          { id: 'target', title: 'Which target?', options: ['Preview'] },
        ],
        replyAsPrompt: true,
      },
    ],
  });

  let exited = false;

  const ui = show(
    createElement(App, {
      coordinator: app,
      onExit: () => {
        exited = true;
      },
    }),
  );

  try {
    await until('the idle question', () => ui.text().includes('Which target?'));
    ui.stdin.write('\u0003');
    await until('the interrupt', () => calls.length > 0 || exited);
    assert.equal(exited, false);
    assert.deepEqual(calls, [['interrupt']]);
  } finally {
    ui.unmount();
  }
});

test('a request preserves the page it covers and keeps arrows for selection', async () => {
  const wheelDown = '\u001b[<65;10;10M';
  const { app, coordinator, calls } = fake({});

  const ui = show(
    createElement(App, { coordinator: app, onExit() {} }),
    100,
    24,
  );

  const rows = () =>
    ui
      .text()
      .split('\n')
      .map((row) => row.trim());

  const helpBody = () => {
    const all = rows();
    const title = all.indexOf('Keyboard help');

    return all.slice(title + 1, title + 11);
  };

  const requestTop = () => {
    const all = rows();

    return all[all.indexOf('Approval required') + 1];
  };

  try {
    await composerReady(ui);
    await openCommand(ui, '/help', '/new  New');
    ui.stdin.write(wheelDown.repeat(5));
    await until('scrolled help', () => !ui.text().includes('/new  New'));
    const before = helpBody();
    assert.equal(before.length, 10);

    coordinator.publish({
      phase: 'running',
      requests: [
        {
          ...approval,
          id: 'cover',
          detail: Array.from({ length: 200 }, (_, i) => `d${i + 1}`).join('\n'),
        },
      ],
    });

    await until('request', () => ui.text().includes('d1\n'));
    ui.stdin.write(wheelDown.repeat(5));
    await until('request scrolled', () => requestTop() === 'd3');
    await requestReady();
    ui.stdin.write(DOWN);
    await until('decline selected', () => ui.text().includes('› Decline'));
    assert.equal(requestTop(), 'd3');
    assert.deepEqual(calls, []);
    ui.stdin.write(ENTER);
    await until('response', () => calls.length > 0);
    assert.deepEqual(calls, [['respond', 'cover', { decision: 'decline' }]]);
    coordinator.publish({ phase: 'idle', requests: [] });
    await until('restored help', () => ui.text().includes('Keyboard help'));
    assert.deepEqual(helpBody(), before);
  } finally {
    ui.unmount();
  }
});

/** opens Commands over the approval and chooses /model, leaving the model refresh to the caller. */
async function chooseModels(ui: ReturnType<typeof show>) {
  await until('approval', () => ui.text().includes('Decline'));
  await requestReady();
  await commands(ui);
  ui.stdin.write(`model${ENTER}`);

  await until(
    'the approval covered while Models opens',
    () => !ui.text().includes('Commands') && !ui.text().includes('Decline'),
  );
}

test('keys typed while Models opens over an approval never answer it', async () => {
  const { app, coordinator, calls } = fake({ requests: [approval] });
  const refreshed = Promise.withResolvers<boolean>();
  coordinator.refreshModels = () => refreshed.promise;
  const ui = show(createElement(App, { coordinator: app, onExit() {} }));

  try {
    await chooseModels(ui);
    await requestReady();
    ui.stdin.write('y');
    ui.stdin.write(ENTER);
    await settle();
    assert.ok(!ui.text().includes('Decline'));
    refreshed.resolve(true);
    await until('Models picker', () => ui.text().includes('Models ·'));
    ui.stdin.write('\u001b');
    await until('approval restored', () => ui.text().includes('Decline'));
    assert.ok(!calls.some(([name]) => name === 'respond'));
  } finally {
    refreshed.resolve(true);
    ui.unmount();
  }
});

test('Escape while Models opens over an approval uncovers it unanswered', async () => {
  const { app, coordinator, calls } = fake({ requests: [approval] });
  const refreshed = Promise.withResolvers<boolean>();
  coordinator.refreshModels = () => refreshed.promise;
  const ui = show(createElement(App, { coordinator: app, onExit() {} }));

  try {
    await chooseModels(ui);
    ui.stdin.write('\u001b');
    await until('approval restored', () => ui.text().includes('Decline'));
    refreshed.resolve(true);
    await settle();
    assert.ok(!ui.text().includes('Models ·'));
    assert.ok(!calls.some(([name]) => name === 'respond'));
  } finally {
    refreshed.resolve(true);
    ui.unmount();
  }
});

test('Ctrl+P in Models over an approval keeps it covered', async () => {
  const { app, calls } = fake({ requests: [approval] });
  const ui = show(createElement(App, { coordinator: app, onExit() {} }));

  try {
    await until('approval', () => ui.text().includes('Decline'));
    await commands(ui);
    ui.stdin.write(`model${ENTER}`);
    await until('Models picker', () => ui.text().includes('Models ·'));
    ui.stdin.write(CTRL_P);
    await until('Commands', () => ui.text().includes('Commands'));
    assert.ok(!ui.text().includes('Decline'));
    assert.ok(!ui.text().includes('/jobs'));
    ui.stdin.write('\u001b');
    await until('approval restored', () => ui.text().includes('Decline'));
    assert.ok(!calls.some(([name]) => name === 'respond'));
  } finally {
    ui.unmount();
  }
});

test('Ctrl+C in Commands over an idle approval interrupts instead of arming exit', async () => {
  const { app, calls } = fake({
    requests: [{ ...approval, survivesTurn: true }],
  });

  let exited = false;

  const ui = show(
    createElement(App, {
      coordinator: app,
      onExit: () => {
        exited = true;
      },
    }),
  );

  try {
    await until('approval', () => ui.text().includes('Decline'));
    await commands(ui);
    ui.stdin.write('\u0003');

    await until('interrupt', () =>
      calls.some(([name]) => name === 'interrupt'),
    );

    ui.stdin.write('\u0003');
    await settle();
    assert.equal(exited, false);
    assert.ok(!calls.some(([name]) => name === 'respond'));
  } finally {
    ui.unmount();
  }
});

test('a request that arrives while Models covers an approval waits behind it unanswered', async () => {
  const { app, coordinator, calls } = fake({ requests: [approval] });
  const ui = show(createElement(App, { coordinator: app, onExit() {} }));

  try {
    await until('approval', () => ui.text().includes('Decline'));
    await commands(ui);
    ui.stdin.write(`model${ENTER}`);
    await until('Models picker', () => ui.text().includes('Models ·'));
    coordinator.publish({ requests: [approval, { ...approval, id: 'r2' }] });
    await settle();
    assert.ok(ui.text().includes('Models ·'));
    assert.ok(!ui.text().includes('Decline'));
    ui.stdin.write('\u001b');
    await until('approval restored', () => ui.text().includes('Decline'));
    assert.ok(!calls.some(([name]) => name === 'respond'));
  } finally {
    ui.unmount();
  }
});
