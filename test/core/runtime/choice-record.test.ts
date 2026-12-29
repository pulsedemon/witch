import assert from 'node:assert/strict';
import { test } from 'vitest';
import { routeChoice } from '../../../src/core/runtime/choice-record.js';
import { Refusal } from '../../../src/errors.js';

test('a wake that loses its eligibility waits again while the operation runs', async () => {
  const eligible = [false, false, true];
  let waits = 0;

  const active = await routeChoice(
    () => eligible.shift()!,
    async () => (waits++, true),
    () => true,
    (active) => active,
  );

  assert.equal(active, true);
  assert.equal(waits, 2);
});

test('a choice released after the operation ends switches idle', async () => {
  let waits = 0;

  const active = await routeChoice(
    () => false,
    async () => (waits++, true),
    () => false,
    (active) => active,
  );

  assert.equal(active, false);
  assert.equal(waits, 1);
});

test('a canceled wait refuses the choice', async () => {
  await assert.rejects(
    routeChoice(
      undefined,
      async () => false,
      () => true,
      () => assert.fail('canceled choice started'),
    ),
    (error) =>
      error instanceof Refusal && error.message === 'Model change canceled',
  );
});
