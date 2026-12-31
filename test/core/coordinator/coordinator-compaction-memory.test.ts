import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'vitest';
import { main } from '../../../src/memory/names.js';
import { fixture } from '../../fixtures/coordinator.js';
import { onlyMemoryArchive } from '../../fixtures/coordinator-memory.js';
import { TurnGate } from '../../fixtures/agent.js';
import { within } from '../../fixtures/within.js';

for (const outcome of ['cancelled', 'failed'] as const) {
  test(`a ${outcome} compaction archives hook edits`, async () => {
    const f = await fixture();
    const gate = new TurnGate();

    try {
      await f.coordinator.send('seed');
      const native = f.a.sessions.at(-1)!.session;
      const compact = native.compact.bind(native);

      native.compact = async () => {
        await writeFile(
          join(f.workspace().root, await f.note()),
          'Pending hook memory.',
        );

        return compact();
      };

      f.a.gate = gate;
      const compacting = f.coordinator.compact();
      await within(gate.entered, 3000, 'hook write');

      if (outcome === 'cancelled') await f.coordinator.interrupt();
      else {
        f.a.failNext = true;
        gate.open();
      }

      await compacting;
      const archive = await onlyMemoryArchive(f.workspace());

      assert.equal(
        await readFile(join(archive, await f.note()), 'utf8'),
        'Pending hook memory.',
      );

      gate.open();
      await f.coordinator.send('Next');

      assert.deepEqual(
        f.a.inputs.map(({ prompt }) => prompt),
        ['seed', 'Next'],
      );
    } finally {
      gate.open();
      await f.coordinator.close();
    }
  });
}

test('a successful compaction archives its conflicting hook edit', async () => {
  const f = await fixture();

  try {
    await f.coordinator.send('remember:initial');
    const other = await f.outsider();
    const native = f.a.sessions.at(-1)!.session;
    const compact = native.compact.bind(native);

    native.compact = async () => {
      await writeFile(join(f.workspace().root, await f.notes()), 'hook edit');
      await writeFile(join(other.root, await f.notes()), 'accepted outside');
      await other.commit('outside edit');
      await other.publish();

      return compact();
    };

    assert.equal(await f.coordinator.compact(), true);
    const archive = await onlyMemoryArchive(f.workspace());

    assert.equal(
      await readFile(join(archive, await f.notes()), 'utf8'),
      'hook edit',
    );

    assert.equal(
      await f.memory.read(main, await f.notes()),
      'accepted outside',
    );

    await f.coordinator.send('Continue');

    assert.deepEqual(
      f.a.inputs.map(({ prompt }) => prompt),
      ['remember:initial', 'Continue'],
    );
  } finally {
    await f.coordinator.close();
  }
});

test('automatic compaction delivers its batch after archiving a memory conflict', async () => {
  const f = await fixture();

  try {
    await f.coordinator.send('remember:initial');

    const other = await f.outsider(),
      native = f.a.sessions[0]!.session;

    native.contextUsage = async () => 80;
    const compact = native.compact.bind(native);

    native.compact = async () => {
      await writeFile(join(f.workspace().root, await f.notes()), 'hook edit');
      await writeFile(join(other.root, await f.notes()), 'accepted outside');
      await other.commit('outside edit');
      await other.publish();

      return compact();
    };

    await f.coordinator.send('blocked batch');
    const archive = await onlyMemoryArchive(f.workspace());

    assert.equal(
      await readFile(join(archive, await f.notes()), 'utf8'),
      'hook edit',
    );

    assert.equal(
      await f.memory.read(main, await f.notes()),
      'accepted outside',
    );

    assert.deepEqual(
      f.a.inputs.map(({ prompt }) => prompt),
      ['remember:initial', 'blocked batch'],
    );
  } finally {
    await f.coordinator.close();
  }
});
