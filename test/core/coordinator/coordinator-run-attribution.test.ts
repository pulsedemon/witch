import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { test, vi } from 'vitest';
import { result, state } from '../../fixtures/claude-background.js';
import { onlyMemoryArchive } from '../../fixtures/coordinator-memory.js';
import { failed, idleClaude } from '../../fixtures/idle-claude.js';

for (const ending of ['failure', 'unreported exit'] as const) {
  test(`notes from a run ending in ${ending} survive reopen without a save commit`, async (context) => {
    const f = await idleClaude(context);
    const before = await f.published();
    const base = await f.workspace.revision();
    const note = join(f.notes, 'brew.md');
    await f.run();
    await writeFile(note, 'written by the run\n');

    if (ending === 'failure') {
      await f.emit(failed, state('idle'));
    } else {
      f.child.kill();

      await f.eventually(
        'run ended',
        () => !f.coordinator.snapshot.nativeRunning,
      );
    }

    const reopened = await f.reopen();
    const archive = await onlyMemoryArchive(f.workspace);

    assert.equal(
      await readFile(join(archive, relative(f.workspace.root, note)), 'utf8'),
      'written by the run\n',
    );

    assert.equal(await f.published(), before);

    assert.equal(
      (await f.memory.git(archive, ['rev-parse', 'HEAD'])).trim(),
      base,
    );

    assert.equal(reopened.snapshot.error, undefined);
    assert.equal((await f.workspace.status()).dirty, false);
  });
}

for (const veto of ['stop', 'new writer'] as const) {
  test(`a ${veto} during a captured save leaves no attributed commit`, async (context) => {
    const f = await idleClaude(context);
    const commit = f.workspace.commitCaptured.bind(f.workspace);
    const committing = Promise.withResolvers<void>();
    const released = Promise.withResolvers<void>();
    context.onTestFinished(() => released.resolve());
    const before = await f.published();
    const base = await f.workspace.revision();
    const first = join(f.notes, 'first.md');
    const second = join(f.notes, 'second.md');

    vi.spyOn(f.workspace, 'commitCaptured').mockImplementationOnce(
      async (...args) => {
        committing.resolve();
        await released.promise;

        return commit(...args);
      },
    );

    await f.run();
    await writeFile(first, 'written by the first run\n');
    await f.emit(result('Saved.'), state('idle'));
    await f.reached(() => committing.promise);

    if (veto === 'stop') {
      await f.coordinator.interrupt();
    } else {
      await f.emit(state('running'));
      await writeFile(second, 'written by the new run\n');
      await f.emit(result('Saved.'), state('idle'));
    }

    released.resolve();
    await f.quiet();
    const archive = await onlyMemoryArchive(f.workspace);
    const archivedFirst = relative(f.workspace.root, first);

    assert.equal(
      await readFile(join(archive, archivedFirst), 'utf8'),
      'written by the first run\n',
    );

    assert.equal(
      await f.memory.git(archive, ['diff', '--cached', '--name-only']),
      '',
    );

    if (veto === 'new writer') {
      assert.equal(
        await readFile(
          join(archive, relative(f.workspace.root, second)),
          'utf8',
        ),
        'written by the new run\n',
      );
    }

    assert.equal(await f.published(), before);

    assert.equal(
      (await f.memory.git(archive, ['rev-parse', 'HEAD'])).trim(),
      base,
    );

    assert.equal((await f.workspace.status()).dirty, false);
  });
}
