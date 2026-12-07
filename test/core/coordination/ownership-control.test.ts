import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test, vi } from 'vitest';
import { parseCommand, writeControl } from '../../../src/cli/cli-control.js';
import type { ReadOwnership } from '../../../src/core/coordination/github-ownership.js';
import { callControl } from '../../../src/persistence/control.js';
import { orderedCleanup } from '../../fixtures/cleanup.js';
import { unitCoordinationFixture } from '../../fixtures/coordination.js';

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

  for (const repository of ['widget', 'acme/widget/extra', 'acme/', ''])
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

    return args[0] === 'acme/widget'
      ? { standing: 'member' }
      : { standing: 'unconfirmed', reason: 'gh is unavailable' };
  };

  const { start, root } = await unitCoordinationFixture(
    orderedCleanup(t.onTestFinished),
    undefined,
    { ownership: read },
  );

  const f = await start('A');
  const deadline = Date.now() + 10_000;

  const member = await callControl(
    await f.binding(),
    { kind: 'ownership', repository: 'acme/widget' },
    deadline,
  );

  const unconfirmed = await callControl(
    await f.binding(),
    { kind: 'ownership', repository: 'acme/other' },
    deadline,
  );

  assert.deepEqual(
    { ...member, id: undefined },
    {
      kind: 'ownership',
      repository: 'acme/widget',
      standing: 'member',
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

  assert.deepEqual(reads, [
    ['acme/widget', join(root, 'A'), deadline - 2000],
    ['acme/other', join(root, 'A'), deadline - 2000],
  ]);
});

test('the text output is the standing line, then the reason when there is one', () => {
  const write = vi
    .spyOn(process.stdout, 'write')
    .mockImplementation(() => true);

  assert.equal(
    writeControl(
      { kind: 'ownership', repository: 'acme/widget', standing: 'owned' },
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
      'Ownership: acme/widget owned\n',
      'Ownership: acme/widget unconfirmed\nReason: gh is unavailable\n',
    ],
  );
});
