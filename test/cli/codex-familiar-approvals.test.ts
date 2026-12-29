import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'vitest';
import type { UserRequest } from '../../src/agents/types.js';
import { launchCodexFamiliar } from '../fixtures/codex-familiar-launch.js';

const capability = async (root: string) =>
  (
    JSON.parse(await readFile(join(root, 'initialize.json'), 'utf8')) as {
      capabilities: { requiredHumanApproval?: boolean };
    }
  ).capabilities.requiredHumanApproval;

test('a managed approval that outlives its native turn reaches the host again as replayed, keeping its decisions and command', async () => {
  const approvals: UserRequest[] = [];
  const resent = Promise.withResolvers<void>();

  const f = await launchCodexFamiliar(
    'question-managed',
    async ({ action }) => {
      if (action.kind === 'familiar-register')
        return { kind: 'familiar-registered', managedApprovals: true };

      if (action.kind === 'familiar-request') {
        if (action.request.kind === 'approval') approvals.push(action.request);

        if (approvals.length === 2) resent.resolve();

        return { kind: 'familiar-request-pending' };
      }

      if (action.kind === 'familiar-request-poll')
        return { kind: 'familiar-request-pending' };

      return { kind: 'familiar-updated' };
    },
  );

  await resent.promise;
  assert.equal(await capability(f.root), true);
  const [asked, replayed] = approvals;

  for (const request of [asked!, replayed!]) {
    assert.equal(request.title, 'deploy production');
    assert.equal(request.commandTitle, true);
    assert.deepEqual(request.decisions, ['accept', 'decline']);
  }

  assert.equal(replayed!.id, asked!.id);
  assert.equal(asked!.replayed, undefined);
  assert.equal(replayed!.replayed, true);
});

test('a Codex familiar asks for no managed approvals under a host that would drop their fields', async () => {
  const f = await launchCodexFamiliar('success', async ({ action }) =>
    action.kind === 'familiar-register'
      ? { kind: 'familiar-registered' }
      : action.kind === 'familiar-request-poll'
        ? { kind: 'familiar-response', response: { decision: 'accept' } }
        : action.kind === 'familiar-request'
          ? { kind: 'familiar-request-pending' }
          : { kind: 'familiar-updated' },
  );

  assert.equal(await f.closed, 0, f.output());
  assert.equal(await capability(f.root), undefined);
});
