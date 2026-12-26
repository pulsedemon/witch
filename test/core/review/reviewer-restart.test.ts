import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'vitest';
import { Reviewers } from '../../../src/core/review/reviewers.js';
import { reapRestartChildren } from '../../../src/restart-children.js';
import { scratch } from '../../fixtures/scratch.js';
import { shellGate } from '../../fixtures/shell-gate.js';

test('restart waits for a live review wrapper to exit', async (t) => {
  const cwd = await scratch('witch-reviewer-restart-');
  const gate = await shellGate(cwd);
  const stop = new AbortController();
  t.onTestFinished(gate.close);

  const review = new Reviewers(() => {}, gate.onSpawn).run({
    cwd,
    reviewers: [
      {
        name: 'r',
        command: 'read -r answer < go',
        reportFile: join(cwd, 'report'),
      },
    ],
    signal: stop.signal,
  });

  try {
    await assert.rejects(reapRestartChildren(1), /review wrapper/);
    gate.release();
    await reapRestartChildren();
    assert.equal((await review)[0]?.code, 0);
  } finally {
    stop.abort();
    await review.catch(() => {});
  }
});
