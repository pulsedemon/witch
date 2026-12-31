import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { test } from 'vitest';
import { parseCommand } from '../../src/cli/cli-control.js';
import { reviewArgs } from '../fixtures/plan-review-args.js';

const preset = () => reviewArgs('claude', 'claude-response');

test('local plan reviews take the three review inputs and reject any effort', () => {
  const binding = [
    '--control-dir',
    'control',
    '--control-conversation',
    'parent',
    '--control-activation',
    randomUUID(),
  ];

  const model = 'qwen/qwen4-35b-a3b';
  const args = reviewArgs('local', model);

  const parse = (argv: string[]) =>
    parseCommand([...binding, ...argv]).familiar;

  assert.deepEqual(parse(args)?.args, ['--model', model]);

  for (const value of ['high', '']) {
    assert.throws(
      () => parse([...args, '--review-effort=' + value]),
      /local.*omit --review-effort/i,
    );
  }

  for (const flag of ['--review-plan', '--review-brief', '--review-model']) {
    const partial = [...args];
    partial.splice(partial.indexOf(flag), 2);

    assert.throws(
      () => parse(partial),
      /Local plan review needs --review-plan, --review-brief and --review-model\./,
    );
  }

  assert.throws(
    () => parse([...args, '--', '--model', model]),
    /supplies its own native arguments/,
  );

  for (const runtime of ['claude', 'codex', 'opencode'] as const) {
    assert.throws(
      () => parse(reviewArgs(runtime, model).slice(0, -2)),
      /needs .*--review-effort/,
    );
  }
});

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

test('plan review findings require an earlier draft and both paths reach the preset', () => {
  const args = [
    '--control-dir',
    'control',
    '--control-conversation',
    'parent',
    '--control-activation',
    randomUUID(),
    ...preset(),
    '--review-findings',
    'staged/blockers.json',
  ];

  assert.throws(
    () => parseCommand(args),
    /--review-findings requires --review-previous/,
  );

  assert.partialDeepStrictEqual(
    parseCommand([...args, '--review-previous', 'staged/earlier.md']).familiar
      ?.review,
    {
      previous: resolve('staged/earlier.md'),
      findings: resolve('staged/blockers.json'),
    },
  );
});
