import assert from 'node:assert/strict';
import { beforeEach, test, vi } from 'vitest';
import { createElement } from 'react';
import { App } from '../../src/ui/App.js';
import { sidebarWidth } from '../../src/ui/status/sidebar-layout.js';
import { parseRequest } from '../../src/agents/codex/requests.js';
import type { UserRequest } from '../../src/agents/types.js';
import {
  fake,
  ENTER,
  DOWN,
  UP,
  CTRL_P,
  approval,
  left,
} from '../fixtures/ui.js';
import {
  advance,
  change,
  mount,
  openCommand,
  write,
} from '../fixtures/ui-act.js';
import type { Terminal } from '../fixtures/ui-act.js';
import { CMD_C } from '../fixtures/ui-transcript.js';

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
});

async function commands(ui: Terminal) {
  await write(ui, CTRL_P);
  assert.ok(ui.text().includes('Commands'));
}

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

  const ui = await mount(
    createElement(App, { coordinator: app, onExit() {} }),
    20,
    8,
  );

  try {
    assert.ok(ui.text().includes('› 1. first'), 'first visible option');
    await advance(500);
    await write(ui, DOWN);
    assert.ok(ui.text().includes('› 2. second'), 'second visible option');
    assert.equal(ui.text().split('\n').length, 8);
    await write(ui, ENTER);

    assert.deepEqual(calls, [
      ['respond', 'q', { decision: 'accept', answers: { answer: ['second'] } }],
    ]);
  } finally {
    await change(ui.unmount);
  }
});

for (const height of [8, 12]) {
  test(`a free-form question stays visible at 20 by ${height}`, async () => {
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

    const ui = await mount(
      createElement(App, { coordinator: app, onExit() {} }),
      20,
      height,
    );

    try {
      assert.ok(ui.text().includes('What is your name?'), 'question text');
      await advance(500);
      await write(ui, 'Ada' + ENTER);

      assert.deepEqual(calls, [
        ['respond', 'q', { decision: 'accept', answers: { name: ['Ada'] } }],
      ]);
    } finally {
      await change(ui.unmount);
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

  const ui = await mount(createElement(App, { coordinator: app, onExit() {} }));
  const firstOption = () => ui.text().match(/\d+\. option \d+/)?.[0];

  try {
    assert.equal(firstOption(), '1. option 1', 'question options');
    await advance(500);
    await write(ui, '\u001b[6~');
    assert.equal(firstOption(), '29. option 29', 'next page');

    for (const [width, height] of [
      [100, 35],
      [20, 40],
      [100, 40],
    ] as const) {
      await change(() => ui.resize(width, height));

      assert.ok(
        ui.text().split('\n').length === height &&
          ui.text().includes('option 29 with a description') ===
            (width === 100),
        'resized question',
      );

      assert.equal(firstOption(), '29. option 29');
    }

    await write(ui, DOWN);
    assert.ok(ui.text().includes('› 2. option 2'), 'changed selection');
  } finally {
    await change(ui.unmount);
  }
});

for (const [width, allow, decline] of [
  [1, 'A', 'D'],
  [3, 'All', 'Dec'],
] as const) {
  test(`an approval distinguishes the selected decision at ${width} columns`, async () => {
    const { app, calls } = fake({ requests: [approval] });

    const ui = await mount(
      createElement(App, { coordinator: app, onExit() {} }),
      width,
      1,
    );

    try {
      assert.equal(ui.text(), allow, 'allow selection');
      await advance(500);
      await write(ui, DOWN);
      assert.equal(ui.text(), decline, 'decline selection');
      await write(ui, ENTER);
      assert.deepEqual(calls, [['respond', 'r1', { decision: 'decline' }]]);
    } finally {
      await change(ui.unmount);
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

  const ui = await mount(
    createElement(App, { coordinator: app, onExit: () => {} }),
    120,
    30,
  );

  try {
    assert.ok(ui.text().includes('2 +added marker'), 'the proposal');
    assert.match(ui.text(), /2 -removed marker/);
    assert.ok(ui.frame().includes('\u001b[48;2;34;92;43m'));
    assert.ok(ui.frame().includes('\u001b[48;2;122;41;54m'));
    await write(ui, '\u001b[111;5u');
    assert.ok(ui.text().includes('CTRL+O SHOW PREVIEW'), 'full mode');
    await write(ui, '\u001b[<65;1;1M');
    await write(ui, '\u001b[6~'.repeat(4));
    assert.ok(ui.text().includes('45 +proposal_45'), 'last supplied line');
    assert.match(ui.text(), /reason: review this change/);
    assert.match(ui.text(), /grant_root: \/work/);
    assert.match(ui.text(), /Allow once.*Decline.*Cancel turn/);
    const frames = ui.frames().length;
    await change(() => ui.resize(80));
    assert.ok(ui.frames().length > frames, 'the resized frame');
    assert.match(ui.text(), /45 \+proposal_45/);
    assert.deepEqual(calls, []);
    await write(ui, '\u001b[111;5u');

    assert.ok(
      ui.text().includes('2 +added marker') &&
        ui.text().includes('CTRL+O SHOW ALL LINES'),
      'preview at the top',
    );

    assert.doesNotMatch(ui.text(), /proposal_45/);
    await advance(500);
    await write(ui, DOWN + ENTER);

    assert.deepEqual(calls, [
      ['respond', 'file-approval', { decision: 'decline' }],
    ]);
  } finally {
    await change(ui.unmount);
  }
});

test('file approval expansion resets for the next request', async () => {
  const { app, coordinator, calls } = fake({
    phase: 'running',
    requests: [fileApproval('first', 'first')],
  });

  const ui = await mount(
    createElement(App, { coordinator: app, onExit: () => {} }),
  );

  try {
    assert.ok(ui.text().includes('first_10'), 'first preview');
    await write(ui, '\u001b[111;5u');
    assert.ok(ui.text().includes('CTRL+O SHOW PREVIEW'), 'first full mode');
    await write(ui, '\u001b[6~'.repeat(3));
    assert.ok(ui.text().includes('45 +first_45'), 'first final line');
    coordinator.publish({ requests: [fileApproval('second', 'second')] });
    await advance(40);

    assert.ok(
      ui.text().includes('second_10') &&
        ui.text().includes('CTRL+O SHOW ALL LINES'),
      'second preview',
    );

    await write(ui, 'y');
    assert.deepEqual(calls, []);
    assert.doesNotMatch(ui.text(), /first_45|second_11|second_45/);
  } finally {
    await change(ui.unmount);
  }
});

test('a pending approval accepts a new decision after a failed response', async () => {
  const { app, calls } = fake({ phase: 'running', requests: [approval] });
  const response = Promise.withResolvers<void>();

  const respond = vi
    .spyOn(app, 'respond')
    .mockReturnValueOnce(response.promise);

  const ui = await mount(createElement(App, { coordinator: app, onExit() {} }));

  try {
    await advance(500);
    await write(ui, ENTER + ENTER);

    assert.deepEqual(respond.mock.calls, [
      [approval.id, { decision: 'accept' }],
    ]);

    await change(() => response.reject(new Error('Invalid permissions')));
    assert.deepEqual(calls, [['report', 'Error: Invalid permissions']]);
    assert.ok(ui.text().includes('Approval required'));
    await write(ui, 'n');

    assert.deepEqual(calls.at(-1), [
      'respond',
      approval.id,
      { decision: 'decline' },
    ]);

    assert.equal(respond.mock.calls.length, 2);
  } finally {
    await change(ui.unmount);
  }
});

test('modified approval letters do not answer', async () => {
  const { app, calls } = fake({ phase: 'running', requests: [approval] });

  const ui = await mount(
    createElement(App, { coordinator: app, onExit: () => {} }),
  );

  try {
    await advance(500);
    await write(ui, '\u001b[121;5u\u001b[110;3u\u001b[121;9u');
    assert.deepEqual(calls, []);
    await write(ui, 'y');
    assert.deepEqual(calls, [['respond', 'r1', { decision: 'accept' }]]);
  } finally {
    await change(ui.unmount);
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

    const ui = await mount(
      createElement(App, { coordinator: app, onExit: () => {} }),
    );

    try {
      await advance(500);
      await write(ui, keys);
      assert.deepEqual(calls, [['respond', 'r1', { decision }]]);
    } finally {
      await change(ui.unmount);
    }
  });

for (const rows of [30, 9, 4])
  test(`a request's warning shows beside the choices in ${rows} rows, whatever the diff fills`, async () => {
    const request = {
      ...fileApproval('file-approval', 'proposal'),
      declineFirst: true,
      warning: "Claude's auto mode check did not run for this call.",
    };

    const { app } = fake({ phase: 'running', requests: [request] });

    const ui = await mount(
      createElement(App, { coordinator: app, onExit: () => {} }),
      120,
      rows,
    );

    try {
      // every line of the diff, which fills the rows the detail would take
      await write(ui, '\u001b[111;5u');
      const lines = ui.text().split('\n');
      const warning = lines.findIndex((line) => line.includes(request.warning));
      assert.notEqual(warning, -1, ui.text());
      assert.match(lines[warning + 1]!, /Allow once.*› Decline/);
      // the warning's rows are counted, so the request keeps its own title in the rows that remain
      assert.match(ui.text(), /proposal/);
      assert.doesNotMatch(ui.text(), /reason: review this change/);
    } finally {
      await change(ui.unmount);
    }
  });

for (const [columns, rows] of [
  [120, 1],
  // under the status row the warning and the choices fit, with no row left for the request being approved
  [120, 3],
  [20, 4],
] as const)
  test(`a ${columns}x${rows} view too small for the warning and a row of the request withholds Allow once and leaves Decline and Cancel turn`, async () => {
    const request = {
      ...approval,
      declineFirst: true,
      warning: "Claude's auto mode check did not run for this call.",
    };

    const { app, calls } = fake({ phase: 'running', requests: [request] });

    const ui = await mount(
      createElement(App, { coordinator: app, onExit: () => {} }),
      columns,
      rows,
    );

    try {
      await advance(500);
      assert.doesNotMatch(ui.text(), /Allow once/);
      assert.match(ui.text(), /› Decline/);
      // nothing above Decline to move to, and y approves nothing
      await write(ui, `y${UP}${DOWN}`);
      assert.deepEqual(calls, []);
      assert.match(ui.text(), /› Cancel turn/);
      await write(ui, UP + ENTER);
      assert.deepEqual(calls, [['respond', 'r1', { decision: 'decline' }]]);
    } finally {
      await change(ui.unmount);
    }
  });

test('paging onto blank rows hides Allow once until request text returns', async () => {
  const request = {
    ...approval,
    detail: '\u200b\nrun tool',
    declineFirst: true,
    warning: 'Unchecked call',
  };

  const { app, calls } = fake({ phase: 'running', requests: [request] });

  const ui = await mount(
    createElement(App, { coordinator: app, onExit: () => {} }),
    120,
    4,
  );

  try {
    await advance(500);
    assert.ok(ui.text().includes(request.title));
    await write(ui, UP);
    assert.match(ui.text(), /› Allow once/);

    for (let page = 0; page < 3; page++) {
      await write(ui, '\u001b[6~');
      assert.doesNotMatch(ui.text(), /Allow once/);
      assert.match(ui.text(), /› Decline/);
    }

    await write(ui, '\u001b[6~');
    assert.ok(ui.text().includes('run tool'));
    assert.match(ui.text(), /› Allow once/);
    await write(ui, '\u001b[5~'.repeat(4));
    assert.ok(ui.text().includes(request.title));
    assert.match(ui.text(), /› Allow once/);
    await write(ui, '\u001b[6~' + ENTER);
    assert.deepEqual(calls, [['respond', 'r1', { decision: 'decline' }]]);
  } finally {
    await change(ui.unmount);
  }
});

test('paging past a command title withholds Allow once, though other request text shows', async () => {
  const request: UserRequest = {
    ...approval,
    title: 'rm -r out',
    detail: '{\n"itemId": "managed"\n}',
    commandTitle: true,
    declineFirst: true,
    warning: 'Managed call',
  };

  const { app, calls } = fake({ phase: 'running', requests: [request] });

  const ui = await mount(
    createElement(App, { coordinator: app, onExit: () => {} }),
    120,
    4,
  );

  try {
    await advance(500);
    assert.ok(ui.text().includes(request.title));
    await write(ui, UP);
    assert.match(ui.text(), /› Allow once/);
    // a row a page: two blank rows, the brace, then the item id
    await write(ui, '\u001b[6~'.repeat(4));
    assert.ok(ui.text().includes('itemId'));
    assert.doesNotMatch(ui.text(), /Allow once/);
    await write(ui, ENTER);
    assert.deepEqual(calls, [['respond', 'r1', { decision: 'decline' }]]);
  } finally {
    await change(ui.unmount);
  }
});

test('Enter still declines after two blank pages in the same read', async () => {
  const request = {
    ...approval,
    detail: '\nrun tool',
    warning: 'Unchecked call',
    declineFirst: true,
  };

  const { app, calls } = fake({ phase: 'running', requests: [request] });

  const ui = await mount(
    createElement(App, { coordinator: app, onExit: () => {} }),
    120,
    4,
  );

  try {
    await advance(500);
    await write(ui, UP);
    assert.match(ui.text(), /› Allow once/);
    await write(ui, '\u001b[6~'.repeat(2) + ENTER);
    assert.deepEqual(calls, [['respond', request.id, { decision: 'decline' }]]);
  } finally {
    await change(ui.unmount);
  }
});

test('a warning without decline-first shows y only where it approves', async () => {
  const request = {
    ...approval,
    warning: 'Unchecked call',
    detail: '\nrun tool',
  };

  const { app, calls } = fake({ phase: 'running', requests: [request] });

  const ui = await mount(
    createElement(App, { coordinator: app, onExit: () => {} }),
    120,
    10,
  );

  try {
    await advance(500);
    assert.match(ui.text(), /y ALLOW/);
    await write(ui, '\u001b[6~');
    assert.doesNotMatch(ui.text(), /y ALLOW/);
    await write(ui, 'y');
    assert.deepEqual(calls, []);
    await write(ui, '\u001b[6~');
    assert.match(ui.text(), /y ALLOW/);
    await write(ui, 'y');
    assert.deepEqual(calls, [['respond', 'r1', { decision: 'accept' }]]);
  } finally {
    await change(ui.unmount);
  }
});

test('a decline-first approval opens on Decline, takes no y and offers none', async () => {
  const request = { ...approval, declineFirst: true };
  const { app, calls } = fake({ phase: 'running', requests: [request] });

  const ui = await mount(
    createElement(App, { coordinator: app, onExit: () => {} }),
  );

  try {
    await advance(500);
    assert.match(ui.text(), /› Decline/);
    assert.doesNotMatch(ui.text(), /y ALLOW/);
    assert.match(ui.text(), /n DECLINE/);
    await write(ui, 'y');
    assert.deepEqual(calls, []);
    await write(ui, ENTER);
    assert.deepEqual(calls, [['respond', 'r1', { decision: 'decline' }]]);
  } finally {
    await change(ui.unmount);
  }
});

test('a decline-first approval is still allowed by choosing Allow once', async () => {
  const request = { ...approval, declineFirst: true };
  const { app, calls } = fake({ phase: 'running', requests: [request] });

  const ui = await mount(
    createElement(App, { coordinator: app, onExit: () => {} }),
  );

  try {
    await advance(500);
    await write(ui, UP + ENTER);
    assert.deepEqual(calls, [['respond', 'r1', { decision: 'accept' }]]);
  } finally {
    await change(ui.unmount);
  }
});

test('an approval offers only the decisions its runtime lists', async () => {
  const request: UserRequest = {
    ...approval,
    declineFirst: true,
    decisions: ['decline'],
  };

  const { app, calls } = fake({ phase: 'running', requests: [request] });

  const ui = await mount(
    createElement(App, { coordinator: app, onExit: () => {} }),
  );

  try {
    await advance(500);
    assert.match(ui.text(), /› Decline/);
    assert.doesNotMatch(ui.text(), /Allow once|Cancel turn/);
    await write(ui, UP + DOWN + ENTER);
    assert.deepEqual(calls, [['respond', 'r1', { decision: 'decline' }]]);
  } finally {
    await change(ui.unmount);
  }
});

test('an approval that offers no decline opens on Cancel turn and refuses with n', async () => {
  const request: UserRequest = {
    ...approval,
    declineFirst: true,
    decisions: ['accept', 'cancel'],
  };

  const { app, calls } = fake({ phase: 'running', requests: [request] });

  const ui = await mount(
    createElement(App, { coordinator: app, onExit: () => {} }),
  );

  try {
    await advance(500);
    assert.match(ui.text(), /› Cancel turn/);
    assert.doesNotMatch(ui.text(), /Decline/);
    assert.match(ui.text(), /n CANCEL TURN/);
    await write(ui, 'n');
    assert.deepEqual(calls, [['respond', 'r1', { decision: 'cancel' }]]);
  } finally {
    await change(ui.unmount);
  }
});

test('Ctrl+C answers a replayed approval, which no Witch turn owns', async () => {
  const request: UserRequest = { ...approval, replayed: true };
  const { app, calls } = fake({ phase: 'idle', requests: [request] });

  const ui = await mount(
    createElement(App, { coordinator: app, onExit: () => {} }),
  );

  try {
    await advance(500);
    assert.match(ui.text(), /CTRL\+C CANCEL REQUEST/);
    await write(ui, '\u0003');
    assert.deepEqual(calls, [['respond', 'r1', { decision: 'cancel' }]]);
  } finally {
    await change(ui.unmount);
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

  const ui = await mount(
    createElement(App, { coordinator: app, onExit: () => {} }),
  );

  try {
    await advance(500);
    await write(ui, `1${ENTER}${DOWN}${ENTER}`);

    assert.deepEqual(calls, [
      [
        'respond',
        'q',
        { decision: 'accept', answers: { first: ['a1'], second: ['b2'] } },
      ],
    ]);
  } finally {
    await change(ui.unmount);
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

    const ui = await mount(
      createElement(App, { coordinator: app, onExit: () => {} }),
      columns,
    );

    try {
      assert.ok(ui.text().includes('Approval required'), 'the request');
      assert.ok(ui.text().includes('x'.repeat(body)), ui.text());
      // the rest makes a row of 5, where Ink would re-wrap a wider wrap into rows of 2 and 3
      assert.match(ui.text(), /(?<!x)x{5}(?!x)/);
    } finally {
      await change(ui.unmount);
    }
  });

test('a new request ignores keys for its first 500 ms', async () => {
  const { app, coordinator, calls } = fake({
    phase: 'running',
    requests: [approval],
  });

  const ui = await mount(
    createElement(App, { coordinator: app, onExit: () => {} }),
  );

  try {
    assert.ok(ui.text().includes('Approval required'), 'the request');
    await write(ui, 'y');
    await write(ui, '\u001b');
    await advance(499);
    // a guard shorter than 500 ms would have lifted by this render
    await write(ui, 'y');
    assert.deepEqual(calls, []);
    await advance(1);
    await write(ui, 'y');
    assert.deepEqual(calls, [['respond', 'r1', { decision: 'accept' }]]);

    coordinator.publish({
      requests: [{ ...approval, id: 'r2', title: 'rm -rf dist' }],
    });

    await advance(40);
    assert.ok(ui.text().includes('rm -rf dist'), 'the next request');
    await advance(499);
    await write(ui, 'y');
    assert.deepEqual(calls, [['respond', 'r1', { decision: 'accept' }]]);
  } finally {
    await change(ui.unmount);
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

  const asked = await mount(
    createElement(App, { coordinator: question.app, onExit: () => {} }),
  );

  try {
    assert.ok(asked.text().includes('Pick?'), 'the question');
    await advance(499);
    await write(asked, ENTER);
    assert.deepEqual(question.calls, []);
  } finally {
    await change(asked.unmount);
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

  const ui = await mount(
    createElement(App, { coordinator: app, onExit: () => {} }),
  );

  const rows = () =>
    ui
      .text()
      .split('\n')
      .map((row) => row.trim());

  try {
    assert.ok(ui.text().includes('Approval required'), 'the request');
    await write(ui, '\u001b[6~y');
    // one 30-row page down from the top, as in the page key test above
    const all = rows();
    assert.equal(all[all.indexOf('Approval required') + 1], 'd28');
    assert.deepEqual(calls, []);
  } finally {
    await change(ui.unmount);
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

  const ui = await mount(
    createElement(App, { coordinator: app, onExit: () => {} }),
  );

  try {
    await advance(500);
    await write(ui, '\u001b');
    await advance(40);
    assert.deepEqual(calls, [['respond', 'q', { decision: 'decline' }]]);
  } finally {
    await change(ui.unmount);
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

  const ui = await mount(
    createElement(App, {
      coordinator: app,
      onExit: () => {
        exited = true;
      },
    }),
  );

  try {
    assert.ok(ui.text().includes('Which target?'), 'the idle question');
    await write(ui, '\u0003');
    assert.equal(exited, false);
    assert.deepEqual(calls, [['interrupt']]);
  } finally {
    await change(ui.unmount);
  }
});

test('a request preserves the page it covers and keeps arrows for selection', async () => {
  const wheelDown = '\u001b[<65;10;10M';
  const { app, coordinator, calls } = fake({});

  const ui = await mount(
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
    assert.ok(ui.text().includes('Ask the agent, or type /help'));
    await openCommand(ui, '/help', '/new  New');
    await write(ui, wheelDown.repeat(5));
    assert.ok(!ui.text().includes('/new  New'), 'scrolled help');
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

    await advance(40);
    assert.ok(ui.text().includes('d1\n'), 'request');
    await write(ui, wheelDown.repeat(5));
    assert.equal(requestTop(), 'd3', 'request scrolled');
    await advance(500);
    await write(ui, DOWN);
    assert.ok(ui.text().includes('› Decline'), 'decline selected');
    assert.equal(requestTop(), 'd3');
    assert.deepEqual(calls, []);
    await write(ui, ENTER);
    assert.deepEqual(calls, [['respond', 'cover', { decision: 'decline' }]]);
    coordinator.publish({ phase: 'idle', requests: [] });
    await advance(40);
    assert.ok(ui.text().includes('Keyboard help'), 'restored help');
    assert.deepEqual(helpBody(), before);
  } finally {
    await change(ui.unmount);
  }
});

/** opens Commands over the approval and chooses /model, leaving the model refresh to the caller. */
async function chooseModels(ui: Terminal) {
  assert.ok(ui.text().includes('Decline'), 'approval');
  await advance(500);
  await commands(ui);
  await write(ui, `model${ENTER}`);

  assert.ok(
    !ui.text().includes('Commands') && !ui.text().includes('Decline'),
    'the approval covered while Models opens',
  );
}

test('keys typed while Models opens over an approval never answer it', async () => {
  const { app, coordinator, calls } = fake({ requests: [approval] });
  const refreshed = Promise.withResolvers<boolean>();
  coordinator.refreshModels = () => refreshed.promise;
  const ui = await mount(createElement(App, { coordinator: app, onExit() {} }));

  try {
    await chooseModels(ui);
    await advance(500);
    await write(ui, 'y');
    await write(ui, ENTER);
    assert.ok(!ui.text().includes('Decline'));
    await change(() => refreshed.resolve(true));
    assert.ok(ui.text().includes('Models ·'), 'Models picker');
    await write(ui, '\u001b');
    await advance(40);
    assert.ok(ui.text().includes('Decline'), 'approval restored');
    assert.ok(!calls.some(([name]) => name === 'respond'));
  } finally {
    await change(() => refreshed.resolve(true));
    await change(ui.unmount);
  }
});

test('Escape while Models opens over an approval uncovers it unanswered', async () => {
  const { app, coordinator, calls } = fake({ requests: [approval] });
  const refreshed = Promise.withResolvers<boolean>();
  coordinator.refreshModels = () => refreshed.promise;
  const ui = await mount(createElement(App, { coordinator: app, onExit() {} }));

  try {
    await chooseModels(ui);
    await write(ui, '\u001b');
    await advance(40);
    assert.ok(ui.text().includes('Decline'), 'approval restored');
    await change(() => refreshed.resolve(true));
    assert.ok(!ui.text().includes('Models ·'));
    assert.ok(!calls.some(([name]) => name === 'respond'));
  } finally {
    await change(() => refreshed.resolve(true));
    await change(ui.unmount);
  }
});

test('Ctrl+P in Models over an approval keeps it covered', async () => {
  const { app, calls } = fake({ requests: [approval] });
  const ui = await mount(createElement(App, { coordinator: app, onExit() {} }));

  try {
    assert.ok(ui.text().includes('Decline'), 'approval');
    await commands(ui);
    await write(ui, `model${ENTER}`);
    assert.ok(ui.text().includes('Models ·'), 'Models picker');
    await write(ui, CTRL_P);
    assert.ok(ui.text().includes('Commands'), 'Commands');
    assert.ok(!ui.text().includes('Decline'));
    assert.ok(!ui.text().includes('/jobs'));
    await write(ui, '\u001b');
    await advance(40);
    assert.ok(ui.text().includes('Decline'), 'approval restored');
    assert.ok(!calls.some(([name]) => name === 'respond'));
  } finally {
    await change(ui.unmount);
  }
});

test('Ctrl+C in Commands over an idle approval interrupts instead of arming exit', async () => {
  const { app, calls } = fake({
    requests: [{ ...approval, survivesTurn: true }],
  });

  let exited = false;

  const ui = await mount(
    createElement(App, {
      coordinator: app,
      onExit: () => {
        exited = true;
      },
    }),
  );

  try {
    assert.ok(ui.text().includes('Decline'), 'approval');
    await commands(ui);
    await write(ui, '\u0003');

    assert.ok(
      calls.some(([name]) => name === 'interrupt'),
      'interrupt',
    );

    await write(ui, '\u0003');
    assert.equal(exited, false);
    assert.ok(!calls.some(([name]) => name === 'respond'));
  } finally {
    await change(ui.unmount);
  }
});

test('a request that arrives while Models covers an approval waits behind it unanswered', async () => {
  const { app, coordinator, calls } = fake({ requests: [approval] });
  const ui = await mount(createElement(App, { coordinator: app, onExit() {} }));

  try {
    assert.ok(ui.text().includes('Decline'), 'approval');
    await commands(ui);
    await write(ui, `model${ENTER}`);
    assert.ok(ui.text().includes('Models ·'), 'Models picker');
    coordinator.publish({ requests: [approval, { ...approval, id: 'r2' }] });
    await advance(40);
    assert.ok(ui.text().includes('Models ·'));
    assert.ok(!ui.text().includes('Decline'));
    await write(ui, '\u001b');
    await advance(40);
    assert.ok(ui.text().includes('Decline'), 'approval restored');
    assert.ok(!calls.some(([name]) => name === 'respond'));
  } finally {
    await change(ui.unmount);
  }
});

test('managed approval titles distinguish literal escapes from control characters', async () => {
  for (const [command, title] of [
    ['cat ab', 'cat ab'],
    ['printf a\u00a0b  ', 'printf a\\u{a0}b\\u{20}\\u{20}'],
    ['cat a\u3164b', 'cat a\\u{3164}b'],
    ['echo \\u{7}', 'echo \\\\u{7}'],
    ['echo \u0007', 'echo \\u{7}'],
  ] as const) {
    const request = parseRequest(
      {
        id: 14,
        method: 'item/commandExecution/requestApproval',
        params: { kind: 'humanCommand', command },
      },
      new Map(),
    )!;

    const { app } = fake({ phase: 'running', requests: [request] });

    const ui = await mount(
      createElement(App, { coordinator: app, onExit: () => {} }),
      120,
      4,
    );

    try {
      await advance(500);
      assert.ok(ui.text().includes(title), ui.text());
      assert.match(ui.text(), /Allow once/);
    } finally {
      await change(ui.unmount);
    }
  }
});

test('Ctrl+C follows the live owner before a replayed approval redraws', async () => {
  const { app, coordinator, calls } = fake({
    phase: 'running',
    requests: [{ ...approval, instance: 'pending' }],
  });

  const ui = await mount(
    createElement(App, { coordinator: app, onExit: () => {} }),
  );

  try {
    await advance(500);

    coordinator.publish({
      requests: [
        {
          ...approval,
          instance: 'pending',
          replayed: true,
          decisions: ['decline'],
        },
      ],
    });

    assert.match(ui.text(), /STOP TURN/);
    await write(ui, '\u0003');

    assert.deepEqual(calls, [
      ['respond', approval.id, { decision: 'decline' }],
    ]);
  } finally {
    await change(ui.unmount);
  }
});

test('a replayed request blocks memory decisions before recovery redraws', async () => {
  const { app, coordinator, calls } = fake({
    phase: 'recovery',
    recovery: {
      kind: 'pending',
      identity: 'shown',
      paths: [],
      diff: 'New file: x',
      root: '/m',
    },
  });

  const ui = await mount(
    createElement(App, { coordinator: app, onExit: () => {} }),
  );

  try {
    await advance(500);
    coordinator.publish({ requests: [{ ...approval, replayed: true }] });
    assert.match(ui.text(), /a ACCEPT/);
    await write(ui, 'a');
    assert.deepEqual(calls, []);
    await advance(100);
    assert.ok(ui.text().includes(approval.title));
  } finally {
    await change(ui.unmount);
  }
});

test('Ctrl+C exits while closing with a visible request', async () => {
  const { app, calls } = fake({ phase: 'closing', requests: [approval] });
  let exits = 0;

  const ui = await mount(
    createElement(App, { coordinator: app, onExit: () => exits++ }),
  );

  try {
    await advance(500);
    assert.ok(ui.text().includes(approval.title));
    await write(ui, '\u0003');
    assert.equal(exits, 1);
    assert.deepEqual(calls, []);
  } finally {
    await change(ui.unmount);
  }
});

test('a wrapped managed command keeps its spaces when drawn and copied', async () => {
  const prefix = "printf '" + 'x'.repeat(29);
  const title = prefix + " end'";
  const copied: string[] = [];

  const request = parseRequest(
    {
      id: 14,
      method: 'item/commandExecution/requestApproval',
      params: { kind: 'humanCommand', command: title },
    },
    new Map(),
  )!;

  const { app } = fake({ phase: 'running', requests: [request] });

  const ui = await mount(
    createElement(App, {
      coordinator: app,
      onExit() {},
      copy: (text) => copied.push(text),
    }),
    40,
    16,
  );

  try {
    await advance(500);
    const lines = ui.text().split('\n');
    const row = lines.findIndex((line) => line.includes(prefix));
    assert.ok(row >= 0, ui.text());
    assert.equal(lines[row + 1], " end'");
    const column = lines[row]!.indexOf(prefix);
    const click = left('press', column, row) + left('release', column, row);
    await write(ui, click.repeat(3) + CMD_C);
    assert.deepEqual(copied, [title]);
  } finally {
    await change(ui.unmount);
  }
});

test('a selection on a managed command survives an ownership update', async () => {
  const copied: string[] = [];
  const command = "printf 'hello'";

  const request = parseRequest(
    {
      id: 14,
      method: 'item/commandExecution/requestApproval',
      params: { kind: 'humanCommand', command },
    },
    new Map(),
    () => true,
  )!;

  const { app, coordinator } = fake({ phase: 'running', requests: [request] });

  const ui = await mount(
    createElement(App, {
      coordinator: app,
      onExit() {},
      copy: (text) => copied.push(text),
    }),
    40,
    16,
  );

  try {
    await advance(500);
    const lines = ui.text().split('\n');
    const row = lines.findIndex((line) => line.includes(command));
    const column = lines[row]!.indexOf(command);
    const click = left('press', column, row) + left('release', column, row);
    await write(ui, click.repeat(3));
    coordinator.publish({ requests: [{ ...request, replayed: true }] });
    await advance(100);
    await write(ui, CMD_C);
    assert.deepEqual(copied, [command]);
  } finally {
    await change(ui.unmount);
  }
});

test.each([
  'same instance',
  'new instance',
  'ordinary replacement',
  'managed replacement',
  'new conversation',
] as const)(
  'Enter uses the drawn approval identity before redraw (%s)',
  async (changeTo) => {
    const request = {
      ...approval,
      ...(changeTo !== 'managed replacement' && { instance: 'shown' }),
      declineFirst: true,
    };

    const { app, coordinator, calls } = fake({
      phase: 'running',
      requests: [request],
    });

    const ui = await mount(
      createElement(App, { coordinator: app, onExit() {} }),
    );

    try {
      await advance(500);
      await write(ui, UP);
      assert.match(ui.text(), /› Allow once/);

      const replacement =
        changeTo === 'ordinary replacement'
          ? { ...approval, title: 'echo replacement' }
          : changeTo === 'same instance' || changeTo === 'new conversation'
            ? { ...request, replayed: true }
            : {
                ...request,
                instance: 'replacement',
                title: 'echo replacement',
              };

      coordinator.publish({
        requests: [replacement],
        ...(changeTo === 'new conversation' && {
          conversation: {
            ...coordinator.snapshot.conversation!,
            id: 'replacement',
          },
        }),
      });

      await write(ui, ENTER);

      assert.deepEqual(
        calls,
        changeTo === 'same instance'
          ? [['respond', request.id, { decision: 'accept' }]]
          : [],
      );
    } finally {
      await change(ui.unmount);
    }
  },
);

test.each([
  ['ordinary', true],
  ['managed', true],
  ['managed', false],
] as const)(
  'Ctrl+C stops a running turn after its %s approval resolves before redraw (native running: %s)',
  async (kind, nativeRunning) => {
    const { app, coordinator, calls } = fake({
      phase: 'running',
      ...(nativeRunning && { nativeRunning }),
      requests: [
        { ...approval, ...(kind === 'managed' && { instance: 'owned' }) },
      ],
    });

    const ui = await mount(
      createElement(App, { coordinator: app, onExit() {} }),
    );

    try {
      await advance(500);
      assert.match(ui.text(), /CTRL\+C STOP TURN/);
      coordinator.publish({ requests: [] });
      await write(ui, '\u0003');
      assert.deepEqual(calls, [['interrupt']]);
    } finally {
      await change(ui.unmount);
    }
  },
);
