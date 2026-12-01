import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'vitest';
import { parseCommand } from '../../src/cli/cli-control.js';
import { reviewArgs } from '../fixtures/plan-review-args.js';

const preset = () => reviewArgs('claude', 'claude-response');

test('the review preset rejects native argument overrides before launch', () => {
  assert.throws(
    () => parseCommand([...preset(), '--', '--dangerously-skip-permissions']),
    /Plan review supplies its own native arguments/,
  );
});

test('the review preset requires all four values and rejects a flag as a model ID or effort', () => {
  const binding = [
    '--control-dir',
    'control',
    '--control-conversation',
    'parent',
    '--control-activation',
    randomUUID(),
  ];

  for (const option of [
    '--review-plan',
    '--review-brief',
    '--review-model',
    '--review-effort',
  ]) {
    const args = preset();
    args.splice(args.indexOf(option), 2);

    assert.throws(
      () => parseCommand([...binding, ...args]),
      /Plan review needs --review-plan/,
    );
  }

  assert.throws(
    () =>
      parseCommand([
        ...binding,
        ...preset().slice(0, -4),
        '--review-model=--help',
        '--review-effort=high',
      ]),
    /Plan review needs a routed model ID/,
  );

  assert.throws(
    () =>
      parseCommand([
        ...binding,
        ...preset().slice(0, -2),
        '--review-effort=--help',
      ]),
    /Plan review needs a routed effort/,
  );
});
