import assert from 'node:assert/strict';
import { test } from 'vitest';
import { createElement } from 'react';
import stripAnsi from 'strip-ansi';
import stringWidth from 'string-width';
import type { AccountReading, Limit } from '../../../src/agents/types.js';
import {
  statusFooter,
  statusLines,
} from '../../../src/ui/status/status-rows.js';
import { StatusLine } from '../../../src/ui/status/StatusLine.js';
import { pullRequest, repositoryRead } from '../../fixtures/repository.js';
import { long } from '../../fixtures/ui-transcript.js';
import { App } from '../../../src/ui/App.js';
import { fake, show } from '../../fixtures/ui.js';
import { until } from '../../fixtures/within.js';

const now = Date.parse('2026-10-13T12:00:00Z');

test('an empty draft keeps three tool titles beside a one-row error at 80 by 13', async () => {
  const { app, coordinator } = fake({
    error: 'offline',
    native: {
      id: 's',
      agent: 'claude',
      model: 'opus',
      effort: 'high',
      nativeEffort: 'medium',
      permissionMode: 'default',
      hasHistory: true,
    },
    items: ['first', 'second', 'third'].map((title) => ({
      kind: 'tool',
      id: 'turn/claude/' + title,
      title,
      text: '',
      cwd: '/work',
      done: true,
    })),
  });

  const ui = show(
    createElement(App, { coordinator: app, onExit() {} }),
    80,
    13,
  );

  try {
    await until('footer error', () => ui.text().includes('offline'));

    assert.match(
      ui.text(),
      /TOOLS[^\n]*\n[^\n]*first\n[^\n]*second\n[^\n]*third/,
    );

    assert.match(ui.text(), /OPUS.*MEDIUM/);

    coordinator.publish({
      native: { ...coordinator.snapshot.native!, nativeEffort: null },
    });

    await until(
      'the native effort clears',
      () => !ui.text().includes('MEDIUM'),
    );

    const modelRow = ui
      .text()
      .split('\n')
      .find((row) => row.includes('OPUS'));

    assert.ok(modelRow);
    assert.doesNotMatch(modelRow, /HIGH|DEFAULT/);
  } finally {
    ui.unmount();
  }
});

test('an anchored chat keeps the new messages notice when an error borrows a row', async () => {
  const { app, coordinator } = fake({ items: [long] });

  const ui = show(
    createElement(App, { coordinator: app, onExit() {} }),
    80,
    13,
  );

  try {
    await until('latest transcript row', () => ui.text().includes('row 300'));
    ui.stdin.write('\u001b[5~');

    await until(
      'earlier transcript rows',
      () => !ui.text().includes('row 300'),
    );

    coordinator.publish({
      error: 'offline',
      items: [long, { ...long, id: 'arrival', text: 'later' }],
    });

    await until(
      'error and arrival notice',
      () => ui.text().includes('offline') && ui.text().includes('New messages'),
    );
  } finally {
    ui.unmount();
  }
});

test('a shorter full status leaves room for a clipped error', () => {
  const { lines, errors } = statusFooter(
    {
      cwd: '/work',
      usage: {},
      model: 'M',
      effort: null,
      account: {
        limits: [],
        funding: {
          kind: 'extra-usage',
          enabled: false,
          used: 651,
          limit: 10000,
          currency: 'USD',
          decimalPlaces: null,
          observedAt: now,
        },
      },
    },
    now,
    {
      width: 19,
      height: 13,
      bodyRows: 6,
      error: 'a long error message that wraps across rows',
    },
  );

  assert.equal(lines.length, 5);
  assert.equal(errors.length, 1);
  assert.match(errors[0]!, /…$/);
});

test('the 16 by 12 chat uses its spare row for a six-row balance', async () => {
  const { app } = fake({
    accounts: {
      a: {
        limits: [],
        funding: {
          kind: 'extra-usage',
          enabled: false,
          used: 651,
          limit: 10000,
          currency: 'USD',
          decimalPlaces: null,
          observedAt: Date.now(),
        },
      },
    },
  });

  const ui = show(
    createElement(App, { coordinator: app, onExit() {} }),
    16,
    12,
  );

  try {
    await until('full live balance', () =>
      /extra off: USD 651 minor units spent \/ USD 10000 minor units cap/.test(
        ui.text().replace(/\s+/g, ' '),
      ),
    );
  } finally {
    ui.unmount();
  }
});

test('a single footer row shows the complete live credit balance', () => {
  const now = Date.now();
  const balance = '42886.6046410000';

  const account: AccountReading = {
    limits: [],
    funding: {
      kind: 'credits',
      unlimited: false,
      available: true,
      observedAt: now,
    },
    creditBalance: { amount: balance, observedAt: now },
  };

  const layout = { width: 28, height: 10, bodyRows: 8 };
  const status = { cwd: '/work', usage: {}, account };

  assert.deepEqual(statusFooter(status, now, layout).lines, [
    balance + ' credits',
  ]);

  assert.deepEqual(
    statusFooter(
      {
        ...status,
        account: { limits: [{ window: '7D', percent: 45, observedAt: now }] },
        others: [
          {
            id: 'claude',
            reading: {
              limits: [],
              funding: { kind: 'unavailable', observedAt: now },
            },
          },
          { id: 'codex', reading: account },
        ],
      },
      now,
      { ...layout, width: 34, release: 1 },
    ).lines,
    ['CODEX ' + balance + ' credits', 'Details: /delegation'],
  );

  account.creditAccess = { state: 'unavailable', observedAt: now };

  const quotaOnly = {
    ...status,
    account: { limits: [{ window: '7D', percent: 45, observedAt: now }] },
    others: [{ id: 'codex', reading: account }],
  };

  const twoRows = { ...layout, width: 34, bodyRows: 7 };

  assert.deepEqual(
    statusFooter(quotaOnly, now, { ...twoRows, error: 'offline' }),
    {
      errors: ['offline'],
      lines: ['CODEX ' + balance + ' credits'],
      yielded: 0,
    },
  );

  assert.deepEqual(
    statusFooter(status, now, {
      width: 28,
      height: 8,
      bodyRows: 7,
      release: 2,
    }),
    {
      errors: [],
      lines: [balance + ' credits', 'BLOCKED'],
      yielded: 2,
    },
  );

  assert.deepEqual(statusFooter(quotaOnly, now, twoRows).lines, [
    'CODEX ' + balance + ' credits',
    'Details: /delegation',
  ]);

  assert.deepEqual(statusFooter(quotaOnly, now, { ...twoRows, release: 1 }), {
    lines: ['CODEX ' + balance + ' credits', 'BLOCKED', 'Details: /delegation'],
    errors: [],
    yielded: 1,
  });

  assert.deepEqual(
    statusFooter(
      {
        ...status,
        account: undefined,
        others: [{ id: 'codex', reading: account }],
      },
      now,
      { ...layout, width: 34, bodyRows: 6, error: 'offline' },
    ),
    {
      errors: ['offline'],
      lines: ['CODEX ' + balance + ' credits', 'BLOCKED'],
      yielded: 0,
    },
  );

  assert.deepEqual(statusFooter(status, now, layout).lines, [
    balance + ' credits',
  ]);

  assert.deepEqual(statusFooter(status, now, { ...layout, width: 34 }).lines, [
    balance + ' credits BLOCKED',
  ]);

  assert.deepEqual(
    statusFooter(status, now, { ...layout, width: 34, release: 1 }),
    {
      lines: [balance + ' credits BLOCKED', 'Details: /delegation'],
      errors: [],
      yielded: 1,
    },
  );
});

test('a narrow footer keeps the complete count of hidden error rows', () => {
  for (const [width, summary] of [
    [3, '+37'],
    [2, '37'],
    [1, '…'],
  ] as const) {
    const { errors } = statusFooter({ cwd: '/work', usage: {} }, Date.now(), {
      width,
      height: 10,
      bodyRows: 5,
      error: Array(38).fill('x').join('\n'),
    });

    assert.deepEqual(errors, ['x', summary]);
  }
});

test('errors without funding leave the required body rows visible', () => {
  const { lines, errors } = statusFooter({ usage: {}, cwd: '/work' }, now, {
    width: 28,
    height: 24,
    bodyRows: 14,
    error: 'long error '.repeat(100),
  });

  assert.equal(lines.length, 2);
  assert.equal(errors.length, 7);
  assert.match(errors.at(-1)!, /more rows$/);
  assert.equal(1 + lines.length + errors.length + 14, 24);
});

test('a clipped error uses an ellipsis when its first grapheme would fill the row', () => {
  for (const [width, error] of [
    [2, '界x'],
    [1, 'xa'],
  ] as const) {
    const { errors } = statusFooter({ usage: {}, cwd: '/work' }, now, {
      width,
      height: 8,
      bodyRows: 4,
      error,
    });

    assert.deepEqual(errors, ['…']);
  }
});

const seconds = now / 1000;

test('tiny footer errors leave the full raw-unit funding height and reserved body rows', () => {
  for (const [bodyRows, release, expectedErrors, borrowed] of [
    [6, 0, 2, 0],
    [7, 0, 1, 0],
    [8, 0, 0, 0],
    [10, 4, 0, 2],
  ] as const) {
    const { lines, errors, yielded } = statusFooter(
      {
        usage: {},
        cwd: '/work',
        account: {
          limits: [],
          funding: {
            kind: 'extra-usage',
            enabled: false,
            used: 651,
            limit: 10000,
            currency: 'USD',
            decimalPlaces: null,
            observedAt: now,
          },
        },
      },
      now,
      {
        width: 28,
        height: 13,
        bodyRows,
        release,
        error: release
          ? undefined
          : 'A long error which wraps across several rows. '.repeat(3),
      },
    );

    assert.deepEqual(lines, [
      'extra off: USD 651 minor',
      'units spent / USD 10000',
      'minor units cap',
      'Details: /delegation',
    ]);

    assert.equal(errors.length, expectedErrors);
    assert.equal(yielded, borrowed);
    assert.equal(1 + lines.length + errors.length + bodyRows - yielded, 13);

    // one row shows the error's start; two or more end with the count
    if (expectedErrors === 1) assert.match(errors[0]!, /^A long error .*…$/);

    if (expectedErrors === 2) assert.match(errors.at(-1)!, /more rows$/);
  }
});

test('a footer with no room takes its minimum rows and one error row from the release', () => {
  const footer = (release: number, height: number, error?: string) =>
    statusFooter({ usage: {}, cwd: '/work', model: 'model' }, now, {
      width: 78,
      height,
      bodyRows: Math.min(height - 1, 10),
      error,
      release,
    });

  // 80x13: two status rows fit, and the release adds the error's row
  const withError = footer(5, 13, 'nonexistent is not installed.');
  assert.equal(withError.lines.length, 2);
  assert.deepEqual(withError.errors, ['nonexistent is not installed.']);
  assert.equal(withError.yielded, 1);

  for (const [height, borrowed] of [
    [12, 1],
    [10, 2],
  ] as const) {
    const { lines, yielded } = footer(5, height);
    assert.equal(lines.length, 2);
    assert.equal(yielded, borrowed);
  }

  // a release smaller than the minimum footer gives nothing up
  assert.deepEqual(footer(1, 7), { lines: [], errors: [], yielded: 0 });
  assert.deepEqual(footer(0, 12), { lines: [], errors: [], yielded: 0 });
});

for (const [width, balance] of [
  [20, ['extra off: USD 6.51', 'spent / USD 100.00', 'cap']],
  [26, ['extra off: USD 6.51 spent', '/ USD 100.00 cap']],
] as const) {
  test(`the tiny footer keeps the full balance and delegation pointer at width ${width}`, () => {
    const lines = statusLines(
      {
        usage: {},
        cwd: '/work',
        account: {
          limits: [],
          funding: {
            kind: 'extra-usage',
            enabled: false,
            used: 651,
            limit: 10000,
            currency: 'USD',
            decimalPlaces: 2,
            observedAt: now,
          },
        },
      },
      now,
      width,
      2,
    );

    assert.deepEqual(lines, [...balance, 'Details: /delegation']);
    assert.ok(lines.every((line) => stringWidth(line) <= width));
  });
}

test('the status line shows reported fields with the context capacity beside its percentage', () => {
  const [first, second] = statusLines(
    {
      model: 'GPT-5.5-Codex',
      effort: 'xhigh',
      usage: {
        context: 45.8,
        contextWindow: 828400,
        lines: { added: 12, removed: 3 },
      },
      account: {
        limits: [
          {
            window: '5H',
            percent: 23.4,
            resetsAt: seconds + 2 * 3600 + 600,
            observedAt: now,
          },
          {
            window: '7D',
            percent: 41,
            resetsAt: seconds + 3 * 86_400 + 7200,
            observedAt: now,
          },
        ],
      },
      openedAt: now - (65 * 60 + 59) * 1000,
      cwd: '/work/witch',
      repository: {
        branch: 'feat/x',
        ahead: 1,
        behind: 2,
        staged: 3,
        modified: 4,
        conflicts: 1,
        untracked: 5,
        pullRequest: {
          number: 7,
          url: 'https://github.com/o/r/pull/7',
          state: 'OPEN',
          branch: 'feat/x',
          commit: 'a1b2c3',
          base: 'main',
          checks: 'passing',
        },
      },
    },
    now,
  );

  assert.equal(
    stripAnsi(first),
    'GPT-5.5-CODEX | XHIGH | 1H05M | 5H 23% 2h10m 7D 41% 3d2h',
  );

  assert.equal(
    stripAnsi(second),
    'CTX 45% (828.4K) ████░░░░░░ | witch | feat/x ↑1 ↓2 +3 ~4 !1 ?5 | PR#7 ✓ | 12+/3-',
  );

  assert.ok(
    second.includes(
      '\u001b]8;;https://github.com/o/r/pull/7\u0007\u001b[4mPR#7',
    ),
  );

  assert.ok(
    second.includes('\u001b]8;;vscode://file/work/witch\u0007\u001b[4mwitch'),
  );
});

test('what no agent or repository reported yet takes the script defaults, and Git and limits stay out', () => {
  const lines = statusLines({ usage: {}, cwd: '/work/witch' }, now).map(
    (line) => stripAnsi(line),
  );

  assert.deepEqual(lines, [
    '? | DEFAULT | 0M',
    'CTX 0% ░░░░░░░░░░ | witch | 0+/0-',
  ]);
});

test('an unconfirmed effort leaves the effort segment out of the full row and the funding fallback', () => {
  const status = { model: 'GPT-X', effort: null, usage: {}, cwd: '/work' };
  assert.equal(stripAnsi(statusLines(status, now)[0]), 'GPT-X | 0M');

  const funded = {
    ...status,
    account: {
      // limits lengthen the full row past the fallback, which then has room for the model row
      limits: [
        {
          window: '5H',
          percent: 23,
          resetsAt: seconds + 7200,
          observedAt: now,
        },
        {
          window: '7D',
          percent: 41,
          resetsAt: seconds + 86_400,
          observedAt: now,
        },
      ],
      funding: {
        kind: 'extra-usage' as const,
        enabled: false,
        used: 651,
        limit: 10000,
        currency: 'USD',
        decimalPlaces: 2,
        observedAt: now,
      },
    },
  };

  assert.deepEqual(
    statusLines(funded, now, 22, 4).map((line) => stripAnsi(line)),
    [
      'GPT-X',
      'extra off: USD 6.51',
      'spent / USD 100.00 cap',
      'Details: /delegation',
    ],
  );
});

test('a directory name with a line break stays on the second status row', () => {
  const lines = statusLines({ usage: {}, cwd: '/work/dry\nline' }, now).map(
    (line) => stripAnsi(line),
  );

  assert.deepEqual(lines, [
    '? | DEFAULT | 0M',
    'CTX 0% ░░░░░░░░░░ | dry line | 0+/0-',
  ]);
});

test('a model or effort carrying a link sequence shows as plain text', () => {
  const forged = (text: string) =>
    `\u001b]8;;x-evil:payload\u0007${text}\u001b]8;;\u0007`;

  const [first] = statusLines(
    { model: forged('model'), effort: forged('high'), usage: {}, cwd: '/w' },
    now,
  );

  assert.ok(!first!.includes('\u001b]8;;'), JSON.stringify(first));
  assert.equal(stripAnsi(first!), 'MODEL | HIGH | 0M');
});

test('a conversation opened since the clock was last read shows 0M, not a negative time', () => {
  const [first] = statusLines(
    { usage: {}, cwd: '/w', openedAt: now + 300 },
    now,
  );

  assert.equal(stripAnsi(first), '? | DEFAULT | 0M');
});

test('limits turn yellow at 70% and red at 90%, a past reset shows dim with its age, and the bar warms from 40%', () => {
  const [first] = statusLines(
    {
      usage: {},
      account: {
        limits: [
          { window: '5H', percent: 69.4, observedAt: now },
          {
            window: '7D',
            percent: 69.6,
            resetsAt: seconds - 60,
            observedAt: now,
          },
          { window: '30D', percent: 90, observedAt: now },
        ],
      },
      cwd: '/w',
    },
    now,
  );

  assert.equal(
    stripAnsi(first),
    '? | DEFAULT | 0M | 5H 69% 7D 70%  0M OLD 30D 90%',
  );

  assert.ok(first.includes('5H 69% '), first);
  assert.ok(first.includes('\u001b[2m7D 70%  0M OLD\u001b[22m'), first);

  const [yellow] = statusLines(
    {
      usage: {},
      account: { limits: [{ window: '7D', percent: 70, observedAt: now }] },
      cwd: '/w',
    },
    now,
  );

  assert.ok(yellow.includes('7D \u001b[33m70%\u001b[39m'), yellow);
  assert.ok(first.includes('30D \u001b[31m90%\u001b[39m'), first);

  const bar = (context: number) =>
    statusLines({ usage: { context }, cwd: '/w' }, now)[1];

  assert.ok(!bar(39).includes('\u001b[38;2'));
  assert.ok(bar(45).includes('\u001b[38;2;255;255;128m'));
  assert.ok(bar(55).includes('\u001b[38;2;255;128;0m'));
  assert.ok(bar(60).includes('\u001b[38;2;255;0;0m'));
});

test('a merged pull request says so in magenta, a closed one plainly, checks get their marks, and a conflict is marked even when its pull request read failed', () => {
  const line = (
    state: 'OPEN' | 'MERGED' | 'CLOSED',
    checks?: 'passing' | 'failing' | 'pending' | 'none',
    { conflict = false, read = true } = {},
  ) => {
    const pullRequest = {
      number: 3,
      url: 'https://x.test/3',
      state,
      branch: 'feat/x',
      commit: 'a1b2c3',
      base: 'main',
      checks,
    };

    return statusLines(
      {
        usage: {},
        cwd: '/w',
        repository: repositoryRead({
          branch: 'main',
          ...(read ? { pullRequest } : {}),
          ...(conflict ? { conflict: { pullRequest } } : {}),
        }),
      },
      now,
    )[1];
  };

  const pr = (...args: Parameters<typeof line>) => stripAnsi(line(...args));
  assert.ok(pr('MERGED').includes('| main | PR#3 MERGED |'));
  assert.ok(line('MERGED').includes('\u001b[35mMERGED\u001b[39m'));
  assert.ok(pr('CLOSED').includes('| PR#3 CLOSED |'));
  assert.ok(pr('OPEN', 'failing').includes('| PR#3 ✗ |'));
  assert.ok(pr('OPEN', 'pending').includes('| PR#3 … |'));
  assert.ok(pr('OPEN', 'passing').includes('| PR#3 ✓ |'));
  assert.ok(pr('OPEN', 'none').includes('| PR#3 NO CHECKS |'));

  assert.ok(
    pr('OPEN', 'passing', { conflict: true }).includes('| PR#3 ✓ CONFLICT |'),
  );

  assert.ok(
    pr('OPEN', 'passing', { conflict: true, read: false }).includes(
      '| PR#3 CONFLICT |',
    ),
  );
});

test('a crowded footer keeps the stale check name visible beside its result and wraps within its row budget', async () => {
  const name = 'verify-' + 'x'.repeat(80);

  const status = {
    cwd: '/work/witch',
    usage: { context: 12, contextWindow: 200_000 },
    repository: repositoryRead({
      branch: 'fix/stale-check-status',
      pullRequest: pullRequest({ checks: 'failing', staleChecks: [name] }),
    }),
  };

  const render = async (rows: number, width = 80) => {
    const lines = statusLines(status, now, width - 2, rows);
    const ui = show(createElement(StatusLine, { lines, padding: 1 }), width);

    try {
      await until('PR rendered', () => ui.text().trim().length > 0);

      return ui.text().trim();
    } finally {
      ui.unmount();
    }
  };

  const wrapped = await render(4);
  assert.match(wrapped, /PR#7 ✗ stale status:/);
  assert.match(wrapped, /CTX 12%/);
  assert.ok(wrapped.replace(/\s/g, '').includes(name), wrapped);
  const limited = await render(2);
  assert.equal(limited.split('\n').length, 2);
  assert.match(limited, /PR#7 ✗ stale status: verify-x+…$/);
  assert.match(await render(2, 22), /stale: verify-x+…$/);

  status.repository.pullRequest = pullRequest({
    checks: 'failing',
    staleChecks: ['検証'.repeat(20)],
  });

  assert.match(await render(2, 25), /stale: 検証.*…$/);

  const conflict = pullRequest({
    mergeable: 'CONFLICTING',
    staleChecks: ['verify'],
  });

  status.repository = repositoryRead({
    pullRequest: conflict,
    conflict: { pullRequest: conflict },
  });

  assert.match(await render(2, 22), /✓ stale: verify/);
  assert.match(await render(2, 17), /✓ stale: verify$/);
  assert.match(await render(2, 12), /✓ !verify/);

  status.repository = repositoryRead({
    pullRequestAbsent: true,
    branch: 'main',
    followed: [pullRequest({ staleChecks: ['  ᄀ가\njob', 'lint'] })],
  });

  assert.match(await render(4), /stale status: ᄀ가 job, lint/);
  assert.match(await render(2, 26), /stale: ᄀ가/);

  status.repository = repositoryRead({
    pullRequest: pullRequest({ checks: 'failing' }),
  });

  const clean = await render(2);
  assert.match(clean, /PR#7 ✗/);
  assert.doesNotMatch(clean, /stale status/);
});

test('wrapped funding and errors leave the remaining footer row for a stale check', () => {
  const { lines, errors } = statusFooter(
    {
      cwd: '/work',
      model: 'a long model name',
      usage: {},
      account: {
        limits: [],
        funding: {
          kind: 'extra-usage',
          enabled: true,
          used: 651,
          limit: 10000,
          currency: 'USD',
          decimalPlaces: 2,
          observedAt: now,
        },
      },
      repository: repositoryRead({
        pullRequest: pullRequest({
          staleChecks: ['verify-' + 'x'.repeat(100)],
        }),
      }),
    },
    now,
    { width: 30, height: 16, bodyRows: 10, error: 'offline' },
  );

  assert.deepEqual(errors, ['offline']);
  assert.equal(lines.length, 4);
  assert.match(stripAnsi(lines.at(-1)!), /verify-x.*…$/);
});

test('a followed pull request shows only once the branch is read as having none of its own', () => {
  const pullRequest = (number: number, state: 'OPEN' | 'MERGED' = 'OPEN') => ({
    number,
    url: `https://x.test/${number}`,
    state,
    branch: `feat/${number}`,
    commit: 'a1b2c3',
    base: 'main',
    ...(state === 'OPEN' ? { checks: 'passing' as const } : {}),
  });

  const line = (fields: Parameters<typeof repositoryRead>[0]) =>
    stripAnsi(
      statusLines(
        {
          usage: {},
          cwd: '/w',
          repository: repositoryRead({
            branch: 'main',
            pullRequestAbsent: true,
            ...fields,
          }),
        },
        now,
      )[1]!,
    );

  assert.ok(line({ followed: [pullRequest(3)] }).includes('| main | PR#3 ✓ |'));

  // a pending read and a failed one both leave the branch's own pull request unknown
  for (const unread of [{}, { pullRequestFailure: 'HTTP 502' }]) {
    const repository = repositoryRead({
      branch: 'main',
      followed: [pullRequest(3)],
      ...unread,
    });

    assert.ok(
      stripAnsi(
        statusLines({ usage: {}, cwd: '/w', repository }, now)[1]!,
      ).endsWith('| main | 0+/0-'),
    );
  }

  // the first is the one whose branch was left most recently
  assert.ok(
    line({ followed: [pullRequest(3), pullRequest(6)] }).includes(
      '| main | PR#3 ✓ |',
    ),
  );

  assert.ok(
    line({
      pullRequest: pullRequest(4, 'MERGED'),
      followed: [pullRequest(3)],
    }).includes('| main | PR#4 MERGED |'),
  );

  assert.ok(
    line({
      conflict: { pullRequest: pullRequest(5) },
      followed: [pullRequest(3)],
    }).includes('| main | PR#5 CONFLICT |'),
  );
});

test('other runtimes follow the live one as percents, dim when not current, and ? with no reading', () => {
  const [first] = statusLines(
    {
      usage: {},
      cwd: '/w',
      account: {
        limits: [
          {
            window: '7D',
            percent: 49,
            resetsAt: seconds + 86_400,
            observedAt: now,
          },
        ],
      },
      others: [
        {
          id: 'claude',
          reading: {
            limits: [
              { window: '5H', percent: 20, observedAt: now - 11 * 60_000 },
              { window: '7D', percent: 75, observedAt: now },
            ],
          },
        },
        { id: 'other' },
      ],
    },
    now,
  );

  assert.equal(
    stripAnsi(first),
    '? | DEFAULT | 0M | 7D 49% 1d0h | CLAUDE 5H 20% 7D 75% | OTHER ?',
  );

  assert.ok(first.includes('\u001b[2m5H 20%\u001b[22m'), first);
});

test('a first row that would overflow drops the live reset times, so the other runtime stays whole', () => {
  const window = (name: string, percent: number, reset?: number): Limit => ({
    window: name,
    percent,
    observedAt: now,
    ...(reset === undefined ? {} : { resetsAt: seconds + reset }),
  });

  const first = (codex: Limit[]) =>
    statusLines(
      {
        model: 'gpt-6.1-terra',
        effort: 'xhigh',
        usage: {},
        cwd: '/w',
        openedAt: now - 83 * 60_000,
        account: { limits: codex },
        others: [
          {
            id: 'claude',
            reading: { limits: [window('5H', 20), window('7D', 75)] },
          },
        ],
      },
      now,
      78,
    )[0];

  const both = first([
    window('5H', 12, 2 * 3600 + 600),
    window('7D', 40, 3 * 86_400 + 7200),
  ]);

  assert.equal(
    stripAnsi(both),
    'GPT-6.1-TERRA | XHIGH | 1H23M | 5H 12% 7D 40% | CLAUDE 5H 20% 7D 75%',
  );

  assert.ok(stringWidth(both) <= 78);

  assert.equal(
    stripAnsi(first([window('7D', 40, 3 * 86_400 + 7200)])),
    'GPT-6.1-TERRA | XHIGH | 1H23M | 7D 40% 3d2h | CLAUDE 5H 20% 7D 75%',
  );
});
