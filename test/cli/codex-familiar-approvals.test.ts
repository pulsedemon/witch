import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'vitest';
import type { UserRequest, UserResponse } from '../../src/agents/types.js';
import { launchCodexFamiliar } from '../fixtures/codex-familiar-launch.js';

const capability = async (root: string) =>
  (
    JSON.parse(await readFile(join(root, 'initialize.json'), 'utf8')) as {
      capabilities: { requiredHumanApproval?: boolean };
    }
  ).capabilities.requiredHumanApproval;

/** runs `prompt`'s managed approval scenario, answering with `decision` once the host holds the replayed copy. */
async function managed(prompt: string, decision: UserResponse['decision']) {
  const approvals: UserRequest[] = [];
  const resolved: string[] = [];

  const f = await launchCodexFamiliar(
    'success',
    async ({ action }) => {
      if (action.kind === 'familiar-register')
        return { kind: 'familiar-registered', managedApprovals: true };

      if (action.kind === 'familiar-request') {
        approvals.push(action.request);

        return { kind: 'familiar-request-pending' };
      }

      if (action.kind === 'familiar-request-resolved') resolved.push(action.id);

      if (action.kind === 'familiar-request-poll')
        return approvals.at(-1)?.replayed
          ? { kind: 'familiar-response', response: { decision } }
          : { kind: 'familiar-request-pending' };

      return { kind: 'familiar-updated' };
    },
    prompt,
  );

  const code = await f.closed;

  const answer = async () =>
    JSON.parse(
      await readFile(join(f.root, 'response-78.json'), 'utf8'),
    ) as UserResponse;

  return { ...f, code, approvals, resolved, answer };
}

test('a managed approval asked under a reused RPC id outlives its native turn, holds the familiar open, reaches the host again as replayed, and its answer resumes that turn', async () => {
  const f = await managed('managed approval', 'accept');
  assert.equal(f.code, 0, f.output());
  assert.equal(await capability(f.root), true);

  // the withdrawn request's mailbox call can land after the next one's
  const [withdrawn, ...others] = f.approvals.filter(
    ({ title }) => title === 'withdrawn command',
  );

  assert.deepEqual(others, []);
  const [asked, replayed, ...rest] = f.approvals.filter((r) => r !== withdrawn);
  assert.deepEqual(rest, []);
  assert.notEqual(asked!.id, withdrawn!.id);
  assert.deepEqual(f.resolved.sort(), [asked!.id, withdrawn!.id].sort());

  for (const request of [asked!, replayed!]) {
    assert.equal(request.title, 'deploy production');
    assert.equal(request.commandTitle, true);
    assert.deepEqual(request.decisions, ['accept', 'decline']);
  }

  assert.equal(replayed!.id, asked!.id);
  assert.equal(asked!.replayed, undefined);
  assert.equal(replayed!.replayed, true);
  assert.deepEqual(await f.answer(), { decision: 'accept' });
});

test('a turn resumed by an approval that ends unfinished fails the familiar', async () => {
  const f = await managed('managed approval', 'decline');
  assert.notEqual(f.code, 0);
  assert.deepEqual(await f.answer(), { decision: 'decline' });
  assert.match(f.output(), /approval resumed did not finish/);
});

test('a surviving managed approval holds the familiar open after its dispatched turn fails, and reaches Codex', async () => {
  const f = await managed('managed approval after failure', 'accept');
  assert.notEqual(f.code, 0);
  assert.deepEqual(await f.answer(), { decision: 'accept' });
});

test('a Codex familiar asks for no managed approvals under a host that would ignore their ownership updates', async () => {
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
