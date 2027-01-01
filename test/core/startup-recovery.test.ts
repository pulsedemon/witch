import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, writeFile, readFile, rm, stat, utimes } from 'node:fs/promises';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { test, vi } from 'vitest';
import {
  memoryArchiveNotices,
  settleMemory,
} from '../../src/core/memory-settlement.js';
import { pendingMemoryArchives } from '../../src/memory/recovery-archive.js';
import { SessionCoordination } from '../../src/core/coordination/coordination.js';
import { Coordinator } from '../../src/core/coordinator.js';
import { settled, within } from '../fixtures/within.js';
import {
  recoverConversations,
  recoverClosed,
} from '../../src/core/startup-recovery.js';
import { runGit } from '../../src/memory/memory.js';
import { identifyProcess } from '../../src/persistence/process.js';
import { recordPath, type StateStore } from '../../src/persistence/store.js';
import { record } from '../fixtures/store.js';
import { passThrough, type GitHook } from '../fixtures/git.js';
import {
  activity,
  fixture,
  readRecord,
  stranded,
} from '../fixtures/coordinator.js';
import { onlyMemoryArchive } from '../fixtures/coordinator-memory.js';

async function sweep(
  { store, memory }: Awaited<ReturnType<typeof fixture>>,
  scan?: Awaited<ReturnType<typeof store.records>>,
) {
  const { report, remaining } = await recoverConversations(
    store,
    memory,
    scan ?? (await store.records()),
    undefined,
  );

  const closed = () => false;
  const notice = (text: string) => assert.fail(text);

  await recoverClosed(
    {
      store,
      memory,
      remaining,
      notice,
      showArchives: memoryArchiveNotices(notice, closed),
    },
    { closed, opened: () => false, opening: () => undefined },
  ).finished;

  return report;
}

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
  assert.equal(await sweep(f), undefined);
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
  assert.equal(await sweep(f), undefined);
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
  const { root } = context;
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
  const report = (await sweep(context)) ?? '';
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

  assert.match((await sweep(f))!, /Git terminated by SIGTERM/);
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
  assert.equal(await sweep(f), undefined);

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
  assert.equal(await sweep(f), undefined);

  assert.equal(
    await readFile(
      join(await onlyMemoryArchive(workspace), 'global/pending.md'),
      'utf8',
    ),
    'pending',
  );

  await assert.rejects(readFile(pending), { code: 'ENOENT' });
  assert.equal(await sweep(f), undefined);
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
  const report = (await sweep(f, scan)) ?? '';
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
  const report = (await sweep(f, scan)) ?? '';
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

async function launchFixture(coordinated = false) {
  const f = await fixture();
  const source = f.workspace();
  await f.coordinator.close();

  const launch = new Coordinator(
    f.store,
    f.memory,
    [{ adapter: f.a, executable: 'a' }],
    undefined,
    undefined,
    coordinated
      ? await SessionCoordination.open(
          f.store,
          f.memory,
          join(f.root, 'control'),
          () => 'witch',
        )
      : undefined,
  );

  return { ...f, source, launch };
}

/** runs `probing` as recovery's read-only check of a worktree starts. */
function onProbe(hook: { current: GitHook }, probing: () => unknown) {
  hook.current = async (_, run, { env }) => {
    if (env?.GIT_OPTIONAL_LOCKS === '0') await probing();

    return run();
  };
}

/** holds recovery's claims on `id` until `release`; `order` logs when each ends. */
function holdRecovery(store: StateStore, id: string) {
  const claim = store.claim.bind(store);
  const claimed = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const order: string[] = [];

  vi.spyOn(store, 'claim').mockImplementation(async (target, mode) => {
    const files = await claim(target, mode);

    if (target === id && mode === 'recovery') {
      claimed.resolve();
      await release.promise;
      const close = files.close.bind(files);

      files.close = async () => {
        await close();
        order.push('released');
      };
    }

    return files;
  });

  return { claimed: claimed.promise, release: release.resolve, order };
}

test('a launch reaches idle before checking a settled worktree and never claims it', async () => {
  const { launch, source, store, project, hook, memory } =
    await launchFixture();

  const claim = vi.spyOn(store, 'claim');
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const git = vi.spyOn(memory, 'run');

  hook.current = async (command, run, { cwd }) => {
    if (cwd === source.root && command[0] === 'status') {
      entered.resolve();
      await release.promise;
    }

    return run();
  };

  try {
    const initialized = launch.initialize(project);
    await within(entered.promise, 'settled worktree probe');
    assert.equal(launch.snapshot.phase, 'idle');
    await within(initialized, 'launch beside a held probe');
    release.resolve();
    await launch['recovery']?.finished;

    const probes = git.mock.calls.filter(
      ([cwd, args]) => cwd === source.root && args.includes('status'),
    );

    assert.equal(probes.length, 1);
    const [, args, options] = probes[0]!;
    assert.ok(args.includes('core.fsmonitor=false'));
    assert.equal(options?.env?.GIT_OPTIONAL_LOCKS, '0');
    assert.ok(!claim.mock.calls.some(([id]) => id === source.id));
  } finally {
    release.resolve();
    await launch.close();
  }
});

test('a failed open still archives an unmarked draft and leaves its notice pending', async () => {
  const { launch, source, store, project } = await launchFixture();
  const held = await store.create(record('held', project));
  await writeFile(join(source.root, 'global/draft.md'), 'preserve');

  try {
    await assert.rejects(
      launch.initialize(project, { conversation: 'held' }),
      /open in another Witch/,
    );

    await launch['recovery']?.finished;
    const archive = await onlyMemoryArchive(source);

    assert.equal(
      await readFile(join(archive, 'global/draft.md'), 'utf8'),
      'preserve',
    );

    assert.equal((await pendingMemoryArchives(source)).length, 1);
    assert.match(launch.snapshot.error ?? '', /open in another Witch/);
  } finally {
    await held.close();
    await launch.close();
  }
});

test('a switch during draft recovery displays the archive once on the destination', async () => {
  const { launch, source, store, project } = await launchFixture();
  await writeFile(join(source.root, 'global/draft.md'), 'preserve');
  await (await store.create(record('destination', project))).close();
  const claim = store.claim.bind(store);
  const claimed = Promise.withResolvers<void>();
  const switching = Promise.withResolvers<void>();
  const recovered = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();

  vi.spyOn(store, 'claim').mockImplementation(async (id, mode) => {
    if (id === 'destination') {
      switching.resolve();
      await resume.promise;
    }

    const files = await claim(id, mode);

    if (id === source.id) {
      claimed.resolve();
      await switching.promise;
      const close = files.close.bind(files);

      files.close = async () => {
        await close();
        recovered.resolve();
      };
    }

    return files;
  });

  try {
    await launch.initialize(project);
    // recovery starts no claim once the switch begins
    await within(claimed.promise, 'draft claim');
    const selected = launch.selectConversation('destination');
    await within(recovered.promise, 'draft recovery during switch');
    const [id] = await pendingMemoryArchives(source);
    assert.ok(id);
    resume.resolve();
    await selected;
    await launch['recovery']?.finished;
    assert.equal(launch.snapshot.conversation?.id, 'destination');

    assert.equal(
      launch.snapshot.items.filter(({ text }) =>
        text?.startsWith(`Memory archive ${source.id}/${id} `),
      ).length,
      1,
    );

    assert.deepEqual(await pendingMemoryArchives(source), []);
  } finally {
    switching.resolve();
    resume.resolve();
    await launch.close();
  }
});

test('shutdown joins a claimed draft recovery without announcing the archive', async () => {
  const { launch, source, store, project } = await launchFixture();
  await writeFile(join(source.root, 'global/draft.md'), 'preserve');
  const { claimed, release, order } = holdRecovery(store, source.id);

  try {
    await launch.initialize(project);
    await within(claimed, 'draft claim');
    const closing = launch.close().then(() => order.push('closed'));
    release();
    await closing;
    assert.deepEqual(order, ['released', 'closed']);
    assert.equal((await pendingMemoryArchives(source)).length, 1);

    assert.ok(
      !launch.snapshot.items.some(({ text }) =>
        text?.startsWith('Memory archive '),
      ),
    );
  } finally {
    release();
    await launch.close();
  }
});

for (const [beside, cause, fail] of [
  ['', '', () => {}],
  [
    ' after its own failure',
    'Close failed',
    ({ a }) => {
      a.failClose = true;
    },
  ],
  [
    ' after a queued write fails',
    'ledger unavailable',
    ({ launch }) =>
      vi
        .spyOn(launch.coordination!['writes'], 'last')
        .mockResolvedValue(new Error('ledger unavailable')),
  ],
  [
    ' after its store fails',
    'disk full',
    ({ launch }) => {
      launch['files']!['failure'] = new Error('disk full');
    },
  ],
] satisfies [
  string,
  string,
  (f: Awaited<ReturnType<typeof launchFixture>>) => unknown,
][])
  test(`shutdown releases both conversations, then reports the recovery that failed meanwhile${beside}`, async () => {
    const f = await launchFixture(true);
    const { launch, source, store, project, hook } = f;
    await writeFile(join(source.root, 'global/draft.md'), 'preserve');
    const { claimed, release } = holdRecovery(store, source.id);

    hook.current = (command, run) => {
      if (command[0] === 'worktree' && command[1] === 'lock')
        throw new Error('archive storage unavailable');

      return run();
    };

    try {
      await launch.initialize(project);
      await within(claimed, 'draft claim');
      const { id } = launch.snapshot.conversation!;
      fail(f);
      const closing = launch.close();
      release();

      await assert.rejects(closing, {
        message: `${cause && `${cause}\n\n`}Could not recover memory for New conversation (${source.id}) in ${project}: archive storage unavailable`,
      });

      for (const held of [source.id, id])
        await (await store.claim(held)).close();
    } finally {
      release();
      await launch.close();
    }
  });

test('selecting the conversation being recovered waits for its claim and shows its archive once', async () => {
  const { launch, source, store, project } = await launchFixture();
  await writeFile(join(source.root, 'global/draft.md'), 'preserve');
  const { claimed, release } = holdRecovery(store, source.id);

  try {
    await launch.initialize(project);
    await within(claimed, 'draft claim');
    const selected = launch.selectConversation(source.id);
    release();
    await selected;
    await launch['recovery']?.finished;
    assert.equal(launch.snapshot.conversation?.id, source.id);

    assert.equal(
      launch.snapshot.items.filter(({ text }) =>
        text?.startsWith(`Memory archive ${source.id}/`),
      ).length,
      1,
    );

    assert.deepEqual(await pendingMemoryArchives(source), []);
  } finally {
    release();
    await launch.close();
  }
});

test('selecting a conversation finishes while recovery still probes it', async () => {
  const { launch, source, project, hook } = await launchFixture();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();

  onProbe(hook, () => {
    entered.resolve();

    return release.promise;
  });

  try {
    await launch.initialize(project);
    await within(entered.promise, 'recovery probe');

    await within(
      launch.selectConversation(source.id),
      'selection beside a held probe',
    );

    assert.equal(launch.snapshot.conversation?.id, source.id);
  } finally {
    release.resolve();
    await launch.close();
  }
});

test('closing during a probe claims nothing and skips the remaining checks', async () => {
  const { source, store, memory, hook } = await launchFixture();
  await writeFile(join(source.root, 'global/draft.md'), 'preserve');
  const { records } = await store.records([source.id]);
  const claim = vi.spyOn(store, 'claim');
  let probes = 0;
  onProbe(hook, () => probes++);

  await recoverClosed(
    {
      store,
      memory,
      remaining: [...records, ...records],
      notice: (text) => assert.fail(text),
      showArchives: async () => undefined,
    },
    {
      closed: () => probes > 0,
      opened: () => true,
      opening: () => undefined,
    },
  ).finished;

  assert.equal(probes, 1);
  assert.equal(claim.mock.calls.length, 0);
});

test('recovery claims nothing while a conversation opens, even one that began during its probe', async () => {
  const { source, store, memory, hook } = await launchFixture();
  await writeFile(join(source.root, 'global/draft.md'), 'preserve');
  const claim = store.claim.bind(store);
  const met = Promise.withResolvers<void>();
  const opened = Promise.withResolvers<void>();
  let opening: Promise<void> | undefined;
  const overlaps: boolean[] = [];

  onProbe(hook, () => {
    opening = opened.promise;
  });

  vi.spyOn(store, 'claim').mockImplementation((...args) => {
    overlaps.push(!!opening);

    return claim(...args);
  });

  const { finished } = recoverClosed(
    {
      store,
      memory,
      remaining: (await store.records([source.id])).records,
      notice: (text) => assert.fail(text),
      showArchives: async () => undefined,
    },
    {
      closed: () => false,
      opened: () => true,
      opening: () => {
        if (opening) met.resolve();

        return opening;
      },
    },
  );

  await Promise.race([met.promise, finished]);
  opening = undefined;
  opened.resolve();
  assert.equal(await finished, undefined);
  assert.deepEqual(overlaps, [false]);
});

test('an opening waits for the claim that records its archive notice', async () => {
  const { source, store, memory } = await launchFixture();
  await writeFile(join(source.root, 'global/draft.md'), 'preserve');
  const showing = Promise.withResolvers<void>();
  const shown = Promise.withResolvers<undefined>();
  let attempts = 0;

  const recovery = recoverClosed(
    {
      store,
      memory,
      remaining: (await store.records([source.id])).records,
      notice: (text) => assert.fail(text),
      showArchives: async () => {
        if (!attempts++) return 'retry';

        showing.resolve();

        return shown.promise;
      },
    },
    { closed: () => false, opened: () => true, opening: () => undefined },
  );

  await within(showing.promise, 'archive notice');
  const released = settled(recovery.released(source.id));
  await setImmediate();
  assert.equal(released(), false);
  shown.resolve(undefined);
  await recovery.released(source.id);
  await recovery.finished;
});
