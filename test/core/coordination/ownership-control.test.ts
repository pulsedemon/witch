import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { test, vi } from 'vitest';
import { parseCommand, writeControl } from '../../../src/cli/cli-control.js';
import type { ReadOwnership } from '../../../src/core/coordination/github-ownership.js';
import { callControl, NotHandled } from '../../../src/persistence/control.js';
import { DeadlineExpired } from '../../../src/persistence/coordination.js';
import { orderedCleanup } from '../../fixtures/cleanup.js';
import {
  signalControlWrites,
  unitCoordinationFixture,
} from '../../fixtures/coordination.js';
import { within } from '../../fixtures/within.js';

const prefix = [
  '--control-dir',
  '/task/control',
  '--control-conversation',
  'conversation',
  '--control-activation',
  '11111111-1111-4111-8111-111111111111',
];

test('--ownership takes an owner and repository', () => {
  assert.deepEqual(
    parseCommand([...prefix, '--ownership', 'acme/widget', '--json']).control
      ?.action,
    { kind: 'ownership', repository: 'acme/widget' },
  );

  for (const repository of [
    'widget',
    'acme/widget/extra',
    'acme/',
    '',
    '../widget',
    'acme/..',
    'acme/.',
  ])
    assert.throws(
      () => parseCommand([...prefix, '--ownership', repository]),
      /Use --ownership <owner>\/<repo>\./,
      repository,
    );
});

test("the host reads the repository in the session's checkout before the request expires and replies with the standing and its reason", async (t) => {
  const reads: Parameters<ReadOwnership>[] = [];

  const read: ReadOwnership = async (...args) => {
    reads.push(args);

    if (args[0] === 'acme/widget') return { standing: 'member', private: true };

    if (args[0] === 'acme/fork') return { standing: 'outside' };

    return { standing: 'unconfirmed', reason: 'gh is unavailable' };
  };

  const { start, root } = await unitCoordinationFixture(
    orderedCleanup(t.onTestFinished),
    undefined,
    { ownership: read },
  );

  const f = await start('A');
  signalControlWrites(f.coordination);
  const now = Date.now();
  // distinct deadlines show each lookup gets its own request's deadline
  const deadlines = [now + 10_000, now + 11_000, now + 12_000];

  const member = await callControl(
    await f.binding(),
    { kind: 'ownership', repository: 'acme/widget' },
    deadlines[0],
  );

  const unconfirmed = await callControl(
    await f.binding(),
    { kind: 'ownership', repository: 'acme/other' },
    deadlines[1],
  );

  const outside = await callControl(
    await f.binding(),
    { kind: 'ownership', repository: 'acme/fork' },
    deadlines[2],
  );

  assert.deepEqual(
    { ...member, id: undefined },
    {
      kind: 'ownership',
      repository: 'acme/widget',
      standing: 'member',
      private: true,
      id: undefined,
    },
  );

  assert.deepEqual(
    { ...unconfirmed, id: undefined },
    {
      kind: 'ownership',
      repository: 'acme/other',
      standing: 'unconfirmed',
      reason: 'gh is unavailable',
      id: undefined,
    },
  );

  assert.deepEqual(
    { ...outside, id: undefined },
    {
      kind: 'ownership',
      repository: 'acme/fork',
      standing: 'outside',
      id: undefined,
    },
  );

  assert.deepEqual(reads, [
    ['acme/widget', join(root, 'A'), deadlines[0]! - 2000],
    ['acme/other', join(root, 'A'), deadlines[1]! - 2000],
    ['acme/fork', join(root, 'A'), deadlines[2]! - 2000],
  ]);
});

test('a version 2 --ownership is answered while a claim holds the task mailbox', async (t) => {
  const cleanup = orderedCleanup(t.onTestFinished);
  const gate = Promise.withResolvers<void>();
  const assigning = Promise.withResolvers<void>();
  cleanup(() => gate.resolve());

  const f = await unitCoordinationFixture(
    cleanup,
    async () => {
      assigning.resolve();
      await gate.promise;

      return { assigned: [] };
    },
    { ownership: async () => ({ standing: 'owned', private: false }) },
  );

  const a = await f.start();
  const claim = a.claim('task:held');
  await within(assigning.promise, 10_000, 'the claim reaching assignment');
  const deadline = Date.now() + 5000;

  const result = await callControl(
    await a.binding(),
    { kind: 'ownership', repository: 'acme/widget' },
    deadline,
    undefined,
    true,
  );

  assert.ok(Date.now() < deadline);
  assert.equal(result.kind === 'ownership' && result.standing, 'owned');
  gate.resolve();
  assert.equal((await claim).kind, 'claimed');
});

test('a version 2 --ownership admitted after its deadline is not handled', async (t) => {
  const f = await unitCoordinationFixture(orderedCleanup(t.onTestFinished));
  const a = await f.start();
  const bound = await a.binding();

  await assert.rejects(
    a.coordination['handle']({
      version: 2,
      id: randomUUID(),
      conversation: bound.conversation,
      activation: bound.activation,
      deadline: Date.now() - 1,
      action: { kind: 'ownership', repository: 'acme/widget' },
    }),
    NotHandled,
  );
});

test('a version 1 --ownership admitted after its deadline fails rather than reporting not handled', async (t) => {
  const f = await unitCoordinationFixture(orderedCleanup(t.onTestFinished));
  const a = await f.start();
  const bound = await a.binding();

  await assert.rejects(
    a.coordination['handle']({
      version: 1,
      id: randomUUID(),
      conversation: bound.conversation,
      activation: bound.activation,
      deadline: Date.now() - 1,
      action: { kind: 'ownership', repository: 'acme/widget' },
    }),
    DeadlineExpired,
  );
});

test('the text output is the standing line, then the visibility or the reason when there is one', () => {
  const write = vi
    .spyOn(process.stdout, 'write')
    .mockImplementation(() => true);

  assert.equal(
    writeControl(
      {
        kind: 'ownership',
        repository: 'acme/widget',
        standing: 'member',
        private: true,
      },
      false,
    ),
    0,
  );

  assert.equal(
    writeControl(
      {
        kind: 'ownership',
        repository: 'acme/widget',
        standing: 'unconfirmed',
        reason: 'gh is unavailable',
      },
      false,
    ),
    0,
  );

  assert.deepEqual(
    write.mock.calls.map(([text]) => text),
    [
      'Ownership: acme/widget member\nVisibility: private\n',
      'Ownership: acme/widget unconfirmed\nReason: gh is unavailable\n',
    ],
  );
});
