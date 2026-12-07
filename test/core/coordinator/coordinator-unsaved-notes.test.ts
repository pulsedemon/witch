import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test, vi } from 'vitest';
import { result, state } from '../../fixtures/claude-background.js';
import { failed, idleClaude } from '../../fixtures/idle-claude.js';

type Fixture = Awaited<ReturnType<typeof idleClaude>>;

const holders = [
  {
    holder: 'an unfinished run',
    end: (f: Fixture) => f.emit(failed, state('idle')),
    reason: "the run didn't finish successfully",
  },
  {
    holder: 'an error reported during the run',
    end: (f: Fixture) => {
      f.coordinator.report(new Error('Reported during the run'));

      return f.emit(result('Saved.'), state('idle'));
    },
    reason: 'an earlier failure or error is still unresolved',
  },
];

for (const { holder, end, reason } of holders) {
  test(`notes a self-started run leaves unsaved after ${holder} name why`, async (context) => {
    const f = await idleClaude(context);
    const before = await f.published();
    await f.run();
    await writeFile(join(f.notes, 'brew.md'), 'held\n');
    await end(f);
    await f.eventually('notice', () => f.unsaved().length > 0);
    assert.deepEqual(f.unsaved(), [reason]);
    assert.equal(await f.published(), before);
    assert.equal(await f.dirty(), true);
  });

  test(`a self-started run that wrote nothing posts no notice after ${holder}`, async (context) => {
    const f = await idleClaude(context);
    const reads = vi.mocked(f.workspace.isDirty).mock.settledResults;
    await f.run();
    const settled = reads.length;
    await end(f);

    await f.eventually(
      "the end's worktree read",
      () =>
        reads.slice(settled).filter(({ type }) => type !== 'incomplete')
          .length > 0,
    );

    assert.deepEqual(f.unsaved(), []);
  });
}

test('a self-started run that starts on unsaved notes says so as its save enters recovery', async (context) => {
  const f = await idleClaude(context);
  await writeFile(join(f.notes, 'manual.md'), 'written outside any run\n');
  await f.run();
  await f.emit(result('Saved.'), state('idle'));

  await f.eventually(
    'recovery',
    () => f.coordinator.snapshot.phase === 'recovery',
  );

  assert.deepEqual(f.unsaved(), [
    'memory already had unsaved changes when the run started',
  ]);
});

test('a save that another run starts during says why its notes wait for recovery', async (context) => {
  const f = await idleClaude(context);
  const capturing = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  context.onTestFinished(() => release.resolve());
  const before = await f.published();
  await f.run();
  await writeFile(join(f.notes, 'brew.md'), 'saved as another run starts\n');
  const isDirty = f.workspace.isDirty.bind(f.workspace);

  // the commit's capture reads the worktree once its ownership check passes
  vi.mocked(f.workspace.isDirty).mockImplementationOnce(async () => {
    capturing.resolve();
    await release.promise;

    return isDirty();
  });

  await f.emit(result('Saved.'), state('idle'));
  await f.reached(() => capturing.promise);
  await f.emit(state('running'));
  release.resolve();
  await f.eventually('notice', () => f.unsaved().length > 0);
  assert.deepEqual(f.unsaved(), ['another run started as they saved']);
  assert.equal(await f.published(), before);
  assert.equal(await f.dirty(), true);
});
