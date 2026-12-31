import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'vitest';
import { launchCodexFamiliar } from '../fixtures/codex-familiar-launch.js';
import { exists } from '../fixtures/within.js';

test('a Codex familiar offered a process report, as a detached run is, names its native child before it sends the prompt', async () => {
  const reported: { wrapper: number; child: number; beforePrompt: boolean }[] =
    [];

  const f = await launchCodexFamiliar('success', async ({ action }, root) => {
    if (action.kind === 'familiar-register')
      return { kind: 'familiar-registered', processReport: true };

    if (action.kind === 'familiar-process')
      reported.push({
        wrapper: action.wrapper,
        child: action.child,
        beforePrompt: !(await exists(join(root, 'prompts.jsonl'))),
      });

    if (action.kind === 'familiar-request')
      return { kind: 'familiar-request-pending' };

    if (action.kind === 'familiar-request-poll')
      return { kind: 'familiar-response', response: { decision: 'accept' } };

    return { kind: 'familiar-updated' };
  });

  assert.equal(await f.closed, 0, f.output());

  const { pid } = JSON.parse(
    await readFile(join(f.root, 'launched.json'), 'utf8'),
  ) as { pid: number };

  assert.deepEqual(reported, [
    { wrapper: f.child.pid, child: pid, beforePrompt: true },
  ]);
});
