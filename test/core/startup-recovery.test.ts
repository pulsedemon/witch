import assert from 'node:assert/strict';
import { mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'vitest';
import { recoverConversations } from '../../src/core/startup-recovery.js';
import { runGit } from '../../src/memory/memory.js';
import { passThrough } from '../fixtures/git.js';
import { activity, fixture, stranded } from '../fixtures/coordinator.js';
import { unreadable } from '../fixtures/unreadable.js';

test('the launch sweep says when it cannot look at a directory and still reports the other conversations', async (t) => {
  const context = await fixture();
  const { root, memory, store } = context;
  await context.coordinator.close();
  const blocked = join(root, 'blocked');
  await mkdir(blocked);

  const unfinished = async (cwd: string) => {
    const dirty = await stranded(context, {}, cwd);
    dirty.files.record.activity = activity();
    await dirty.files.save(dirty.files.record);
    await dirty.files.close();
    await writeFile(join(dirty.memory.root, 'global', 'left.md'), 'Left.');

    return dirty.id;
  };

  const hidden = await unfinished(blocked);
  const seen = await unfinished(context.project);
  unreadable(t, blocked);

  const report =
    (await recoverConversations(
      store,
      memory,
      await store.records(),
      undefined,
    )) ?? '';

  assert.match(
    report,
    new RegExp(
      `Title ${hidden} in .*blocked \\(can't be checked: EACCES: permission denied, stat '.*blocked'\\): unfinished memory changes`,
    ),
  );

  assert.match(
    report,
    new RegExp(`Title ${seen} in [^(\n]*: unfinished memory changes`),
  );
});

test('a terminated branch lookup preserves the pending activity during startup', async () => {
  const f = await fixture();
  await f.coordinator.close();
  const pending = await stranded(f, {});
  const original = activity();
  pending.files.record.activity = original;
  await pending.files.save(pending.files.record);
  await pending.files.close();
  await writeFile(join(pending.memory.root, 'global/left.md'), 'pending');

  f.hook.current = async (command, run, options) => {
    if (
      command[0] !== 'rev-parse' ||
      !command.includes(`refs/heads/conversations/${pending.id}`)
    )
      return run();

    f.hook.current = passThrough;

    return runGit(
      ['-c', 'alias.stop-test=!kill -TERM "$PPID"; exit 0', 'stop-test'],
      options,
    );
  };

  assert.match(
    (await recoverConversations(
      f.store,
      f.memory,
      await f.store.records(),
      undefined,
    ))!,
    /Git terminated by SIGTERM/,
  );

  const reopened = await f.store.claim(pending.id);

  try {
    assert.deepEqual(reopened.record.activity, original);
  } finally {
    await reopened.close();
  }

  assert.equal(
    await readFile(join(pending.memory.root, 'global/left.md'), 'utf8'),
    'pending',
  );
});

test('startup reports dirty notes with an empty refusal tree and accept attributes them to manual recovery', async () => {
  const f = await fixture();
  await f.coordinator.close();
  const owner = await stranded(f, {});
  owner.files.record.notesRun = { id: 'refused', agent: 'a', refusalTree: '' };
  await owner.files.save(owner.files.record);
  await owner.files.close();
  const note = 'global/left.md';
  await writeFile(join(owner.memory.root, note), 'pending note');
  assert.deepEqual(await f.memory.unpublished(), []);

  assert.match(
    (await recoverConversations(
      f.store,
      f.memory,
      await f.store.records(),
      undefined,
    )) ?? '',
    /unfinished memory changes/,
  );

  const session = await f.reopen();

  try {
    assert.equal(session.snapshot.conversation!.id, owner.id);
    assert.equal(session.snapshot.phase, 'recovery');
    await session.recoverMemory('accept');
    assert.equal(await f.memory.read('main', note), 'pending note');

    assert.match(
      await f.memory.git(f.memory.root, ['log', '-1', '--format=%B', 'main']),
      /conversation: manual\nturn: manual/,
    );
  } finally {
    await session.close();
  }
});

test('startup retains pending edits and aligns the checkout after refusal publication', async () => {
  const f = await fixture();
  await f.coordinator.close();
  const owner = await stranded(f, {});
  const workspace = owner.memory;
  await writeFile(join(workspace.root, 'global/refused.md'), 'refused');
  const captured = (await workspace.capture())!;

  owner.files.record.notesRun = {
    id: 'stale',
    agent: 'a',
    refusalTree: captured.tree,
  };

  await owner.files.save(owner.files.record);
  await owner.files.close();
  await workspace.commitCaptured(captured, 'refusal', undefined, true);
  const other = await stranded(f, { 'global/independent.md': 'independent' });
  await other.memory.publish();
  await other.files.close();
  const pending = join(workspace.root, 'global/pending.md');
  await writeFile(pending, 'pending');

  assert.match(
    (await recoverConversations(
      f.store,
      f.memory,
      await f.store.records(),
      undefined,
    ))!,
    /unfinished memory changes/,
  );

  assert.equal(await readFile(pending, 'utf8'), 'pending');
  await rm(pending);

  assert.equal(
    await recoverConversations(
      f.store,
      f.memory,
      await f.store.records(),
      undefined,
    ),
    undefined,
  );

  assert.equal(await workspace.revision(), await f.memory.resolve('main'));
  assert.equal(await workspace.refusalBase(), undefined);

  assert.equal(
    (await f.store.records()).records.find((record) => record.id === owner.id)!
      .notesRun,
    undefined,
  );

  assert.equal(
    await readFile(join(workspace.root, 'global/independent.md'), 'utf8'),
    'independent',
  );

  assert.equal(await f.memory.read('main', 'global/refused.md'), 'refused');
});

test('an unpublished branch whose state was written after the scan is not reported as stateless, and one without state is', async () => {
  const f = await fixture();
  await f.coordinator.close();
  const scan = await f.store.records();
  const late = await stranded(f, { 'global/late.md': 'late' });
  await late.files.close();
  const orphan = await stranded(f, { 'global/orphan.md': 'orphan' });
  await orphan.files.close();
  await rm(join(orphan.files.directory, 'state.json'));

  const report =
    (await recoverConversations(f.store, f.memory, scan, undefined)) ?? '';

  assert.doesNotMatch(report, new RegExp(`${late.id} has unpublished memory`));
  assert.match(report, new RegExp(`${orphan.id} has unpublished memory`));
});
