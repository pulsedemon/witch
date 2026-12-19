import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'vitest';
import type { FamiliarOutcome } from '../../../src/agents/familiar-report.js';
import type { AgentSession } from '../../../src/agents/types.js';
import type { Activation } from '../../../src/core/coordination/activation.js';
import { dispatchFamiliar } from '../../../src/core/coordination/familiar-dispatch.js';
import type { ControlRequest } from '../../../src/persistence/control.js';

const registration = (): ControlRequest => ({
  version: 1,
  id: randomUUID(),
  conversation: 'conversation',
  activation: randomUUID(),
  deadline: Date.now() + 30_000,
  action: {
    kind: 'familiar-register',
    run: randomUUID(),
    name: 'reviewer',
    runtime: 'claude',
  },
});

const activation = { conversation: { cwd: '/work' } } as unknown as Activation;
const registered: FamiliarOutcome = { kind: 'familiar-registered' };

test("a registration names the dispatching Witch's pid, for a native session's familiar and an owned reviewer", async () => {
  const native = await dispatchFamiliar(
    registration(),
    'conversation',
    undefined,
    () => activation,
    () =>
      ({
        familiar: { report: async () => registered },
      }) as unknown as AgentSession,
    '/scratch',
  );

  const owned = await dispatchFamiliar(
    registration(),
    'conversation',
    { report: () => registered, update: () => undefined },
    () => activation,
    () => undefined,
    '/scratch',
  );

  assert.deepEqual(native, { kind: 'familiar-registered', host: process.pid });
  assert.deepEqual(owned, { kind: 'familiar-registered', host: process.pid });
});
