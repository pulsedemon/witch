import assert from 'node:assert/strict';
import { test, vi } from 'vitest';
import { accountReading } from '../../../src/agents/claude/usage.js';
import type { AccountReading } from '../../../src/agents/types.js';
import { mergeShared } from '../../../src/core/runtime/shared-usage.js';
import { headroom, limitsFor } from '../../../src/core/runtime/usage.js';
import { accountRows } from '../../../src/ui/status/status-rows.js';
import { now, window } from '../../fixtures/account-usage.js';

test('a recovered Claude report restores quota and preserves sparse weekly model windows', ({
  onTestFinished,
}) => {
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
  onTestFinished(() => clock.mockRestore());

  const clear = accountReading(
    { rate_limits_available: false, rate_limits: null },
    { limits: [] },
  )!;

  // a report can be a minute old, so one read sooner after the clear stays cleared
  clock.mockReturnValue(now + 60_050);
  const meter = (utilization: number) => ({ utilization, resets_at: null });

  const report = (fields: object) => ({
    rate_limits_available: true,
    rate_limits: { limits: [], ...fields },
  });

  const restored = accountReading(
    report({
      seven_day: meter(35),
      seven_day_sonnet: meter(100),
      seven_day_opus: meter(22),
      model_scoped: [{ ...meter(100), display_name: 'Sonnet' }],
    }),
    clear,
  )!;

  const reading = mergeShared(clear, restored);

  assert.deepEqual(
    reading.limits.map(({ percent, observedAt }) => [percent, observedAt]),
    [[35, now + 50]],
  );

  assert.deepEqual(
    reading.modelLimits?.map(({ model, percent }) => [model, percent]),
    [
      ['Sonnet', 100],
      ['Opus', 22],
    ],
  );

  assert.equal(
    headroom(limitsFor(restored, 'claude-sonnet-5'), 100, Date.now()),
    false,
  );

  clock.mockReturnValue(now + 60_100);

  const sparse = accountReading(
    report({ seven_day_opus: meter(41), model_scoped: [] }),
    restored,
  )!;

  assert.equal(
    sparse.modelLimits?.find((row) => row.model === 'Sonnet'),
    restored.modelLimits?.[0],
  );

  assert.equal(
    sparse.modelLimits?.find((row) => row.model === 'Opus')?.percent,
    41,
  );
});

test('the account rows show current included permission with or without a meter', () => {
  for (const reset of [false, true]) {
    const account: AccountReading = {
      limits: [],
      ordinaryUsage: { allowed: true, observedAt: now },
    };

    assert.deepEqual(accountRows(account, now, reset), [
      'included usage allowed',
    ]);

    const full = {
      limits: [window('7D', 100)],
      ordinaryUsage: { allowed: false, observedAt: now },
    };

    assert.ok(accountRows(full, now, reset).includes('included usage denied'));
    assert.deepEqual(accountRows(account, now - 1, reset), ['?']);
  }
});
