import assert from 'node:assert/strict';
import { test } from 'vitest';
import { interrupts } from '../../../src/core/runtime/choice-record.js';
import { Refusal } from '../../../src/errors.js';

test('a wake that loses its eligibility waits again while the operation runs', async () => {
  const eligible = [false, false, true];
  let waits = 0;

  const active = await interrupts(
    () => eligible.shift()!,
    async () => (waits++, true),
    () => true,
  );

  assert.equal(active, true);
  assert.equal(waits, 2);
});

test('a choice released after the operation ends switches idle', async () => {
  let waits = 0;

  const active = await interrupts(
    () => false,
    async () => (waits++, true),
    () => false,
  );

  assert.equal(active, false);
  assert.equal(waits, 1);
});

test('a canceled wait refuses the choice', async () => {
  await assert.rejects(
    interrupts(
      undefined,
      async () => false,
      () => true,
    ),
    (error) =>
      error instanceof Refusal && error.message === 'Model change canceled',
  );
});
