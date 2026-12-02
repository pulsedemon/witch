import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'vitest';
import { dispatchControl } from '../../../src/core/coordination/control-dispatch.js';
import type { DispatchHost } from '../../../src/core/coordination/control-dispatch.js';
import { NotHandled } from '../../../src/persistence/control.js';
import type { ControlRequest } from '../../../src/persistence/control.js';
import { DeadlineExpired } from '../../../src/persistence/coordination.js';

const expired = {
  admit() {
    throw new DeadlineExpired();
  },
} as unknown as DispatchHost;

const request = (version: 1 | 2): ControlRequest => ({
  version,
  id: randomUUID(),
  conversation: 'conversation',
  activation: randomUUID(),
  deadline: Date.now() - 1,
  action: { kind: 'peers' },
});

test('a version 2 request whose first admission finds its deadline passed was not handled', async () => {
  await assert.rejects(dispatchControl(expired, request(2), false), NotHandled);
});

test('a version 1 request whose first admission finds its deadline passed stays an expiry', async () => {
  await assert.rejects(
    dispatchControl(expired, request(1), false),
    DeadlineExpired,
  );
});
