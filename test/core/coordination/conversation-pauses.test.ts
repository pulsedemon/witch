import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setImmediate } from 'node:timers/promises';
import { test } from 'vitest';
import type { SessionCoordination } from '../../../src/core/coordination/coordination.js';
import { ConversationPauses } from '../../../src/core/coordination/conversation-pauses.js';
import { pauseSchema } from '../../../src/core/coordination/pauses.js';

for (const closes of [false, true])
  test(`a pause whose stopped work settles ${closes ? 'after the session closes stays unconfirmed' : 'is confirmed'}`, async () => {
    const settle = Promise.withResolvers<void>();
    const confirmed: string[] = [];
    let closed = false;

    const pause = pauseSchema.parse({
      id: randomUUID(),
      from: 'issuer',
      project: 'project',
      issuedAt: new Date().toISOString(),
      recipients: [{ conversation: 'recipient', project: 'project' }],
    });

    const coordination = {
      events: { pauses: () => [pause] },
      confirmPause: (_: string, id: string) => confirmed.push(id),
    } as unknown as SessionCoordination;

    const pauses = new ConversationPauses({
      conversation: () => 'recipient',
      coordination: () => coordination,
      closed: () => closed,
      sourceBusy: () => false,
      task: () => settle.promise,
      draining: () => undefined,
      holdDelivery: () => () => {},
      stop: async () => {},
      changed: () => {},
      notice: () => {},
    });

    pauses.apply();
    closed = closes;
    settle.resolve();
    // the stop and the task's settlement are awaited in microtasks, which all run before the next immediate
    await setImmediate();
    // disconnecting publishes the end of the native run, which confirms again
    pauses.confirm();
    assert.deepEqual(confirmed, closes ? [] : [pause.id]);
  });
