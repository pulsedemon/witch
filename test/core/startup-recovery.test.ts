import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, writeFile, readFile, rm, stat, utimes } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'vitest';
import {
  memoryArchiveNotices,
  settleMemory,
} from '../../src/core/memory-settlement.js';
import { pendingMemoryArchives } from '../../src/memory/recovery-archive.js';
import { recoverConversations } from '../../src/core/startup-recovery.js';
import { runGit } from '../../src/memory/memory.js';
import { identifyProcess } from '../../src/persistence/process.js';
import { recordPath } from '../../src/persistence/store.js';
import { record } from '../fixtures/store.js';
import { passThrough } from '../fixtures/git.js';
import {
  activity,
  fixture,
  readRecord,
  stranded,
} from '../fixtures/coordinator.js';
import { onlyMemoryArchive } from '../fixtures/coordinator-memory.js';

test('the launch sweep preserves draft recency and leaves clean records untouched', async () => {
  const f = await fixture();
  await f.coordinator.close();
  const draft = await f.store.create(record('draft', f.project));
  draft.record.draft = 'Older draft';
  draft.record.activity = activity();
  await draft.save(draft.record);
  await draft.close();
  await f.workspace('draft').ensureWorktree();
  const file = recordPath(draft.directory);
  await utimes(file, 100, 100);
  const queued = await f.store.create(record('queued', f.project));
  queued.record.queue = ['Newer prompt'];
  await queued.save(queued.record);
  await queued.close();
  await f.workspace('queued').ensureWorktree();
  const clean = recordPath(queued.directory);
  await utimes(clean, 200, 200);
  const before = await stat(clean);

  assert.equal(
    await recoverConversations(
      f.store,
      f.memory,
      await f.store.records(),
      undefined,
    ),
    undefined,
  );

  const listed = await f.store.conversations(f.project);
  assert.equal(listed[0]!.id, 'queued');
  assert.equal((await readRecord(f.root, 'draft')).activity, undefined);
  assert.equal((await stat(file)).mtimeMs, 100000);
  assert.equal((await stat(clean)).ino, before.ino);
  assert.equal((await stat(clean)).mtimeMs, before.mtimeMs);
});

test('crash cleanup keeps an older queue behind a draft saved in the same millisecond', async () => {
  const f = await fixture();
  await f.coordinator.close();
  const queued = await f.store.create(record('older', f.project));
  queued.record.queue = ['Queued'];
  queued.record.activity = activity();
  const child = spawn(process.execPath, ['-e', 'process.stdin.resume()']);
  const exited = once(child, 'exit');

  try {
    queued.record.process = await identifyProcess(child.pid!);
    assert.ok(queued.record.process);
  } finally {
    child.stdin.end();
    await exited;
  }

  await queued.save(queued.record);
  await queued.close();
  await f.workspace('older').ensureWorktree();
  const file = recordPath(queued.directory);
  await utimes(file, 1.0007, 1.0007);
  const before = (await stat(file)).mtimeMs;
  const draft = await f.store.create(record('newer', f.project));
  draft.record.draft = 'Draft';
  await draft.save(draft.record);
  await draft.close();
  await utimes(recordPath(draft.directory), 1.0008, 1.0008);
  assert.ok(before < (await stat(recordPath(draft.directory))).mtimeMs);

  assert.equal(
    await recoverConversations(
      f.store,
      f.memory,
      await f.store.records(),
      undefined,
    ),
    undefined,
  );

  const recovered = await readRecord(f.root, 'older');
  assert.equal(recovered.process, undefined);
  assert.equal(recovered.activity, undefined);
  assert.deepEqual(recovered.queue, ['Queued']);
  assert.equal((await stat(file)).mtimeMs, before);
  const reopened = await f.reopen();

  try {
    assert.equal(reopened.snapshot.conversation!.id, 'newer');
  } finally {
    await reopened.close();
  }
});

test('the launch sweep archives inactive drafts even when a project directory is gone', async () => {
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

    return dirty.memory;
  };

  const hidden = await unfinished(blocked);
  const seen = await unfinished(context.project);
  await rm(blocked, { recursive: true });

  const report =
    (await recoverConversations(
      store,
      memory,
      await store.records(),
      undefined,
    )) ?? '';

  assert.equal(report, '');

  for (const workspace of [hidden, seen]) {
    assert.equal(
      await readFile(
        join(await onlyMemoryArchive(workspace), 'global/left.md'),
        'utf8',
      ),
      'Left.',
    );

    assert.equal(await workspace.isDirty(), false);
  }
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

test('startup archives dirty notes with an empty refusal tree without publishing them', async () => {
  const f = await fixture();
  await f.coordinator.close();
  const owner = await stranded(f, {});
  owner.files.record.notesRun = { id: 'refused', agent: 'a', refusalTree: '' };
  await owner.files.save(owner.files.record);
  await owner.files.close();
  const note = 'global/left.md';
  await writeFile(join(owner.memory.root, note), 'pending note');
  assert.deepEqual(await f.memory.unpublished(), []);
  const accepted = await f.memory.resolve('main');

  assert.equal(
    await recoverConversations(
      f.store,
      f.memory,
      await f.store.records(),
      undefined,
    ),
    undefined,
  );

  assert.equal(
    await readFile(join(await onlyMemoryArchive(owner.memory), note), 'utf8'),
    'pending note',
  );

  const session = await f.reopen();

  try {
    assert.equal(session.snapshot.conversation!.id, owner.id);
    assert.equal(session.snapshot.phase, 'idle');
    assert.equal(await f.memory.resolve('main'), accepted);

    assert.ok(
      session.snapshot.items.some(({ text }) =>
        text?.startsWith('Memory archive ' + owner.id),
      ),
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

  assert.equal(
    await recoverConversations(
      f.store,
      f.memory,
      await f.store.records(),
      undefined,
    ),
    undefined,
  );

  assert.equal(
    await readFile(
      join(await onlyMemoryArchive(workspace), 'global/pending.md'),
      'utf8',
    ),
    'pending',
  );

  await assert.rejects(readFile(pending), { code: 'ENOENT' });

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

test('an unpublished branch whose state cannot be read is reported once, as unreadable', async () => {
  const f = await fixture();
  await f.coordinator.close();
  const broken = await stranded(f, { 'global/broken.md': 'broken' });
  await broken.files.close();
  await writeFile(join(broken.files.directory, 'state.json'), '{');
  const scan = await f.store.records();

  const report =
    (await recoverConversations(f.store, f.memory, scan, undefined)) ?? '';

  assert.equal(report.split("state.json can't be read").length - 1, 1);

  assert.doesNotMatch(
    report,
    new RegExp(`${broken.id} has unpublished memory`),
  );
});

test('two launchers post a pending notice once under the source claim', async () => {
  const f = await fixture();
  await f.coordinator.close();
  const { files, memory } = await stranded(f, {});
  await writeFile(join(memory.root, 'global/draft.md'), 'unfinished');
  await settleMemory(memory);
  const posted: string[] = [];

  const launcher = () =>
    memoryArchiveNotices(
      (text) => posted.push(text),
      () => false,
    );

  const first = launcher();
  const second = launcher();

  try {
    await first(memory, f.store);
    assert.deepEqual(posted, []);
  } finally {
    await files.close();
  }

  const listing: unknown[] = [];

  f.hook.current = async (command, run) => {
    if (command[0] === 'for-each-ref')
      listing.push([
        await f.store.isOpen(memory.id),
        await f.store.openSessions(),
      ]);

    return run();
  };

  await Promise.all([first(memory, f.store), second(memory, f.store)]);
  f.hook.current = passThrough;
  // the claim a launcher lists the archives under opens no session. the second lists too when the first has closed by its claim
  assert.notEqual(listing.length, 0);

  for (const observed of listing) assert.deepEqual(observed, [true, []]);

  assert.equal(posted.length, 1);
  assert.match(posted[0]!, /kept locally/);
  assert.deepEqual(await pendingMemoryArchives(memory), []);
});
