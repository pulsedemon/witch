import assert from 'node:assert/strict';
import { test } from 'vitest';
import { compactionThreshold } from '../../src/core/compaction-policy.js';

test('automatic compaction retains smaller windows and caps larger ones at 400k tokens', () => {
  for (const [window, tokens, percent] of [
    [200_000, 160_000, 80],
    [400_000, 320_000, 80],
    [500_000, 400_000, 80],
    [1_000_000, 400_000, 40],
  ] as const)
    assert.deepEqual(compactionThreshold(window), { tokens, percent });

  const effectiveCodex = compactionThreshold(828_400);
  assert.equal(effectiveCodex.tokens, 400_000);
  assert.ok(Math.abs(effectiveCodex.percent - 48.285852245292126) < 0.000001);
});

test('the token limit remains continuous at the cap and rounds down fractional tokens', () => {
  assert.equal(compactionThreshold(499_999).tokens, 399_999);
  assert.equal(compactionThreshold(500_001).tokens, 400_000);
  assert.equal(compactionThreshold(200_001).tokens, 160_000);
});
