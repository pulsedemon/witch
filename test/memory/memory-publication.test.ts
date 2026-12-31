import assert from 'node:assert/strict';
import {
  chmod,
  mkdir,
  readdir,
  readFile,
  rm,
  writeFile,
} from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { test } from 'vitest';
import { Memory } from '../../src/memory/memory.js';
import { settleMemory } from '../../src/core/memory-settlement.js';
import { pendingMemoryArchives } from '../../src/memory/recovery-archive.js';
import { main } from '../../src/memory/names.js';
import type { Workspace } from '../../src/memory/workspace.js';
import { passThrough } from '../fixtures/git.js';
import { fixture, git, save } from '../fixtures/memory.js';
import { scratch } from '../fixtures/scratch.js';
import { seededMemory } from '../fixtures/seeded-memory.js';
import { unreadable } from '../fixtures/unreadable.js';

const archivedWorktree = (workspace: Workspace, id: string) =>
  join(workspace.root, '..', 'memory-recovery', id, 'worktree');

async function onlyArchivedWorktree(workspace: Workspace) {
  const [id, ...rest] = await pendingMemoryArchives(workspace);
  assert.ok(id);
  assert.deepEqual(rest, []);

  return archivedWorktree(workspace, id);
}

async function assertSettled(workspace: Workspace) {
  assert.equal(
    await workspace.revision(),
    await workspace.memory.resolve(main),
  );

  assert.equal(await workspace.isDirty(), false);
  assert.equal(await workspace.refusalBase(), undefined);
}

const lines = (changes: Record<number, string> = {}) =>
  [1, 2, 3, 4, 5].map((line) => changes[line] ?? `line ${line}`).join('\n') +
  '\n';

async function expectConflict(workspace: Workspace) {
  const result = await workspace.publish();
  assert.ok(result !== 'published');

  return result;
}

test('two workspaces publish different notes, each with its own attribution', async () => {
  const { memory, open } = await fixture();
  const { workspace: first } = await open('first');
  const { workspace: second } = await open('second');

  await save(
    first,
    { 'global/first.md': 'First.' },
    'save\n\nconversation: first',
  );

  await save(
    second,
    { 'global/second.md': 'Second.' },
    'save\n\nconversation: second',
  );

  assert.equal(await first.publish(), 'published');
  assert.equal(await second.publish(), 'published');
  assert.equal(await memory.read(main, 'global/first.md'), 'First.');
  assert.equal(await memory.read(main, 'global/second.md'), 'Second.');
  const bodies = await git(memory.root, 'log', '--format=%b', main);
  assert.match(bodies, /conversation: first/);
  assert.match(bodies, /conversation: second/);
});

test('lines both sides added at the same place publish together, in every replayed commit', async () => {
  const { memory, open } = await fixture();
  const { workspace: theirs } = await open('theirs');
  await save(theirs, { 'global/n.md': lines() });
  await theirs.publish();
  const { workspace: mine } = await open('mine');

  await save(
    mine,
    { 'global/n.md': lines({ 1: 'line 1\nmine 1' }) },
    'first\n\nmine',
  );

  await save(
    mine,
    { 'global/n.md': lines({ 1: 'line 1\nmine 1', 5: 'line 5\nmine 5' }) },
    'second\n\nmine',
  );

  await save(theirs, {
    'global/n.md': lines({ 1: 'line 1\ntheirs 1', 5: 'line 5\ntheirs 5' }),
  });

  await theirs.publish();
  assert.equal(await mine.publish(), 'published');

  assert.equal(
    await memory.read(main, 'global/n.md'),
    lines({
      1: 'line 1\ntheirs 1\nmine 1',
      5: 'line 5\ntheirs 5\nmine 5',
    }),
  );

  assert.equal(
    await git(memory.root, 'log', '--format=%B', '-2', main),
    'second\n\nmine\n\nfirst\n\nmine\n\n',
  );

  assert.equal(await mine.isDirty(), false);
  assert.equal(await mine.rebaseStopped(), false);
});

test('an executable note publishes both additions and stays executable', async () => {
  const { memory, open } = await fixture();
  const { workspace: theirs } = await open('theirs');

  const write = async (workspace: Workspace, text: string) => {
    const file = join(workspace.root, 'global/n.md');
    await mkdir(join(file, '..'), { recursive: true });
    await writeFile(file, text);
    await chmod(file, 0o755);
    await workspace.commit('save');
  };

  await write(theirs, 'base\n');
  await theirs.publish();
  const { workspace: mine } = await open('mine');
  await write(mine, 'base\n<<<<<<< example\n');
  await write(theirs, 'base\ntheirs\n');
  await theirs.publish();
  assert.equal(await mine.publish(), 'published');

  assert.equal(
    await memory.read(main, 'global/n.md'),
    'base\ntheirs\n<<<<<<< example\n',
  );

  assert.match(
    await git(memory.root, 'ls-tree', main, 'global/n.md'),
    /^100755 /,
  );
});

test('a conflict that changes a line, adds a separator line or binary content still stops publication', async () => {
  for (const [mineText, theirsText] of [
    ['base\nmine\n', 'changed\ntheirs\n'],
    ['base\n=======\n', 'base\ntheirs\n'],
    ['base\nmine\0\n', 'base\ntheirs\n'],
  ]) {
    const { memory, open } = await fixture();
    const { workspace: theirs } = await open('theirs');
    await save(theirs, { 'global/n.md': 'base\n', 'global/a.md': 'base\n' });
    await theirs.publish();
    const { workspace: mine } = await open('mine');
    // an additive conflict merged before the stop is undone with the rest
    await save(mine, { 'global/a.md': 'base\nmine\n' });
    await save(mine, { 'global/n.md': mineText! });
    await save(theirs, { 'global/a.md': 'base\ntheirs\n' });
    await save(theirs, { 'global/n.md': theirsText! });
    await theirs.publish();
    const head = await mine.revision();
    const accepted = await memory.resolve(main);
    const result = await mine.publish();
    assert.ok(result !== 'published');
    assert.equal(await mine.revision(), head);
    assert.equal(await memory.resolve(main), accepted);
    assert.equal(await mine.isDirty(), false);
    assert.equal(await mine.rebaseStopped(), false);
  }
});

test('publication reports the conflicting commit even when a later commit reverted it', async () => {
  const { memory, open } = await fixture();
  const { workspace: theirs } = await open('theirs');
  await save(theirs, { 'global/n.md': 'one\n' });
  await theirs.publish();
  const { workspace: mine } = await open('mine');
  await save(mine, { 'global/n.md': 'a-change\n' });
  await save(mine, { 'global/n.md': 'one\n' });
  await save(theirs, { 'global/n.md': 'b-change\n' });
  await theirs.publish();
  const head = await mine.revision();
  const accepted = await memory.resolve(main);
  const index = await git(mine.root, 'write-tree');
  const result = await mine.publish();
  assert.ok(result !== 'published');
  assert.equal(await mine.revision(), head);
  assert.equal(await memory.resolve(main), accepted);
  assert.equal(await git(mine.root, 'write-tree'), index);
  assert.equal(await readFile(join(mine.root, 'global/n.md'), 'utf8'), 'one\n');
  assert.equal(await mine.isDirty(), false);
  assert.equal(await mine.rebaseStopped(), false);
});

test('a later conflict preserves the commits that preceded it', async () => {
  const { open } = await fixture();
  const { workspace: theirs } = await open('theirs');
  await save(theirs, { 'global/a.md': 'zero\n', 'global/n.md': 'one\n' });
  await theirs.publish();
  const { workspace: mine } = await open('mine');
  await save(mine, { 'global/a.md': 'first\n' });
  await save(mine, { 'global/a.md': 'second\n', 'global/n.md': 'a-change\n' });
  await save(theirs, { 'global/n.md': 'b-change\n' });
  await theirs.publish();
  const result = await mine.publish();
  assert.ok(result !== 'published');
  await settleMemory(mine);
  const archived = await onlyArchivedWorktree(mine);
  assert.equal(await git(archived, 'show', 'HEAD^:global/a.md'), 'first\n');
  assert.equal(await git(archived, 'show', 'HEAD:global/a.md'), 'second\n');
  assert.equal(await git(archived, 'show', 'HEAD:global/n.md'), 'a-change\n');
});

test('publication reports its original conflict when main advances during abort', async () => {
  const { memory, open, hook } = await fixture();
  const { workspace: theirs } = await open('theirs');
  await save(theirs, { 'global/n.md': 'one\n' });
  await theirs.publish();
  const { workspace: mine } = await open('mine');
  await save(mine, { 'global/n.md': 'a-change\n' });
  await save(theirs, { 'global/n.md': 'b-change\n' });
  await theirs.publish();
  const shown = await memory.resolve(main);

  hook.current = async (command, run) => {
    const result = await run();

    if (command.join(' ') === 'rebase --abort') {
      hook.current = passThrough;
      await save(theirs, { 'global/n.md': 'one\n' });
      await theirs.publish();
    }

    return result;
  };

  const result = await mine.publish();
  assert.ok(result !== 'published');
  assert.equal(result.identity, shown);
  assert.equal(await memory.read(main, 'global/n.md'), 'one\n');
});

test('an index read failure aborts the rebase without changing either branch', async () => {
  const { memory, open, hook } = await fixture();
  const { workspace: theirs } = await open('theirs');
  await save(theirs, { 'global/n.md': 'one\n' });
  await theirs.publish();
  const { workspace: mine } = await open('mine');
  await save(mine, { 'global/n.md': 'a-change\n' });
  await save(theirs, { 'global/n.md': 'b-change\n' });
  await theirs.publish();
  const head = await mine.revision();
  const accepted = await memory.resolve(main);
  const index = await git(mine.root, 'write-tree');

  hook.current = (command, run) => {
    if (command.includes('--unmerged')) throw new Error('index read failed');

    return run();
  };

  await assert.rejects(mine.publish(), /index read failed/);
  assert.equal(await mine.revision(), head);
  assert.equal(await memory.resolve(main), accepted);
  assert.equal(await git(mine.root, 'write-tree'), index);

  assert.equal(
    await readFile(join(mine.root, 'global/n.md'), 'utf8'),
    'a-change\n',
  );

  assert.equal(await mine.isDirty(), false);
  assert.equal(await mine.rebaseStopped(), false);
});

test('an ordinary conflict archives the whole local batch and keeps the accepted tree', async () => {
  const { memory, open, project, begin } = await fixture();
  const { workspace: theirs } = await open('theirs');
  const { workspace: mine } = await open('mine');

  const base = {
    'global/one.md': lines(),
    'global/two.md': lines(),
  };

  await save(theirs, base);
  await theirs.publish();
  await begin(mine, project);

  await save(theirs, {
    'global/one.md': lines({ 1: 'theirs 1', 3: 'theirs 3' }),
    'global/two.md': lines({ 1: 'theirs 1' }),
  });

  await theirs.publish();

  await save(mine, {
    'global/one.md': lines({ 1: 'mine 1' }),
    'global/two.md': lines({ 3: 'mine 3' }),
    'global/three.md': 'Mine only.',
  });

  await expectConflict(mine);
  await settleMemory(mine);
  const archive = await onlyArchivedWorktree(mine);

  for (const [path, text] of Object.entries({
    'global/one.md': lines({ 1: 'mine 1' }),
    'global/two.md': lines({ 3: 'mine 3' }),
    'global/three.md': 'Mine only.',
  }))
    assert.equal(await readFile(join(archive, path), 'utf8'), text);

  assert.equal(
    await memory.read(main, 'global/one.md'),
    lines({ 1: 'theirs 1', 3: 'theirs 3' }),
  );

  assert.equal(
    await memory.read(main, 'global/two.md'),
    lines({ 1: 'theirs 1' }),
  );

  await assert.rejects(memory.read(main, 'global/three.md'));
  await assertSettled(mine);
});

test('repeated settlement keeps the same archive and a new draft gets its own', async () => {
  const { open, memory } = await fixture();
  const { workspace } = await open('first');
  const note = 'global/pending.md';
  const file = join(workspace.root, note);
  await writeFile(file, 'unsaved\n');
  await settleMemory(workspace);
  const [first] = await pendingMemoryArchives(workspace);
  assert.ok(first);
  await settleMemory(workspace);
  assert.deepEqual(await pendingMemoryArchives(workspace), [first]);
  await writeFile(file, 'next draft\n');
  await settleMemory(workspace);
  const ids = await pendingMemoryArchives(workspace);
  assert.equal(ids.length, 2);
  const second = ids.find((id) => id !== first);
  assert.ok(second);

  assert.equal(
    await readFile(join(archivedWorktree(workspace, first), note), 'utf8'),
    'unsaved\n',
  );

  assert.equal(
    await readFile(join(archivedWorktree(workspace, second), note), 'utf8'),
    'next draft\n',
  );

  await assert.rejects(memory.read(main, note));
  await assertSettled(workspace);
});

const index = 'global/MEMORY.md';

const indexOf = (...bullets: string[]) =>
  `# Global memory\n${bullets.map((bullet) => `- ${bullet}\n`).join('')}`;

/** theirs publishes `theirLines` and mine then tries `myLines`, both from an index of one, two and three. each side also writes its own text to `beside`. */
async function indexEdits(
  f: Awaited<ReturnType<typeof fixture>>,
  theirLines: string[],
  myLines: string[],
  beside?: string,
) {
  const { workspace: theirs } = await f.open('theirs');
  const { workspace: mine } = await f.open('mine');
  await save(theirs, { [index]: indexOf('one', 'two', 'three') });
  await theirs.publish();
  await f.begin(mine, f.project);

  await save(theirs, {
    [index]: indexOf(...theirLines),
    ...(beside && { [beside]: 'theirs\n' }),
  });

  await theirs.publish();

  await save(mine, {
    [index]: indexOf(...myLines),
    ...(beside && { [beside]: 'mine\n' }),
  });

  return { mine, theirs, published: await mine.publish() };
}

test('an index line both sides reword archives the original and keeps the accepted wording', async () => {
  const f = await fixture();

  const { mine, published } = await indexEdits(
    f,
    ['one', 'two by theirs', 'three'],
    ['one', 'two by mine', 'three'],
  );

  assert.ok(published !== 'published');
  await settleMemory(mine);

  assert.equal(
    await readFile(join(await onlyArchivedWorktree(mine), index), 'utf8'),
    indexOf('one', 'two by mine', 'three'),
  );

  assert.equal(
    await f.memory.read(main, index),
    indexOf('one', 'two by theirs', 'three'),
  );

  await assertSettled(mine);
});

test('rewordings of neighboring index lines and an addition beside them publish without a conflict', async () => {
  const f = await fixture();

  const { published } = await indexEdits(
    f,
    ['one', 'two by theirs', 'three', 'four by theirs'],
    ['one', 'two', 'three by mine'],
  );

  assert.equal(published, 'published');

  assert.equal(
    await f.memory.read(main, index),
    indexOf('one', 'two by theirs', 'three by mine', 'four by theirs'),
  );
});

test('an index line both sides removed publishes beside a rewording of its neighbor', async () => {
  const f = await fixture();

  const { published } = await indexEdits(
    f,
    ['one', 'three', 'four by theirs'],
    ['one', 'three by mine'],
  );

  assert.equal(published, 'published');

  assert.equal(
    await f.memory.read(main, index),
    indexOf('one', 'three by mine', 'four by theirs'),
  );
});

test("an index removal their change already made publishes nothing over main's commit", async () => {
  const f = await fixture();

  const { theirs, published } = await indexEdits(
    f,
    ['one', 'three by theirs'],
    ['one', 'three'],
  );

  assert.equal(published, 'published');
  assert.equal(await f.memory.resolve(main), await theirs.revision());
});

test('a conflicting note archives its original index and keeps the accepted index', async () => {
  const f = await fixture();
  const note = 'global/note.md';

  const { mine, published } = await indexEdits(
    f,
    ['one', 'three by theirs'],
    ['one', 'three'],
    note,
  );

  assert.ok(published !== 'published');
  await settleMemory(mine);
  const archive = await onlyArchivedWorktree(mine);

  assert.equal(
    await readFile(join(archive, index), 'utf8'),
    indexOf('one', 'three'),
  );

  assert.equal(await readFile(join(archive, note), 'utf8'), 'mine\n');

  assert.equal(
    await f.memory.read(main, index),
    indexOf('one', 'three by theirs'),
  );

  assert.equal(await f.memory.read(main, note), 'theirs\n');
  await assertSettled(mine);
});

test('initialize drops the union merge an older repository set on its indexes', async () => {
  const f = await fixture();
  const attributes = join(f.memory.root, 'info', 'attributes');
  await mkdir(join(f.memory.root, 'info'), { recursive: true });
  await writeFile(attributes, 'MEMORY.md merge=union\n*.bin binary\n');
  await f.memory.initialize();
  assert.equal(await readFile(attributes, 'utf8'), '*.bin binary\n');

  const { published } = await indexEdits(
    f,
    ['one', 'two by theirs', 'three'],
    ['one', 'two by mine', 'three'],
  );

  assert.ok(published !== 'published');
});

for (const [name, conflictingPath, myFiles, theirFiles] of [
  [
    'archival preserves the local directory at a file/directory conflict',
    'global/x',
    { 'global/x/y.md': 'mine\n' },
    { 'global/x': 'theirs\n' },
  ],
  [
    'archival preserves the local file at a file/directory conflict',
    'global/x',
    { 'global/x': 'mine\n' },
    { 'global/x/y.md': 'theirs\n' },
  ],
  [
    'archival preserves literal paths and existing tilde names',
    'global/x[1]',
    {
      'global/x[1]': 'mine\n',
      'global/x[1]~HEAD': 'user-named\n',
    },
    {
      'global/x[1]/y.md': 'theirs\n',
      'global/x1': 'literal-neighbor\n',
    },
  ],
] as const) {
  test(name, async () => {
    const { memory, open } = await fixture();
    const { workspace: theirs } = await open('theirs');
    const { workspace: mine } = await open('mine');
    await save(mine, { ...myFiles, 'global/mine.md': 'mine-only\n' });
    await save(theirs, { ...theirFiles, 'global/theirs.md': 'theirs-only\n' });
    await theirs.publish();
    await expectConflict(mine);
    await settleMemory(mine);
    const archive = await onlyArchivedWorktree(mine);

    assert.ok(
      await git(
        archive,
        '--literal-pathspecs',
        'ls-tree',
        'HEAD',
        '--',
        conflictingPath,
      ),
    );

    for (const [path, text] of Object.entries({
      ...myFiles,
      'global/mine.md': 'mine-only\n',
    }))
      assert.equal(await readFile(join(archive, path), 'utf8'), text);

    const expectedFiles = {
      ...theirFiles,
      'global/theirs.md': 'theirs-only\n',
    };

    for (const [path, text] of Object.entries(expectedFiles))
      assert.equal(await readFile(join(mine.root, path), 'utf8'), text);

    await assertSettled(mine);

    assert.deepEqual(
      (await git(memory.root, 'ls-tree', '-r', '--name-only', '-z', main))
        .split('\0')
        .filter(Boolean)
        .sort(),
      ['global/MEMORY.md', ...Object.keys(expectedFiles)].sort(),
    );
  });
}

test('archival keeps the original bytes through a rename conflict on either side', async () => {
  for (const renamer of ['theirs', 'mine'] as const) {
    const { memory, open, project, begin } = await fixture();
    const { workspace: theirs } = await open('theirs');
    const { workspace: mine } = await open('mine');
    await save(theirs, { 'global/one.md': lines() });
    await theirs.publish();
    await begin(mine, project);

    if (renamer === 'theirs') {
      await save(theirs, {
        'global/one.md': null,
        'global/renamed.md': lines({ 2: 'theirs 2' }),
      });

      await save(mine, { 'global/one.md': lines({ 2: 'mine 2' }) });
    } else {
      await save(theirs, {
        'global/one.md': lines({ 2: 'theirs 2', 4: 'theirs 4' }),
      });

      await save(mine, {
        'global/one.md': null,
        'global/renamed.md': lines({ 2: 'mine 2' }),
      });
    }

    await theirs.publish();
    await expectConflict(mine);
    await settleMemory(mine);
    const archive = await onlyArchivedWorktree(mine);

    assert.equal(
      await readFile(
        join(
          archive,
          renamer === 'theirs' ? 'global/one.md' : 'global/renamed.md',
        ),
        'utf8',
      ),
      lines({ 2: 'mine 2' }),
    );

    assert.equal(
      await memory.read(
        main,
        renamer === 'theirs' ? 'global/renamed.md' : 'global/one.md',
      ),
      renamer === 'theirs'
        ? lines({ 2: 'theirs 2' })
        : lines({ 2: 'theirs 2', 4: 'theirs 4' }),
    );

    await assertSettled(mine);
  }
});

for (const refusal of [false, true])
  test(`a ${refusal ? 'refusal' : 'regular'} publication retries when another writer updates main`, async () => {
    const { memory, open, hook } = await fixture();
    const { workspace: first } = await open('first');
    const { workspace: second } = await open('second');
    await writeFile(join(first.root, 'global/first.md'), 'First.');

    await first.commitCaptured(
      (await first.capture())!,
      'first',
      undefined,
      refusal,
    );

    await save(second, { 'global/second.md': 'Second.' });
    let armed = true;

    hook.current = async (command, run, options) => {
      const result = await run();

      if (
        armed &&
        options.cwd === first.root &&
        command.join(' ') === `rev-parse ${main}`
      ) {
        armed = false;
        await second.publish();
      }

      return result;
    };

    assert.equal(await first.publish(), 'published');
    assert.equal(await memory.read(main, 'global/first.md'), 'First.');
    assert.equal(await memory.read(main, 'global/second.md'), 'Second.');
  });

test('an interrupted worktree registration repair preserves the original index and commits', async () => {
  for (const theirPath of ['global/one.md', 'global/one.md/child.md']) {
    const { memory, open, hook } = await fixture();
    const { workspace: theirs } = await open('theirs');
    const { workspace: mine } = await open('mine');

    await save(theirs, {
      [theirPath]: 'Theirs.\n',
      'global/theirs.md': 'Theirs only.',
    });

    await save(mine, { 'global/one.md': 'Mine.\n' });
    await theirs.publish();
    const head = await mine.revision();
    const accepted = await memory.resolve(main);

    const index = (
      await git(mine.root, 'rev-parse', '--git-path', 'index')
    ).trim();

    const indexBefore = await readFile(index);

    hook.current = async (command, run) => {
      if (command[0] === 'worktree' && command[1] === 'repair')
        throw new Error('crashed');

      return run();
    };

    await assert.rejects(settleMemory(mine), /crashed/);
    hook.current = passThrough;
    assert.equal(await mine.exists(), false);
    assert.equal(await memory.resolve(main), accepted);
    assert.deepEqual(await readFile(index), indexBefore);
    await settleMemory(mine);
    await settleMemory(mine);
    const archive = await onlyArchivedWorktree(mine);
    assert.equal((await git(archive, 'rev-parse', 'HEAD')).trim(), head);

    assert.equal(
      await readFile(join(archive, 'global/one.md'), 'utf8'),
      'Mine.\n',
    );

    assert.deepEqual(await readFile(index), indexBefore);
    await assertSettled(mine);
  }
});

test('a deleted worktree directory comes back on its branch with its unpublished commit', async () => {
  const { memory, open } = await fixture();
  const { workspace } = await open('a');
  await save(workspace, { 'global/kept.md': 'Kept.' });
  const commit = await workspace.revision();
  await rm(workspace.root, { recursive: true });
  await workspace.ensureWorktree();

  assert.equal(
    (await git(workspace.root, 'symbolic-ref', 'HEAD')).trim(),
    'refs/heads/conversations/a',
  );

  assert.equal(await workspace.revision(), commit);
  await workspace.publish();
  assert.equal(await memory.read(main, 'global/kept.md'), 'Kept.');
});

test('a stopped rebase is found under a state directory with a line break', async () => {
  const root = join(await scratch('witch-memory-'), 'state\nbreak');
  const memory = await seededMemory(join(root, 'memory.git'));
  const workspace = memory.workspace(join(root, 'conversations', 'a'), 'a');
  await workspace.ensureWorktree();
  assert.equal(await workspace.rebaseStopped(), false);
  const gitdir = await git(workspace.root, 'rev-parse', '--absolute-git-dir');
  await mkdir(join(gitdir.slice(0, -1), 'rebase-merge'));
  assert.equal(await workspace.rebaseStopped(), true);
});

test('initialization fails on a root it cannot look at and builds nothing beside it', async (t) => {
  const parent = await scratch('witch-memory-');
  const root = join(parent, 'memory.git');
  unreadable(t, root);
  await assert.rejects(new Memory(root).initialize(), { code: 'EACCES' });
  assert.deepEqual(await readdir(parent), []);
});

test('a worktree whose .git cannot be looked at is not read as missing', async (t) => {
  const root = await scratch('witch-memory-');
  const memory = await seededMemory(join(root, 'memory.git'));
  const workspace = memory.workspace(join(root, 'conversations', 'a'), 'a');
  await workspace.ensureWorktree();
  unreadable(t, join(workspace.root, '.git'));
  await assert.rejects(workspace.exists(), { code: 'EACCES' });
});

test('a rebase directory that cannot be looked at is not read as no rebase', async (t) => {
  const root = await scratch('witch-memory-');
  const memory = await seededMemory(join(root, 'memory.git'));
  const workspace = memory.workspace(join(root, 'conversations', 'a'), 'a');
  await workspace.ensureWorktree();

  const gitdir = /^gitdir: (.+)\n$/.exec(
    await readFile(join(workspace.root, '.git'), 'utf8'),
  )![1]!;

  unreadable(t, join(resolve(workspace.root, gitdir), 'rebase-merge'));
  await assert.rejects(workspace.rebaseStopped(), { code: 'EACCES' });
});

for (const [name, mineChange, theirChange, expected] of [
  ['I delete, they edit', null, lines({ 2: 'theirs 2' }), undefined],
  ['I edit, they delete', lines({ 2: 'mine 2' }), null, lines({ 2: 'mine 2' })],
] as const) {
  test(`archive the conflict when ${name}`, async () => {
    const { memory, open, project, begin } = await fixture();
    const { workspace: theirs } = await open('theirs');
    const { workspace: mine } = await open('mine');
    await save(theirs, { 'global/one.md': lines(), 'global/keep.md': 'Keep.' });
    await theirs.publish();
    await begin(mine, project);
    await save(theirs, { 'global/one.md': theirChange });
    await save(mine, { 'global/one.md': mineChange });
    await theirs.publish();
    await expectConflict(mine);
    await settleMemory(mine);
    const archive = await onlyArchivedWorktree(mine);

    if (expected === undefined)
      await assert.rejects(readFile(join(archive, 'global/one.md')), {
        code: 'ENOENT',
      });
    else
      assert.equal(
        await readFile(join(archive, 'global/one.md'), 'utf8'),
        expected,
      );

    if (theirChange === null)
      await assert.rejects(memory.read(main, 'global/one.md'));
    else assert.equal(await memory.read(main, 'global/one.md'), theirChange);

    await assertSettled(mine);
    assert.equal(await memory.read(main, 'global/keep.md'), 'Keep.');
  });
}

test('settlement keeps the accepted rename when the local save deleted the note', async () => {
  const { memory, open, project, begin } = await fixture();
  const { workspace: theirs } = await open('theirs');
  const { workspace: mine } = await open('mine');
  await save(theirs, { 'global/one.md': lines(), 'global/keep.md': 'Keep.' });
  await theirs.publish();
  await begin(mine, project);
  await save(theirs, { 'global/one.md': null, 'global/renamed.md': lines() });
  await save(mine, { 'global/one.md': null });
  await theirs.publish();
  await expectConflict(mine);
  await settleMemory(mine);
  const archive = await onlyArchivedWorktree(mine);

  await assert.rejects(readFile(join(archive, 'global/one.md')), {
    code: 'ENOENT',
  });

  await assertSettled(mine);
  assert.equal(await memory.read(main, 'global/renamed.md'), lines());
});

test('a later writer keeps its edit while a refused turn publishes concurrent additions', async () => {
  const { memory, open, hook } = await fixture();
  const { workspace: other } = await open('other');
  const path = 'global/later.md';
  await save(other, { [path]: lines() });
  await other.publish();
  const { workspace } = await open('source');
  const file = join(workspace.root, path);
  await writeFile(file, lines({ 1: 'line 1\noriginal' }));

  await workspace.commitCaptured(
    (await workspace.capture())!,
    'refused turn',
    undefined,
    true,
  );

  await save(other, { [path]: lines({ 1: 'line 1\nconcurrent' }) });
  await other.publish();
  const later = lines({ 1: 'line 1\noriginal', 5: 'later edit' });

  hook.current = async (args, run) => {
    if (args[0] === 'merge-file' && args.includes('--union')) {
      hook.current = passThrough;
      await writeFile(file, later);
    }

    return run();
  };

  await settleMemory(workspace);
  const accepted = lines({ 1: 'line 1\nconcurrent\noriginal' });
  assert.equal(await memory.read(main, path), accepted);
  assert.equal(await readFile(file, 'utf8'), accepted);

  assert.equal(
    await readFile(join(await onlyArchivedWorktree(workspace), path), 'utf8'),
    later,
  );

  assert.equal(
    await git(memory.root, 'log', '-1', '--format=%s', main),
    'refused turn\n',
  );

  await assertSettled(workspace);
});

test('settlement preserves a conflicted refused save and a separate pending draft', async () => {
  const { memory, open } = await fixture();
  const { workspace: other } = await open('other');
  const path = 'global/conflict.md';
  await save(other, { [path]: 'base' });
  await other.publish();
  const { workspace } = await open('source');
  await writeFile(join(workspace.root, path), 'refused');

  await workspace.commitCaptured(
    (await workspace.capture())!,
    'refused turn',
    undefined,
    true,
  );

  await save(other, { [path]: 'theirs' });
  await other.publish();
  assert.notEqual(await workspace.publish(), 'published');
  const later = 'global/follow-up.md';
  await writeFile(join(workspace.root, later), 'later');
  const tip = await workspace.revision();
  await settleMemory(workspace);
  const ids = await pendingMemoryArchives(workspace);
  assert.equal(ids.length, 2);
  assert.ok(ids.includes(tip));
  const draft = ids.find((id) => id !== tip);
  assert.ok(draft);
  assert.equal(await memory.read(tip, path), 'refused');

  assert.equal(
    await readFile(join(archivedWorktree(workspace, draft), later), 'utf8'),
    'later',
  );

  assert.equal(await memory.read(main, path), 'theirs');
  await assert.rejects(memory.read(main, later));
  await assertSettled(workspace);
});

test('settlement publishes a later save above a conflicted refusal', async () => {
  const { open, memory } = await fixture();
  const { workspace: other } = await open('other');
  const file = 'global/conflict.md';
  await save(other, { [file]: 'base' });
  await other.publish();
  const { workspace } = await open('mine');
  await writeFile(join(workspace.root, file), 'refusal');

  await workspace.commitCaptured(
    (await workspace.capture())!,
    'refused',
    undefined,
    true,
  );

  const tip = await workspace.revision();
  await save(other, { [file]: 'upstream' });
  await other.publish();
  await save(workspace, { 'global/later.md': 'later' }, 'later writer');
  await expectConflict(workspace);
  await settleMemory(workspace);
  assert.deepEqual(await pendingMemoryArchives(workspace), [tip]);
  assert.equal(await memory.read(tip, file), 'refusal');
  assert.equal(await memory.read(main, file), 'upstream');
  assert.equal(await memory.read(main, 'global/later.md'), 'later');

  assert.equal(
    await git(memory.root, 'log', '-1', '--format=%s', main),
    'later writer\n',
  );

  await assertSettled(workspace);
});

test('a refused conflict retries preservation against the new accepted head', async () => {
  const { memory, open, hook } = await fixture();
  const { workspace: other } = await open('other');
  const { workspace: mine } = await open('mine');
  const path = 'global/n.md';
  await writeFile(join(mine.root, path), 'mine');

  await mine.commitCaptured(
    (await mine.capture())!,
    'refused',
    undefined,
    true,
  );

  const tip = await mine.revision();
  await save(other, { [path]: 'first' });
  await other.publish();
  const shown = await expectConflict(mine);
  assert.equal(shown.identity, await memory.resolve(main));
  await save(other, { [path]: 'second' });

  hook.current = async (command, run) => {
    if (command.join(' ') === 'update-ref --stdin') {
      hook.current = passThrough;
      await other.publish();
    }

    return run();
  };

  await settleMemory(mine);
  assert.deepEqual(await pendingMemoryArchives(mine), [tip]);
  assert.equal(await memory.read(tip, path), 'mine');
  assert.equal(await memory.read(main, path), 'second');
  await assertSettled(mine);
});

test('a refusal retry resumes after the last atomic publication', async () => {
  const { memory, hook, open } = await fixture();
  const { workspace: mine } = await open('mine');
  const { workspace: other } = await open('other');
  await writeFile(join(mine.root, 'global/one.md'), 'one');

  await mine.commitCaptured(
    (await mine.capture())!,
    'first refusal',
    undefined,
    true,
  );

  const first = await mine.revision();
  await save(mine, { 'global/two.md': 'two' }, 'later edit');
  await save(other, { 'global/three.md': 'three' });
  await other.publish();
  const challenger = await open('challenger');
  await save(challenger.workspace, { 'global/four.md': 'four' });
  let attempts = 0;

  hook.current = async (args, run, options) => {
    if (args.join(' ') !== 'update-ref --stdin' || options.cwd !== mine.root)
      return run();

    if (++attempts === 1) await challenger.workspace.publish();

    const result = await run();

    if (result.code === 0) {
      hook.current = passThrough;

      throw new Error('stopped after updating refs');
    }

    return result;
  };

  await assert.rejects(mine.publish(), /stopped after updating refs/);
  assert.equal(attempts, 2);
  assert.equal(await mine.refusalBase(), first);
  assert.equal(await memory.read(main, 'global/one.md'), 'one');
  await assert.rejects(memory.read(main, 'global/two.md'));
  assert.equal(await mine.publish(), 'published');

  for (const name of ['one', 'two', 'three', 'four'])
    assert.equal(await memory.read(main, `global/${name}.md`), name);

  assert.equal(
    await git(memory.root, 'log', '-2', '--format=%s', main),
    'later edit\nfirst refusal\n',
  );
});

test('alignment resumes if the checkout reached main before the refusal ref was cleared', async () => {
  const { open, begin, project, hook, memory } = await fixture();
  const { workspace } = await open('mine');
  const other = await open('other');
  await writeFile(join(workspace.root, 'global/ours.md'), 'ours');

  await workspace.commitCaptured(
    (await workspace.capture())!,
    'ours',
    undefined,
    true,
  );

  await save(other.workspace, { 'global/theirs.md': 'theirs' });
  await other.workspace.publish();
  await workspace.publish();

  hook.current = async (args, run) => {
    if (args[0] === 'update-ref' && args[1] === '-d') {
      hook.current = passThrough;

      throw new Error('stopped during alignment');
    }

    return run();
  };

  await assert.rejects(
    workspace.alignSettledRefusal(),
    /stopped during alignment/,
  );

  assert.equal(await workspace.revision(), await memory.resolve(main));
  assert.ok(await workspace.refusalBase());
  await begin(workspace, project);
  assert.equal(await workspace.refusalBase(), undefined);
  assert.equal(await memory.read(main, 'global/ours.md'), 'ours');
  assert.equal(await memory.read(main, 'global/theirs.md'), 'theirs');
});

test('a refusal sequence resumes after archiving its first conflicted save', async () => {
  const { memory, open, hook } = await fixture();
  const { workspace: other } = await open('other');

  const first = 'global/first.md',
    second = 'global/second.md';

  await save(other, { [first]: 'first base', [second]: 'second base' });
  await other.publish();
  const { workspace } = await open('mine');
  await writeFile(join(workspace.root, first), 'refused first');

  await workspace.commitCaptured(
    (await workspace.capture())!,
    'first refusal',
    undefined,
    true,
  );

  const firstTip = await workspace.revision();
  await save(workspace, { [second]: 'accepted second' }, 'later acceptance');
  await save(other, { [first]: 'first upstream', [second]: 'second upstream' });
  await other.publish();
  const secondTip = await workspace.revision();

  hook.current = async (args, run, { cwd }) => {
    const result = await run();

    if (
      cwd === workspace.root &&
      args.join(' ') === 'update-ref --stdin' &&
      result.code === 0
    ) {
      hook.current = passThrough;

      throw new Error('stopped after archiving the first save');
    }

    return result;
  };

  await assert.rejects(settleMemory(workspace), /stopped after archiving/);
  assert.equal(await workspace.refusalBase(), firstTip);
  assert.deepEqual(await pendingMemoryArchives(workspace), [firstTip]);
  assert.equal(await memory.read(firstTip, first), 'refused first');
  await settleMemory(workspace);

  assert.deepEqual(
    (await pendingMemoryArchives(workspace)).sort(),
    [firstTip, secondTip].sort(),
  );

  assert.equal(await memory.read(firstTip, first), 'refused first');
  assert.equal(await memory.read(secondTip, second), 'accepted second');
  assert.equal(await memory.read(main, first), 'first upstream');
  assert.equal(await memory.read(main, second), 'second upstream');
  await assertSettled(workspace);
});

test('a failed dirty check after publication cannot classify the checkout as clean', async () => {
  const { memory, open, hook } = await fixture();
  const { workspace } = await open('mine');
  await writeFile(join(workspace.root, 'global/refused.md'), 'accepted');

  await workspace.commitCaptured(
    (await workspace.capture())!,
    'refusal',
    undefined,
    true,
  );

  let updated = false;

  hook.current = async (args, run) => {
    if (updated && args.includes('status')) {
      hook.current = passThrough;

      throw new Error('status unavailable');
    }

    const result = await run();

    if (args.join(' ') === 'update-ref --stdin') {
      updated = true;
      await writeFile(join(workspace.root, 'global/late.md'), 'late');
    }

    return result;
  };

  await assert.rejects(settleMemory(workspace), /status unavailable/);
  assert.equal(await memory.read(main, 'global/refused.md'), 'accepted');
  await settleMemory(workspace);

  assert.equal(
    await readFile(
      join(await onlyArchivedWorktree(workspace), 'global/late.md'),
      'utf8',
    ),
    'late',
  );

  await assert.rejects(memory.read(main, 'global/late.md'));
  await assertSettled(workspace);
});

const agentSave =
  'chore(memory): save codex notes\n\nconversation: mine\nturn: t1';

const saveOther = (
  workspace: Workspace,
  files: Record<string, string | null>,
) => save(workspace, files, agentSave.replace('mine', 'other'));

const notePath = 'global/note.md';

test('a rejected catch-up archives the commit without retrying at settlement', async () => {
  const { memory, open, project } = await fixture();
  const { workspace: other } = await open('other');
  const { workspace: mine } = await open('mine');
  await saveOther(other, { [notePath]: 'published\n' });
  await other.publish();
  await save(mine, { [notePath]: 'local\n' }, agentSave);
  const head = await mine.revision();
  const accepted = await memory.resolve(main);
  let calls = 0;

  memory.reconcile = async () => {
    calls++;

    return undefined;
  };

  await assert.rejects(
    mine.begin(
      await memory.scopePaths(project),
      undefined,
      [],
      memory.reconcile,
    ),
    /conflict/,
  );

  await settleMemory(mine);

  assert.equal(
    (await git(await onlyArchivedWorktree(mine), 'rev-parse', 'HEAD')).trim(),
    head,
  );

  assert.equal(await memory.read(head, notePath), 'local\n');
  assert.equal(await memory.resolve(main), accepted);
  await assertSettled(mine);
  assert.equal(calls, 1);
});

test('closing cancels an in-flight reconciliation and rejects a late reply', async () => {
  const { memory, open } = await fixture();
  const { workspace: other } = await open('other');
  const { workspace: mine } = await open('mine');
  await saveOther(other, { [notePath]: 'published' });
  await other.publish();
  await save(mine, { [notePath]: 'local' }, agentSave);
  let seen: AbortSignal | undefined;

  memory.reconcile = async (_parts, signal) => {
    seen = signal;
    mine.closing.abort();

    return ['late result'];
  };

  await settleMemory(mine);
  assert.equal(seen?.aborted, true);
  assert.equal(await memory.read(main, notePath), 'published');

  assert.equal(
    await readFile(join(await onlyArchivedWorktree(mine), notePath), 'utf8'),
    'local',
  );

  await assertSettled(mine);
});

test('the index passage omits a line removed on both sides of a rewrite', async () => {
  const { memory, open } = await fixture();
  const { workspace: other } = await open('other');
  await saveOther(other, { [index]: indexOf('A', 'B', 'C') });
  await other.publish();
  const { workspace: mine } = await open('mine');
  await saveOther(other, { [index]: indexOf('Accepted A', 'B') });
  await other.publish();
  await save(mine, { [index]: indexOf('Mine') }, agentSave);

  memory.reconcile = async ([part]) => {
    assert.equal(part?.base, '- A\n- B\n- C\n');
    assert.equal(part?.accepted, '- Accepted A\n- B\n');
    assert.equal(part?.mine, '- Mine\n');

    return ['- Combined'];
  };

  await settleMemory(mine);
  assert.deepEqual(await pendingMemoryArchives(mine), []);
  await assertSettled(mine);
  assert.equal(await memory.read(main, index), indexOf('Combined'));
});

for (const retry of ['accepted', 'rejected'])
  test(`catch-up retries the original edit after main moves and the retry is ${retry}`, async () => {
    const { memory, open, project } = await fixture();
    const { workspace: other } = await open('other');
    const { workspace: mine } = await open('mine');
    await saveOther(other, { [notePath]: 'first\n' });
    await other.publish();
    await save(mine, { [notePath]: 'local\n' }, agentSave);
    const head = await mine.revision();
    const inputs: string[][] = [];

    memory.reconcile = async ([part]) => {
      inputs.push([part!.accepted, part!.mine]);

      if (inputs.length === 1) {
        await saveOther(other, { [notePath]: 'second\n' });
        await other.publish();
      } else if (retry === 'rejected') return undefined;

      return [part!.accepted.trim() + ' and local'];
    };

    const setup = mine.begin(
      await memory.scopePaths(project),
      undefined,
      [],
      memory.reconcile,
    );

    if (retry === 'rejected') {
      await assert.rejects(setup, /conflict/);
      await settleMemory(mine);

      assert.equal(
        (
          await git(await onlyArchivedWorktree(mine), 'rev-parse', 'HEAD')
        ).trim(),
        head,
      );

      assert.equal(await memory.read(head, notePath), 'local\n');
      assert.equal(await memory.read(main, notePath), 'second\n');
      await assertSettled(mine);
    } else {
      assert.equal((await setup).revision, await memory.resolve(main));
      assert.equal(await memory.read(main, notePath), 'second and local\n');
    }

    assert.deepEqual(inputs, [
      ['first\n', 'local\n'],
      ['second\n', 'local\n'],
    ]);
  });

test('a refused turn reconciles from its saved tree without overwriting a later writer', async () => {
  const { memory, open } = await fixture();
  const { workspace: other } = await open('other');
  await saveOther(other, { [notePath]: 'a\r\nb\r\nc\r\nend\r\n' });
  await other.publish();
  const { workspace: mine } = await open('mine');
  const file = join(mine.root, notePath);
  await writeFile(file, 'a\r\nend\r\n');

  await mine.commitCaptured(
    (await mine.capture())!,
    agentSave,
    undefined,
    true,
  );

  await saveOther(other, { [notePath]: 'c\r\nend\r\n' });
  await other.publish();

  memory.reconcile = async (parts) => {
    assert.equal(parts[0]?.base, 'a\r\nb\r\nc\r\n');
    await writeFile(file, 'later');

    return [''];
  };

  await settleMemory(mine);
  assert.equal(await memory.read(main, notePath), 'end\r\n');
  assert.equal(await readFile(file, 'utf8'), 'end\r\n');

  assert.equal(
    await readFile(join(await onlyArchivedWorktree(mine), notePath), 'utf8'),
    'later',
  );

  await assertSettled(mine);
});

test('a refused conflict archives its original note and index when the model is unavailable', async () => {
  const { memory, open } = await fixture();
  const { workspace: other } = await open('other');
  await saveOther(other, { [index]: indexOf('one', 'two', 'three') });
  await other.publish();
  const { workspace: mine } = await open('mine');
  await writeFile(join(mine.root, index), indexOf('one', 'three'));
  await writeFile(join(mine.root, notePath), 'mine\n');

  await mine.commitCaptured(
    (await mine.capture())!,
    agentSave,
    undefined,
    true,
  );

  await saveOther(other, {
    [index]: indexOf('one', 'three by theirs'),
    [notePath]: 'other\n',
  });

  await other.publish();
  const before = await memory.resolve(main);
  let calls = 0;

  memory.reconcile = async () => {
    calls++;

    throw new Error('unavailable');
  };

  const tip = await mine.revision();
  await settleMemory(mine);
  assert.deepEqual(await pendingMemoryArchives(mine), [tip]);
  assert.equal(calls, 1);
  assert.equal(await memory.resolve(main), before);
  assert.equal(await memory.read(tip, notePath), 'mine\n');
  assert.equal(await memory.read(tip, index), indexOf('one', 'three'));

  assert.equal(
    await memory.read(main, index),
    indexOf('one', 'three by theirs'),
  );

  await assertSettled(mine);
});
