import assert from 'node:assert/strict';
import { rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { createElement } from 'react';
import { test, vi } from 'vitest';
import { accountReading } from '../../../src/agents/claude/usage.js';
import type { AccountReading } from '../../../src/agents/types.js';
import {
  AccountUsage,
  creditCapacity,
  fundingText,
  headroom,
  includedPermission,
  limitsFor,
  usageContext,
  USAGE_CURRENT_MS,
} from '../../../src/core/runtime/usage.js';
import {
  clearConversationContext,
  type ConversationRecord,
} from '../../../src/core/state.js';
import { transferRefusal } from '../../../src/core/coordination/task-transfer.js';
import { App } from '../../../src/ui/App.js';
import { accountRows } from '../../../src/ui/status/status-rows.js';
import { close, controlledFixture } from '../../fixtures/codex-adapter.js';
import {
  continuation,
  exhaustion,
} from '../../fixtures/coordinator-exhaustion.js';
import { ENTER, fake, show, sidebarTerminal } from '../../fixtures/ui.js';
import { png } from '../../fixtures/png.js';
import { scratch } from '../../fixtures/scratch.js';
import { appears, until } from '../../fixtures/within.js';

/** the sidebar's column read as one line, since its usage rows wrap where the sidebar's width puts the breaks. */
const sidebarText = (text: string) =>
  text
    .split('\n')
    .map((line) => line.slice(line.lastIndexOf('┃') + 1))
    .join(' ')
    .replace(/\s+/g, ' ');

test('clearing a rerouted session keeps effort only for the restored model', () => {
  const { coordinator } = fake({});
  const record = structuredClone(coordinator.snapshot.conversation!);

  const info = {
    id: 's',
    agent: record.agent,
    model: 'destination',
    nativeEffort: 'low',
    effortModel: 'configured',
    permissionMode: 'default',
    hasHistory: true,
  };

  clearConversationContext(record, info);
  assert.equal(record.sessions[record.agent]?.model, 'destination');
  assert.equal(record.sessions[record.agent]?.effort, undefined);

  clearConversationContext(record, {
    ...info,
    modelBeforeFallback: 'configured',
  });

  assert.equal(record.sessions[record.agent]?.model, 'configured');
  assert.equal(record.sessions[record.agent]?.effort, 'low');
});

test('native Codex credit states reach both rendered layouts beside a full weekly window', async () => {
  const f = await controlledFixture();

  const { app, coordinator } = fake({
    agents: [
      { id: 'codex', label: 'Codex', installed: true },
      { id: 'claude', label: 'Claude', installed: true },
    ],
    accounts: {},
    native: {
      id: 's',
      agent: 'codex',
      model: 'gpt-6.1-sol',
      permissionMode: 'read-only',
      hasHistory: false,
    },
  });

  const store = new AccountUsage([], (accounts) =>
    coordinator.publish({ accounts }),
  );

  store.report(
    'claude',
    accountReading(
      {
        rate_limits_available: true,
        rate_limits: {
          limits: [],
          extra_usage: {
            is_enabled: false,
            used_credits: 651,
            monthly_limit: 10000,
            currency: 'USD',
            decimal_places: 2,
          },
        },
      },
      { limits: [] },
    ),
  );

  const ui = show(
    createElement(App, { coordinator: app, onExit() {} }),
    sidebarTerminal,
    40,
  );

  try {
    await f.session.readAccountUsage!();

    for (const [credits, expected, capacity] of [
      [
        { hasCredits: true, unlimited: false, balance: '12345.678900' },
        '12345.678900 credits',
        'available',
      ],
      [
        { hasCredits: true, unlimited: false, balance: '9876.543210' },
        '9876.543210 credits',
        'available',
      ],
      [
        { hasCredits: false, unlimited: false, balance: '0' },
        '0 credits',
        'unavailable',
      ],
      [
        { hasCredits: false, unlimited: true, balance: null },
        'unlimited credits',
        'available',
      ],
      [
        { hasCredits: true, unlimited: false, balance: null },
        'credits available; balance unavailable',
        'available',
      ],
      [
        { hasCredits: false, unlimited: false, balance: null },
        'no credits',
        'unavailable',
      ],
      [null, 'credits unavailable', 'unknown'],
    ] as const) {
      await writeFile(
        join(f.cwd, 'account-usage.json'),
        JSON.stringify({
          accountId: 'test-account',
          rateLimits: {
            limitId: 'codex',
            primary: {
              usedPercent: 100,
              windowDurationMins: 10080,
              resetsAt: 2000000000,
            },
            secondary: null,
            credits,
            spendControlReached: false,
            rateLimitReachedType: 'rate_limit_reached',
          },
        }),
      );

      await f.session.readAccountUsage!();
      const account = f.session.usage.account!;
      store.report('codex', account);
      assert.equal(creditCapacity(account, Date.now()), capacity);
      assert.equal(fundingText(account.funding!), expected);

      for (const width of [sidebarTerminal, 80]) {
        ui.resize(width);

        const accountText = () =>
          width === sidebarTerminal
            ? sidebarText(ui.text())
            : ui.text().replace(/\s+/g, ' ');

        await until(
          expected,
          () =>
            expected
              .split('; ')
              .every((part) => accountText().includes(part)) &&
            ui.text().split('\n')[0]!.includes('┃') ===
              (width === sidebarTerminal),
        );

        assert.match(ui.text(), /7D 100%/);

        assert.match(
          accountText(),
          /CLAUDE extra off: USD 6.51 spent \/ USD 100.00 cap/,
        );

        for (const old of ['12345.678900', '9876.543210'])
          if (old !== credits?.balance) assert.ok(!ui.text().includes(old));

        assert.equal(ui.text().split('\n').length, 40);
      }
    }
  } finally {
    ui.unmount();
    await close(f.session, f.cwd);
  }
});

test("Codex's included-usage permission survives rolling updates until a read replaces it, and a null one stays null", async () => {
  const f = await controlledFixture();

  const usage = (ordinaryUsageAllowed: boolean | null) =>
    writeFile(
      join(f.cwd, 'account-usage.json'),
      JSON.stringify({
        accountId: 'test-account',
        ordinaryUsageAllowed,
        rateLimits: {
          limitId: 'codex',
          primary: {
            usedPercent: 100,
            windowDurationMins: 10080,
            resetsAt: 2000000000,
          },
        },
      }),
    );

  try {
    // the startup read would otherwise join the next one and can catch the file mid-write
    await f.session.readAccountUsage!();
    await usage(true);
    await f.session.readAccountUsage!();
    const allowed = f.session.usage.account!.ordinaryUsage!;
    assert.equal(allowed.allowed, true);
    const account = f.session.usage.account!;

    const { coordinator } = fake({
      accounts: { codex: account },
      usage: { account },
    });

    const state = {
      ...coordinator.snapshot,
      conversation: { ...coordinator.snapshot.conversation!, agent: 'codex' },
    };

    assert.match(transferRefusal(state, true)!, /included usage/);
    assert.equal(transferRefusal(state, false), undefined);

    state.accounts = {
      codex: { ...account, exhausted: [{ at: Date.now(), balance: null }] },
    };

    assert.equal(transferRefusal(state, true), undefined);

    await f.emit({
      method: 'account/rateLimits/updated',
      params: {
        rateLimits: {
          limitId: 'codex',
          primary: {
            usedPercent: 100,
            windowDurationMins: 10080,
            resetsAt: 2000000000,
          },
        },
      },
    });

    assert.equal(f.session.usage.account!.ordinaryUsage, allowed);
    await usage(null);
    await f.session.readAccountUsage!();
    assert.equal(f.session.usage.account!.ordinaryUsage!.allowed, null);
  } finally {
    await close(f.session, f.cwd);
  }
});

test('a sparse Codex slot keeps the last named window alongside new permission and credits', async () => {
  const f = await controlledFixture();
  const file = join(f.cwd, 'account-usage.json');
  const reset = Math.floor(Date.now() / 1000) + 3600;

  try {
    await f.session.readAccountUsage!();

    await writeFile(
      file,
      JSON.stringify({
        accountId: 'test-account',
        ordinaryUsageAllowed: false,
        rateLimits: {
          limitId: 'codex',
          primary: {
            usedPercent: 100,
            windowDurationMins: 10080,
            resetsAt: reset,
          },
          credits: null,
        },
      }),
    );

    await f.session.readAccountUsage!();
    const weekly = f.session.usage.account!.limits[0]!;
    assert.equal(weekly.resetsAt, reset);

    await writeFile(
      file,
      JSON.stringify({
        accountId: 'test-account',
        ordinaryUsageAllowed: true,
        rateLimits: {
          limitId: 'codex',
          primary: { usedPercent: 99 },
          secondary: { usedPercent: 25, windowDurationMins: 300 },
          credits: { hasCredits: true, unlimited: false, balance: '17' },
          spendControlReached: false,
          rateLimitReachedType: null,
        },
      }),
    );

    await f.session.readAccountUsage!();
    const account = f.session.usage.account!;
    assert.equal(account.ordinaryUsage?.allowed, true);
    assert.equal(creditCapacity(account, Date.now()), 'available');

    assert.deepEqual(
      account.limits.map(({ window, percent, resetsAt }) => [
        window,
        percent,
        resetsAt,
      ]),
      [
        ['5H', 25, undefined],
        ['7D', 100, reset],
      ],
    );

    assert.deepEqual(account.limits[1], weekly);
  } finally {
    await close(f.session, f.cwd);
  }
});

test('a rolling update retains the credit timestamp, ignores another quota, and cannot erase a spending denial', async () => {
  const f = await controlledFixture();

  try {
    await f.session.readAccountUsage!();

    await writeFile(
      join(f.cwd, 'account-usage.json'),
      JSON.stringify({
        accountId: 'one',
        rateLimits: {
          limitId: 'codex',
          credits: { hasCredits: true, unlimited: false, balance: '123.456' },
          spendControlReached: false,
          rateLimitReachedType: null,
        },
      }),
    );

    await f.session.readAccountUsage!();
    const initial = f.session.usage.account!;

    await f.emit({
      method: 'account/rateLimits/updated',
      params: {
        rateLimits: {
          limitId: 'codex',
          credits: null,
          primary: {
            usedPercent: 100,
            windowDurationMins: 10080,
            resetsAt: 2000000000,
          },
        },
      },
    });

    assert.equal(f.session.usage.account!.funding, initial.funding);

    await f.emit({
      method: 'account/rateLimits/updated',
      params: {
        rateLimits: {
          limitId: 'other',
          credits: { hasCredits: false, unlimited: false, balance: '0' },
        },
      },
    });

    assert.equal(f.session.usage.account!.funding, initial.funding);

    await f.emit({
      method: 'account/rateLimits/updated',
      params: {
        rateLimits: {
          limitId: 'other',
          rateLimitReachedType: 'workspace_member_credits_depleted',
        },
      },
    });

    assert.equal(f.session.usage.account!.funding, initial.funding);

    assert.equal(
      creditCapacity(f.session.usage.account!, Date.now()),
      'unavailable',
    );

    await f.session.readAccountUsage!();

    assert.equal(
      creditCapacity(f.session.usage.account!, Date.now()),
      'available',
    );

    await f.emit({
      method: 'account/rateLimits/updated',
      params: { rateLimits: { limitId: 'codex', spendControlReached: true } },
    });

    assert.equal(
      creditCapacity(f.session.usage.account, Date.now()),
      'unavailable',
    );

    await f.emit({
      method: 'account/rateLimits/updated',
      params: {
        rateLimits: {
          limitId: 'codex',
          credits: { hasCredits: true, unlimited: false, balance: '200.000' },
        },
      },
    });

    assert.equal(
      creditCapacity(f.session.usage.account, Date.now()),
      'unavailable',
    );

    assert.equal(f.session.usage.account!.funding?.kind, 'credits');
    assert.notEqual(f.session.usage.account!.funding, initial.funding);
  } finally {
    await close(f.session, f.cwd);
  }
});

test('a delayed account reply preserves newer native fields and accepts untouched fields', async () => {
  const f = await controlledFixture();
  const requestTime = Date.now();
  const clock = vi.spyOn(Date, 'now').mockReturnValue(requestTime);

  const response = {
    accountId: 'one',
    rateLimits: {
      limitId: 'codex',
      primary: {
        usedPercent: 10,
        windowDurationMins: 300,
        resetsAt: 2000000000,
      },
      secondary: {
        usedPercent: 35,
        windowDurationMins: 10080,
        resetsAt: 2000500000,
      },
      credits: { hasCredits: true, unlimited: false, balance: '123.456' },
      spendControlReached: false,
      rateLimitReachedType: null,
    },
  };

  try {
    await f.session.readAccountUsage!();

    await writeFile(
      join(f.cwd, 'account-usage.json'),
      JSON.stringify(response),
    );

    await f.session.readAccountUsage!();
    await writeFile(join(f.cwd, 'hold-account'), 'yes');
    const pending = f.session.readAccountUsage!();
    await appears(join(f.cwd, 'account-1.json'));
    clock.mockReturnValue(requestTime + 500);

    await f.emit({
      method: 'account/rateLimits/updated',
      params: {
        rateLimits: {
          limitId: 'codex',
          primary: { ...response.rateLimits.primary, usedPercent: 100 },
          credits: { hasCredits: false, unlimited: false, balance: '0' },
          spendControlReached: true,
        },
      },
    });

    const newer = f.session.usage.account!;
    response.rateLimits.secondary.usedPercent = 41;
    await f.reply(1, { result: response }, 'account');
    await pending;
    const reading = f.session.usage.account!;

    assert.deepEqual(reading.identityObservation, {
      observedAt: requestTime + 500,
      requestStartedAt: requestTime,
    });

    assert.equal(
      reading.limits.find(({ window }) => window === '7D')!.requestStartedAt,
      reading.identityObservation!.requestStartedAt,
    );

    assert.equal(reading.funding, newer.funding);
    assert.equal(reading.creditAccess, newer.creditAccess);
    assert.equal(creditCapacity(reading, Date.now()), 'unavailable');

    assert.deepEqual(
      reading.limits.find(({ window }) => window === '5H'),
      newer.limits.find(({ window }) => window === '5H'),
    );

    assert.equal(
      reading.limits.find(({ window }) => window === '7D')?.percent,
      41,
    );

    const next = f.session.readAccountUsage!();
    await appears(join(f.cwd, 'account-2.json'));

    await f.emit({
      method: 'account/rateLimits/updated',
      params: {
        rateLimits: {
          limitId: 'other',
          rateLimitReachedType: 'workspace_member_credits_depleted',
        },
      },
    });

    const denial = f.session.usage.account!.creditAccess;
    response.rateLimits.credits.balance = '789.012';
    await f.reply(2, { result: response }, 'account');
    await next;

    assert.equal(
      fundingText(f.session.usage.account!.funding!),
      '789.012 credits',
    );

    assert.equal(f.session.usage.account!.creditAccess, denial);
    await rm(join(f.cwd, 'hold-account'));
    await f.session.readAccountUsage!();

    assert.equal(
      creditCapacity(f.session.usage.account, Date.now()),
      'available',
    );

    await writeFile(join(f.cwd, 'hold-account'), 'yes');
    const switched = f.session.readAccountUsage!();
    await appears(join(f.cwd, 'account-3.json'));

    await f.emit({
      method: 'account/rateLimits/updated',
      params: { rateLimits: { limitId: 'codex', spendControlReached: true } },
    });

    await f.reply(3, { result: { ...response, accountId: 'two' } }, 'account');
    await switched;
    assert.equal(f.session.usage.account!.identity, 'two:codex');

    assert.equal(
      creditCapacity(f.session.usage.account, Date.now()),
      'available',
    );
  } finally {
    clock.mockRestore();
    await close(f.session, f.cwd);
  }
});

test.each(['failed', 'completed'] as const)(
  'a destination refusal holds the queue after a %s continuation even when the source regains usage',
  async (status) => {
    const { coordinator, claude, codex } = await exhaustion();

    try {
      await coordinator.selectModel({ agent: 'codex', id: 'gpt-6.1-astra' });
      const connect = claude.connect.bind(claude);
      let recoveredBeforeReturn = false;

      vi.spyOn(claude, 'connect').mockImplementationOnce(async (options) => {
        const session = await connect(options);
        const send = session.send.bind(session);

        session.send = async (prompt, opts) => {
          if (prompt !== continuation) return send(prompt, opts);

          await coordinator.send('Keep queued');

          if (status === 'completed')
            await writeFile(
              join(options.memoryDirectories[1]!, 'MEMORY.md'),
              'Destination note.',
            );

          options.onEvent({ type: 'exhausted' });

          codex.accountRead = async () => ({
            limits: [],
            ordinaryUsage: { allowed: true, observedAt: Date.now() },
          });

          const refusal = coordinator.snapshot.accounts.codex?.exhausted?.[0];
          assert.ok(refusal);

          await coordinator.accountUsage.refresh('codex', options.cwd, {
            force: true,
            after: refusal.at,
          });

          const recovered = coordinator.snapshot.accounts.codex;
          assert.equal(includedPermission(recovered, Date.now()), true);
          recoveredBeforeReturn = !recovered?.exhausted?.length;

          if (status === 'completed') return { status, text: 'Done' };

          return {
            status,
            text: '',
            error: 'Input consumption could not be verified',
          };
        };

        return session;
      });

      codex.exhaust = (prompt) => prompt === 'Start';
      await coordinator.send('Start');
      assert.ok(recoveredBeforeReturn);

      if (status === 'completed') {
        assert.equal(coordinator.snapshot.phase, 'recovery');
        assert.match(coordinator.snapshot.recovery!.diff, /Destination note/);
        await coordinator.recoverMemory('accept');
      }

      assert.equal(coordinator.snapshot.phase, 'idle');
      assert.equal(coordinator.snapshot.conversation?.agent, 'claude');
      assert.deepEqual(coordinator.snapshot.queue, ['Keep queued']);
      assert.equal(coordinator.snapshot.queueOwned, false);

      assert.deepEqual(
        codex.inputs.map(({ prompt }) => prompt),
        ['Start'],
      );
    } finally {
      await coordinator.close();
    }
  },
);

for (const [name, limitId, accountId, minutes, denial, expectedPercent] of [
  ['ignores another quota', 'codex_other', 'one', 60, null, 10],
  ['ignores another quota without identity', 'codex_other', null, 60, null, 10],
  ['keeps its own newer window', 'codex', 'one', 300, null, 70],
  [
    'keeps workspace denial without borrowing quota windows',
    'codex_other',
    'one',
    60,
    'workspace_member_credits_depleted',
    10,
  ],
] as const)
  test(`the first account read ${name}`, async () => {
    const f = await controlledFixture('initial-account');

    try {
      const pending = f.session.readAccountUsage!();
      await appears(join(f.cwd, 'account-1.json'));

      await f.emit({
        method: 'account/rateLimits/updated',
        params: {
          rateLimits: {
            limitId,
            primary: {
              usedPercent: 70,
              windowDurationMins: minutes,
              resetsAt: 2000000000,
            },
            credits: null,
            spendControlReached: null,
            rateLimitReachedType: denial,
          },
        },
      });

      await f.reply(
        1,
        {
          result: {
            accountId,
            rateLimits: {
              limitId: 'codex',
              primary: {
                usedPercent: 10,
                windowDurationMins: 300,
                resetsAt: 2000000000,
              },
              credits: {
                hasCredits: true,
                unlimited: false,
                balance: '123.456',
              },
              spendControlReached: false,
              rateLimitReachedType: null,
            },
          },
        },
        'account',
      );

      await pending;
      const reading = f.session.usage.account!;

      assert.deepEqual(
        reading.limits.map(({ window, percent }) => ({ window, percent })),
        [{ window: '5H', percent: expectedPercent }],
      );

      assert.equal(fundingText(reading.funding!), '123.456 credits');

      assert.equal(
        creditCapacity(reading, Date.now()),
        denial ? 'unavailable' : 'available',
      );
    } finally {
      await close(f.session, f.cwd);
    }
  });

test('Claude spend keeps native units and disabled state, and a cached failure cannot refresh it', () => {
  const now = 2000000000000;
  vi.spyOn(Date, 'now').mockReturnValue(now);

  try {
    const raw = {
      rate_limits_available: true,
      rate_limits: {
        seven_day: { utilization: 100, resets_at: null },
        limits: [],
        extra_usage: {
          is_enabled: false,
          monthly_limit: 10000,
          used_credits: 651,
          currency: 'USD',
          decimal_places: 2,
        },
      },
    };

    const first = accountReading(raw, { limits: [] })!;

    assert.deepEqual(first.funding, {
      kind: 'extra-usage',
      enabled: false,
      used: 651,
      limit: 10000,
      currency: 'USD',
      decimalPlaces: 2,
      observedAt: now - 60000,
    });

    assert.equal(creditCapacity(first, now), 'unavailable');
    vi.spyOn(Date, 'now').mockReturnValue(now + USAGE_CURRENT_MS + 1);

    const failed = accountReading(
      { ...raw, rate_limits: { ...raw.rate_limits, limits: undefined } },
      first,
    )!;

    assert.equal(failed.limits, first.limits);
    assert.equal(failed.funding, first.funding);
    assert.equal(failed.creditAccess, first.creditAccess);
    assert.equal(creditCapacity(failed, Date.now()), 'unknown');

    const malformed = accountReading(
      {
        ...raw,
        rate_limits: {
          ...raw.rate_limits,
          extra_usage: { is_enabled: 'invalid' },
        },
      },
      first,
    )!;

    assert.equal(malformed.funding, first.funding);
    assert.equal(malformed.limits[0]!.percent, 100);
  } finally {
    vi.restoreAllMocks();
  }
});

test('credit access expires independently of newly observed windows', () => {
  const now = 2000000000000;

  const account: AccountReading = {
    limits: [{ window: '7D', percent: 100, observedAt: now }],
    funding: {
      kind: 'credits',
      balance: '123.00',
      available: true,
      unlimited: false,
      observedAt: now,
    },
    creditAccess: {
      state: 'available',
      observedAt: now - USAGE_CURRENT_MS - 1,
    },
  };

  assert.equal(creditCapacity(account, now), 'unknown');
});

test('funding retained during an account read expires before its later access observation', async () => {
  const f = await controlledFixture();

  try {
    await f.session.readAccountUsage!();
    await writeFile(join(f.cwd, 'hold-account'), 'yes');
    const pending = f.session.readAccountUsage!();
    await appears(join(f.cwd, 'account-1.json'));
    const now = 2_000_000_000_000;
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);

    const rateLimits = {
      limitId: 'codex',
      credits: { hasCredits: true, unlimited: false, balance: '123.456' },
      spendControlReached: false,
      rateLimitReachedType: null,
    };

    await f.emit({
      method: 'account/rateLimits/updated',
      params: { rateLimits },
    });

    clock.mockReturnValue(now + 1000);
    await f.reply(1, { result: { rateLimits } }, 'account');
    await pending;
    const reading = f.session.usage.account!;
    assert.equal(reading.funding!.observedAt, now);
    assert.equal(reading.creditAccess!.observedAt, now + 1000);
    assert.equal(creditCapacity(reading, now + USAGE_CURRENT_MS), 'available');

    assert.equal(
      creditCapacity(reading, now + USAGE_CURRENT_MS + 1),
      'unknown',
    );
  } finally {
    vi.restoreAllMocks();
    await close(f.session, f.cwd);
  }
});

test('currency formatting preserves minor-unit precision, zero-decimal units, and unlimited caps', () => {
  for (const [amount, currency, decimalPlaces, expected] of [
    [651, 'USD', 2, 'USD 6.51'],
    [651.7, 'USD', 2, 'USD 6.517'],
    [651, 'JPY', 0, 'JPY 651'],
    [0, 'USD', 2, 'USD 0.00'],
    [1e-7, 'USD', 2, 'USD 0.000000001'],
    [651, 'KWD', 2, 'KWD 6.51'],
    [651, 'USD', null, 'USD 651 minor units'],
  ] as const) {
    assert.equal(
      fundingText({
        kind: 'extra-usage',
        enabled: true,
        used: amount,
        limit: null,
        currency,
        decimalPlaces,
        observedAt: 1,
      }),
      `extra on: ${expected} spent / unlimited cap`,
    );
  }
});

test.each([sidebarTerminal, 80])(
  'a reading between status ticks shows its current spending denial at width %i',
  async (width) => {
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    const { app, coordinator } = fake({});

    const ui = show(
      createElement(App, { coordinator: app, onExit() {} }),
      width,
      40,
    );

    try {
      await until('initial frame', () => !!ui.text());
      const observedAt = now + 1;
      clock.mockReturnValue(observedAt);

      coordinator.publish({
        accounts: {
          a: {
            limits: [],
            funding: {
              kind: 'credits',
              balance: '12',
              available: true,
              unlimited: false,
              observedAt,
            },
            creditAccess: { state: 'unavailable', observedAt },
          },
        },
      });

      await until('current spending denial', () =>
        ui.text().includes('credit spending blocked'),
      );

      assert.doesNotMatch(ui.text(), /OLD/);
    } finally {
      ui.unmount();
      clock.mockRestore();
    }
  },
);

test('credit-only stale readings retain the full amount and age at wide, narrow and short terminal sizes', async () => {
  const now = Date.now();

  const reading: AccountReading = {
    limits: [],
    funding: {
      kind: 'credits',
      balance: '42886.6046410000',
      available: true,
      unlimited: false,
      observedAt: now - 11 * 60000,
    },
    creditAccess: { state: 'available', observedAt: now - 11 * 60000 },
  };

  const { app } = fake({
    agents: [{ id: 'codex', label: 'Codex', installed: true }],
    native: {
      id: 's',
      agent: 'codex',
      model: 'gpt-6.1-sol',
      permissionMode: 'read-only',
      hasHistory: false,
    },
    accounts: { codex: reading },
  });

  for (const [width, height] of [
    [sidebarTerminal, 40],
    [80, 40],
    [sidebarTerminal, 24],
    [30, 24],
  ] as const) {
    const ui = show(
      createElement(App, { coordinator: app, onExit() {} }),
      width,
      height,
    );

    try {
      await until('complete stale credits', () => {
        const text =
          width === sidebarTerminal ? sidebarText(ui.text()) : ui.text();

        return (
          text.includes('42886.6046410000 credits') && /11M\s+OLD/.test(text)
        );
      });

      assert.equal(ui.text().split('\n').length, height);
      assert.match(ui.text(), /CTX/);
    } finally {
      ui.unmount();
    }
  }

  assert.equal(
    usageContext({ codex: reading }, [{ id: 'codex', label: 'Codex' }], now),
    'Account usage: Codex 42886.6046410000 credits, not current (11 minutes old), credit execution unknown. A reading older than 10 minutes or past its reset is not current.',
  );
});

test('the minimum terminal preserves the composer and live balance beside two accounts and a long error', async () => {
  const now = Date.now();

  const { app, coordinator, calls } = fake({
    items: [
      {
        id: 'turn/codex/live',
        kind: 'tool',
        title: 'live command',
        text: '',
        cwd: '/work',
        done: false,
      },
    ],
    error:
      'A long error which wraps onto several rows in a narrow terminal. '.repeat(
        3,
      ),
    agents: [
      { id: 'codex', label: 'Codex', installed: true },
      { id: 'claude', label: 'Claude', installed: true },
    ],
    native: {
      id: 's',
      agent: 'codex',
      model: 'gpt-6.1-sol',
      effort: 'high',
      permissionMode: 'read-only',
      hasHistory: false,
    },
    accounts: {
      codex: {
        limits: [{ window: '7D', percent: 100, observedAt: now }],
        funding: {
          kind: 'credits',
          balance: '42886.6046410000',
          available: true,
          unlimited: false,
          observedAt: now,
        },
      },
      claude: {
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
  });

  const ui = show(
    createElement(App, { coordinator: app, onExit() {} }),
    30,
    24,
  );

  try {
    await until('live balance', () =>
      ui.text().includes('42886.6046410000 credits'),
    );

    assert.equal(ui.text().split('\n').length, 24);
    assert.match(ui.text(), /Ask the agent/);
    assert.match(ui.text(), /\/delegation/);

    for (const [funding, expected] of [
      [
        { balance: '42886.6046410000', available: true, unlimited: false },
        '42886.6046410000 credits',
      ],
      [
        { balance: null, available: false, unlimited: true },
        'unlimited credits',
      ],
    ] as const) {
      coordinator.publish({
        accounts: {
          ...coordinator.snapshot.accounts,
          codex: {
            limits: [{ window: '7D', percent: 100, observedAt: now }],
            funding: { kind: 'credits', ...funding, observedAt: now },
            creditAccess: { state: 'unavailable', observedAt: now },
          },
        },
      });

      await until(
        'blocked live balance',
        () => ui.text().includes(expected) && ui.text().includes('BLOCKED'),
      );

      assert.equal(ui.text().split('\n').length, 24);
      assert.match(ui.text(), /Ask the agent/);
    }

    const draft = 'first line\nsecond line\nthird line\nfourth line';
    ui.stdin.write(`\u001b[200~${draft}\u001b[201~`);
    await until('multiline draft', () => ui.text().includes('fourth line'));

    for (const [phase, pendingCompaction] of [
      ['idle', false],
      ['running', false],
      ['running', true],
    ] as const) {
      coordinator.publish({
        phase,
        pendingCompaction,
        native: { ...coordinator.snapshot.native!, agent: 'claude' },
        accounts: {
          ...coordinator.snapshot.accounts,
          claude: {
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
      });

      await until('live raw-unit spending', () => {
        const text = ui.text();

        return (
          text.startsWith(` ${phase.toUpperCase()}`) &&
          text.includes('Pending: /compact') === pendingCompaction &&
          /extra off: USD 651 minor\s+units spent \/ USD 10000\s+minor units cap/.test(
            text,
          )
        );
      });

      assert.equal(ui.text().split('\n').length, 24);
      assert.match(ui.text(), /^\s*TOOLS[^\n]*\n[^\n]*live command/m);

      if (phase === 'running') assert.match(ui.text(), /[A-Z]+ \| \d+S/);

      assert.match(ui.text(), /^ ┃ fourth line\s+┃$/m);
      assert.match(ui.text(), /^ ┗━+┛$/m);

      if (pendingCompaction) assert.match(ui.text(), /^ Pending: \/compact$/m);
    }

    coordinator.publish({ phase: 'idle', pendingCompaction: false });
    await until('idle composer', () => ui.text().startsWith(' IDLE'));
    ui.stdin.write(ENTER);

    await until('complete draft sent', () =>
      calls.some(([method]) => method === 'send'),
    );

    assert.deepEqual(
      calls.find(([method]) => method === 'send'),
      ['send', draft, { composer: true }],
    );
  } finally {
    ui.unmount();
  }
});

test('an unlimited grant still displays a native spending denial', () => {
  const now = Date.now();

  assert.deepEqual(
    accountRows(
      {
        limits: [],
        funding: {
          kind: 'credits',
          balance: null,
          available: false,
          unlimited: true,
          observedAt: now,
        },
        creditAccess: { state: 'unavailable', observedAt: now },
      },
      now,
      false,
    ),
    ['unlimited credits', 'credit spending blocked'],
  );
});

test('a runtime refused for usage does not show its usable credits as a spending denial', () => {
  const now = Date.now();

  assert.deepEqual(
    accountRows(
      {
        limits: [],
        funding: {
          kind: 'credits',
          balance: '20.58',
          available: true,
          unlimited: false,
          observedAt: now,
        },
        creditAccess: { state: 'available', observedAt: now },
        exhausted: [{ at: now - 1000, balance: '20.58' }],
      },
      now,
      false,
    ),
    ['20.58 credits'],
  );
});

const fable = (
  utilization: number | null,
  resets = '2026-11-14T22:00:00+00:00',
) => ({
  display_name: 'Fable',
  utilization,
  resets_at: utilization === null ? null : resets,
});

const weekly = (
  utilization: number,
  scoped?: unknown,
  limits: unknown = [],
) => ({
  rate_limits_available: true,
  rate_limits: {
    seven_day: { utilization, resets_at: '2026-11-14T22:00:00+00:00' },
    limits,
    ...(scoped === undefined ? {} : { model_scoped: scoped }),
  },
});

test('an unmeasured model window requires a sample before routing to that model', ({
  onTestFinished,
}) => {
  const clock = vi
    .spyOn(Date, 'now')
    .mockReturnValue(Date.parse('2026-11-10T00:00:00Z'));

  onTestFinished(() => clock.mockRestore());
  const missing = accountReading(weekly(40, [fable(null)]), { limits: [] })!;
  assert.equal(missing.modelLimits?.[0]?.percent, null);

  assert.equal(
    headroom(limitsFor(missing, 'claude-fable-5'), 100, Date.now()),
    false,
  );

  assert.equal(
    headroom(limitsFor(missing, 'claude-sonnet-5'), 100, Date.now()),
    true,
  );

  const measured = accountReading(weekly(40, [fable(50)]), missing)!;

  assert.equal(
    headroom(limitsFor(measured, 'claude-fable-5'), 100, Date.now()),
    true,
  );
});

test('malformed Claude reset dates leave both window percentages usable', () => {
  const report = weekly(42, [fable(87, 'bad reset')]);
  report.rate_limits.seven_day.resets_at = 'bad date';
  const reading = accountReading(report, { limits: [] })!;
  assert.equal(reading.limits[0]?.percent, 42);
  assert.equal(reading.modelLimits?.[0]?.percent, 87);
  assert.equal(reading.limits[0]?.resetsAt, undefined);
  assert.equal(reading.modelLimits?.[0]?.resetsAt, undefined);
});

test('a per-model weekly window is read apart from the windows that block every model', () => {
  const now = Date.parse('2026-11-10T00:00:00Z');
  vi.spyOn(Date, 'now').mockReturnValue(now);

  try {
    const reading = accountReading(weekly(47, [fable(100)]), { limits: [] })!;
    const observedAt = now - 60_000;

    assert.deepEqual(reading.limits, [
      { window: '7D', percent: 47, resetsAt: 1794693600, observedAt },
    ]);

    assert.deepEqual(reading.modelLimits, [
      {
        window: '7D',
        model: 'Fable',
        percent: 100,
        resetsAt: 1794693600,
        observedAt,
      },
    ]);

    assert.equal(headroom(reading.limits, 100, now), true);
  } finally {
    vi.restoreAllMocks();
  }
});

test('a report that omits per-model windows keeps the earlier ones', () => {
  const now = Date.now();
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now);

  try {
    const first = accountReading(weekly(47, [fable(100)]), { limits: [] })!;
    clock.mockReturnValue(now + 1000);
    const omitted = accountReading(weekly(50), first)!;
    assert.equal(omitted.limits[0]!.percent, 50);
    assert.equal(omitted.modelLimits, first.modelLimits);
    assert.equal(omitted.modelLimitsObservedAt, now);
    const unknown = accountReading(weekly(51, [fable(null)]), omitted)!;
    assert.deepEqual(unknown.modelLimits, first.modelLimits);
    const cleared = accountReading(weekly(52, []), unknown)!;
    assert.deepEqual(cleared.modelLimits, []);
    assert.equal(cleared.modelLimitsObservedAt, now + 1000);
  } finally {
    clock.mockRestore();
  }
});

test('a report without plan limits clears the per-model windows too', () => {
  const first = accountReading(weekly(47, [fable(100)]), { limits: [] })!;

  const unavailable = accountReading(
    { rate_limits_available: false, rate_limits: null },
    first,
  )!;

  assert.deepEqual(unavailable.limits, []);
  assert.deepEqual(unavailable.modelLimits, []);
});

test('a malformed per-model row does not discard the report', () => {
  const extra = (used: number) => ({
    is_enabled: false,
    monthly_limit: 10000,
    used_credits: used,
    currency: 'USD',
    decimal_places: 2,
  });

  const report = (
    hours: number,
    week: number,
    used: number,
    scoped: unknown,
  ) => ({
    rate_limits_available: true,
    rate_limits: {
      five_hour: { utilization: hours, resets_at: null },
      seven_day: { utilization: week, resets_at: null },
      limits: [],
      model_scoped: scoped,
      extra_usage: extra(used),
    },
  });

  const first = accountReading(report(8, 47, 0, [fable(100)]), {
    limits: [],
  })!;

  const malformed = accountReading(
    report(9, 50, 651, [{ display_name: 7 }]),
    first,
  )!;

  assert.deepEqual(
    malformed.limits.map(({ window, percent }) => [window, percent]),
    [
      ['5H', 9],
      ['7D', 50],
    ],
  );

  assert.equal(
    malformed.funding?.kind === 'extra-usage' && malformed.funding.used,
    651,
  );

  assert.equal(malformed.modelLimits, first.modelLimits);
});

test('a per-model window shows as its own labelled row', () => {
  const now = Date.now();

  const account: AccountReading = {
    limits: [{ window: '7D', percent: 47, observedAt: now }],
    modelLimits: [
      {
        window: '7D',
        model: 'Fable',
        percent: 100,
        resetsAt: now / 1000 + 2 * 86_400 + 3 * 3600 + 1800,
        observedAt: now,
      },
    ],
  };

  assert.deepEqual(
    accountRows(account, now, true).map(stripVTControlCharacters),
    ['7D 47%', '7D FABLE 100% 2d3h'],
  );

  assert.deepEqual(
    accountRows(account, now, false).map(stripVTControlCharacters),
    ['7D 47%', '7D FABLE 100%'],
  );
});

test('an unsent continuation preserves the original turn and images', async () => {
  const { coordinator, claude, codex, store } = await exhaustion();
  const connect = codex.connect.bind(codex);
  let original: ConversationRecord['lastTurn'];

  vi.spyOn(codex, 'connect').mockImplementationOnce(async (options) => {
    const native = await connect(options);

    native.send = async (_, opts) => {
      original = (await store.records()).records[0]!.lastTurn;

      options.onEvent({
        type: 'usage',
        usage: {
          account: {
            limits: [],
            ordinaryUsage: { allowed: false, observedAt: Date.now() },
          },
        },
      });

      assert.equal(opts?.canDispatch?.(), false);

      return { status: 'interrupted', text: '', inputUnsent: true };
    };

    return native;
  });

  try {
    const image = join(await scratch('continuation-image-'), 'image.png');
    await writeFile(image, png(2, 2));
    claude.exhaust = () => true;
    await coordinator.send('Inspect ' + coordinator.paste(image, ''));
    assert.equal(original?.images?.length, 1);
    assert.deepEqual((await store.records()).records[0]!.lastTurn, original);
  } finally {
    await coordinator.close();
  }
});
