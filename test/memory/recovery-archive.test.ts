import assert from 'node:assert/strict';
import { mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { test } from 'vitest';
import { settleMemory } from '../../src/core/memory-settlement.js';
import { markMemoryArchiveShown } from '../../src/memory/recovery-archive.js';
import { main } from '../../src/memory/names.js';
import { onlyMemoryArchive } from '../fixtures/coordinator-memory.js';
import { passThrough } from '../fixtures/git.js';
import { fixture, git, save } from '../fixtures/memory.js';

for (const transition of [
  'moving original',
  'staging replacement',
  'installing replacement',
] as const) {
  test(`recovery resumes after ${transition} and preserves current accepted memory`, async () => {
    const { memory, open, hook } = await fixture();
    const { workspace } = await open('source');
    const { workspace: other } = await open('other');
    const path = 'global/draft.md';
    await writeFile(join(workspace.root, path), 'staged draft');
    await git(workspace.root, 'add', path);
    await writeFile(join(workspace.root, path), 'working draft');

    hook.current = async (args, run) => {
      const target = args.at(-1);

      const reached =
        transition === 'staging replacement'
          ? args[0] === 'worktree' &&
            args[1] === 'add' &&
            args.includes('--detach')
          : args[0] === 'worktree' &&
            args[1] === 'repair' &&
            (transition === 'moving original'
              ? target?.endsWith('/worktree')
              : target === workspace.root);

      if (!reached) return run();

      hook.current = passThrough;

      if (transition === 'staging replacement')
        assert.equal((await run()).code, 0);

      throw new Error('Stopped at archive transition');
    };

    await assert.rejects(
      settleMemory(workspace),
      /Stopped at archive transition/,
    );

    await save(other, { [path]: 'accepted elsewhere' });
    await other.publish();
    await settleMemory(workspace);
    await settleMemory(workspace);
    const retained = await onlyMemoryArchive(workspace);
    assert.equal(await workspace.revision(), await memory.resolve(main));
    assert.equal(await workspace.isDirty(), false);
    assert.equal(await workspace.refusalBase(), undefined);
    assert.equal(await readFile(join(retained, path), 'utf8'), 'working draft');
    assert.equal(await git(retained, 'show', ':' + path), 'staged draft');

    assert.equal(
      await readFile(join(workspace.root, path), 'utf8'),
      'accepted elsewhere',
    );

    assert.deepEqual(await memory.unpublished(), []);
  });
}

test('recovery keeps a directory recreated after the original moved as its own draft', async () => {
  const { open, hook } = await fixture();
  const { workspace } = await open('source');
  const path = 'global/draft.md';
  await writeFile(join(workspace.root, path), 'working draft');

  hook.current = async (args, run) => {
    if (
      args[0] !== 'worktree' ||
      args[1] !== 'repair' ||
      !args.at(-1)?.endsWith('/worktree')
    )
      return run();

    hook.current = passThrough;

    throw new Error('Stopped at archive transition');
  };

  await assert.rejects(
    settleMemory(workspace),
    /Stopped at archive transition/,
  );

  await mkdir(join(workspace.root, 'global'), { recursive: true });
  await writeFile(join(workspace.root, path), 'late draft');
  await settleMemory(workspace);
  const directory = dirname(await onlyMemoryArchive(workspace));

  const recreated = (await readdir(directory)).filter((name) =>
    name.startsWith('recreated-'),
  );

  assert.equal(recreated.length, 1);

  assert.equal(
    await readFile(join(directory, recreated[0]!, path), 'utf8'),
    'late draft',
  );

  assert.equal(await workspace.isDirty(), false);
  assert.ok(await workspace.exists());
});

test('refusal alignment restores the connected directory after its last note is deleted', async () => {
  const { memory, open, project } = await fixture();
  const { workspace, scope } = await open('source');
  const connected = await memory.scopePaths(project);
  const note = join(connected.project, 'only.md');
  await writeFile(join(workspace.root, note), 'saved before the switch');

  await workspace.commitCaptured(
    (await workspace.capture())!,
    'refused',
    undefined,
    true,
  );

  await workspace.publish();
  const other = await open('other');
  await save(other.workspace, { [note]: null });
  await other.workspace.publish();
  assert.ok(await workspace.refusalBase());

  assert.equal(
    await settleMemory(workspace, false, false, undefined, connected),
    false,
  );

  assert.equal(await workspace.refusalBase(), undefined);
  assert.deepEqual(await readdir(scope.project), []);
  assert.ok((await stat(scope.global)).isDirectory());
});

test('a refusal archive notice recorded by another Witch is not an error', async () => {
  const { memory, open } = await fixture();
  const { workspace } = await open('source');
  const id = await memory.resolve(main);

  await git(
    memory.root,
    'update-ref',
    `refs/witch/memory-recovery/${workspace.id}/${id}`,
    id,
  );

  await markMemoryArchiveShown(workspace, id);
  await markMemoryArchiveShown(workspace, id);

  assert.equal(
    await memory.resolve(
      `refs/witch/memory-recovery-shown/${workspace.id}/${id}`,
    ),
    id,
  );
});
