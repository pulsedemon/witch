import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, open, readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { test, vi } from 'vitest';
import { Coordinator } from '../../../src/core/coordinator.js';
import { main } from '../../../src/memory/names.js';
import { FixtureAgent, TurnGate } from '../../fixtures/agent.js';
import {
  activity,
  fixture,
  stranded,
  when,
} from '../../fixtures/coordinator.js';
import { exhaustion } from '../../fixtures/coordinator-exhaustion.js';
import { identity } from '../../fixtures/git.js';
import { within } from '../../fixtures/within.js';
import {
  assertMemoryBaseline,
  archivedWorktrees,
  onlyMemoryArchive,
  publishOutside,
} from '../../fixtures/coordinator-memory.js';

test('two coordinators in two directories run turns at once and both publish', async () => {
  const context = await fixture();
  const { root, store, memory } = context;
  const other = join(root, 'other');
  await mkdir(other);
  const agents = [context.a, new FixtureAgent('a')];
  const gates = agents.map((agent) => (agent.gate = new TurnGate()));

  const coordinators = [
    context.coordinator,
    new Coordinator(store, memory, [{ adapter: agents[1]!, executable: 'a' }]),
  ];

  try {
    await coordinators[1]!.initialize(other);

    const sends = coordinators.map((coordinator, index) =>
      coordinator.send(`remember:note-${index}`),
    );

    await within(
      Promise.all(gates.map((gate) => gate.entered)),
      5000,
      'both turns',
    );

    for (const coordinator of coordinators)
      assert.equal(coordinator.snapshot.phase, 'running');

    for (const gate of gates) gate.open();

    await Promise.all(sends);

    for (const [index, cwd] of [context.project, other].entries()) {
      const path = `${(await memory.scopePaths(cwd)).project}/notes.md`;
      assert.equal(await memory.read(main, path), `note-${index}`);

      assert.match(
        await memory.git(memory.root, [
          'log',
          '-1',
          '--format=%b',
          main,
          '--',
          path,
        ]),
        new RegExp(
          `conversation: ${coordinators[index]!.snapshot.conversation!.id}`,
        ),
      );
    }
  } finally {
    for (const gate of gates) gate.open();

    for (const coordinator of coordinators) await coordinator.close();
  }
});

test('a conflict between two coordinators archives the local batch and resumes on accepted memory', async () => {
  const context = await fixture();
  const { store, memory, project, notes } = context;
  const agents = [context.a, new FixtureAgent('a')];
  const gates = agents.map(() => new TurnGate());

  const coordinators = [
    context.coordinator,
    new Coordinator(store, memory, [{ adapter: agents[1]!, executable: 'a' }]),
  ];

  try {
    await coordinators[1]!.initialize(project);
    const note = await context.note();

    await publishOutside(context, {
      'global/MEMORY.md': 'Global preference 17.',
      [note]: 'Project preference 29.',
    });

    await Promise.all(
      coordinators.map((coordinator) => coordinator.send('Initial task')),
    );

    for (const [index, agent] of agents.entries()) agent.gate = gates[index];

    const sends = coordinators.map((coordinator, index) =>
      coordinator.send(`remember:text-${index}`),
    );

    await within(
      Promise.all(gates.map((gate) => gate.entered)),
      5000,
      'both turns',
    );

    const second = coordinators[1]!;
    const losing = context.workspace(second.snapshot.conversation!.id);

    for (const [path, text] of Object.entries({
      'global/MEMORY.md': 'Rejected global preference 71.',
      [note]: 'Rejected project preference 83.',
      'global/discarded.md': 'Rejected new note 109.',
    }))
      await writeFile(join(losing.root, path), text);

    gates[0]!.open();
    await sends[0];
    gates[1]!.open();
    await sends[1];
    const retained = await onlyMemoryArchive(losing);

    assert.equal(
      await readFile(join(retained, 'global/discarded.md'), 'utf8'),
      'Rejected new note 109.',
    );

    assert.equal(
      await readFile(join(retained, note), 'utf8'),
      'Rejected project preference 83.',
    );

    assert.equal(
      await memory.git(retained, ['show', 'HEAD:global/MEMORY.md']),
      'Rejected global preference 71.',
    );

    assert.equal(second.snapshot.phase, 'idle');
    assert.equal(await memory.read(main, await notes()), 'text-0');

    assert.equal(
      await context.workspace(second.snapshot.conversation!.id).revision(),
      await memory.resolve(main),
    );

    await assert.rejects(readFile(join(losing.root, 'global/discarded.md')), {
      code: 'ENOENT',
    });

    await second.send('Continue after archival');

    assert.equal(
      agents[1]!.inputs.filter(
        ({ prompt }) => prompt === 'Continue after archival',
      ).length,
      1,
    );

    const prompt = agents[1]!.inputs.at(-1)!.context!;
    assertMemoryBaseline(prompt);
    assert.match(prompt, /Global preference 17/);
    assert.match(prompt, /Project preference 29/);
    assert.doesNotMatch(prompt, /Rejected/);
  } finally {
    for (const gate of gates) gate.open();

    for (const coordinator of coordinators) await coordinator.close();
  }
});

test('a sweep failure after the claim is reported and releases the claim', async () => {
  const context = await fixture();
  const { root, store, memory } = context;
  await context.coordinator.close();
  const broken = await stranded(context, { 'global/x.md': 'X.' });
  broken.files.record.activity = activity();
  await broken.files.save(broken.files.record);
  await broken.files.close();
  await writeFile(join(broken.memory.root, '.git'), 'not a worktree\n');
  const fresh = join(root, 'fresh');
  await mkdir(fresh);

  const coordinator = new Coordinator(store, memory, [
    { adapter: context.a, executable: 'a' },
  ]);

  try {
    await coordinator.initialize(fresh);

    assert.match(
      coordinator.snapshot.error ?? '',
      new RegExp(`Title ${broken.id}`),
    );

    await (await store.claim(broken.id)).close();
  } finally {
    await coordinator.close();
  }
});

test('a switch target with a broken worktree leaves the current conversation untouched', async () => {
  const context = await fixture();
  const { coordinator, store, a } = context;

  try {
    await coordinator.send('Start');
    const current = coordinator.snapshot.conversation!.id;
    const target = await stranded(context, { 'global/x.md': 'X.' });
    await target.files.close();
    await writeFile(join(target.memory.root, '.git'), 'not a worktree\n');
    await assert.rejects(coordinator.selectConversation(target.id));
    assert.equal(coordinator.snapshot.conversation!.id, current);
    assert.equal(a.sessions.at(-1)!.session.closed, false);

    await assert.rejects(
      store.claim(current),
      /open in another Witch instance/,
    );
  } finally {
    await coordinator.close();
  }
});

test('opening a conversation archives the stopped rebase and preserves its unmerged index', async () => {
  const context = await fixture();
  const { coordinator } = context;

  try {
    const target = await stranded(context, { 'global/one.md': 'Mine.\n' });
    await target.files.close();
    await publishOutside(context, { 'global/one.md': 'Theirs.\n' });

    await promisify(execFile)('git', [...identity, 'rebase', main], {
      cwd: target.memory.root,
    }).catch(() => {});

    assert.equal(await target.memory.rebaseStopped(), true);

    const oldTip = await context.memory.resolve(
      'refs/heads/conversations/' + target.id,
    );

    const stopped = await target.memory.revision();

    const index = await context.memory.git(target.memory.root, [
      'ls-files',
      '--unmerged',
    ]);

    const edited = 'Written while rebase was stopped.';
    await writeFile(join(target.memory.root, 'global/one.md'), edited);
    await coordinator.selectConversation(target.id);
    assert.equal(await target.memory.rebaseStopped(), false);

    const [stoppedWorktree, originalWorktree] = await archivedWorktrees(
      target.memory,
    );

    const archives = [stoppedWorktree!, originalWorktree!];

    const indexes = await Promise.all(
      archives.map((path) =>
        context.memory.git(path, ['ls-files', '--unmerged']),
      ),
    );

    const archived = archives[indexes.indexOf(index)]!;

    assert.equal(
      await readFile(join(archived, 'global/one.md'), 'utf8'),
      edited,
    );

    assert.equal(await context.memory.resolve('HEAD', archived), stopped);

    const pinned = await context.memory.git(context.memory.root, [
      'for-each-ref',
      '--format=%(objectname)',
      'refs/witch/memory-before-rebase',
    ]);

    assert.equal(pinned.trim(), oldTip);
    assert.equal(await context.memory.read(main, 'global/one.md'), 'Theirs.\n');
  } finally {
    await coordinator.close();
  }
});

test('a native session that replaces the stored one gets the memory snapshot again', async () => {
  const { coordinator, a } = await fixture();

  try {
    await coordinator.send('remember-port');
    await coordinator.send('Again');
    const previousSession = a.inputs.at(-1)!.session;

    // the native agent starts a fresh session instead of resuming
    a.beforeConnect = async (options) => {
      options.resume = undefined;
    };

    await a.sessions.at(-1)!.session.close();
    await coordinator.send('Next');
    assert.match(a.inputs.at(-1)!.context!, /Use port 4567/);
    assert.match(a.inputs.at(-1)!.context!, /You are running inside Witch/);
    assert.notEqual(a.inputs.at(-1)!.session, previousSession);
  } finally {
    await coordinator.close();
  }
});

test('the memory view reads accepted memory, and links into the worktree only while it holds that revision', async () => {
  const { coordinator, memory, workspace, notes, outsider } = await fixture();

  try {
    const other = await outsider();
    await writeFile(join(other.root, await notes()), 'Published elsewhere.');
    await other.commit('save elsewhere');
    await other.publish();
    const behind = await coordinator.memoryView();
    assert.equal(behind.revision, await memory.resolve(main));
    assert.equal(behind.root, undefined);
    await coordinator.send('Next');
    assert.equal((await coordinator.memoryView()).root, workspace().root);
  } finally {
    await coordinator.close();
  }
});

test('a native run starting at edit admission prevents a worktree fast-forward', async () => {
  const f = await fixture(async () => assert.fail('editor opened'));
  const { coordinator, a, workspace } = f;

  try {
    await coordinator.send('Start');
    const before = await workspace().revision();
    await publishOutside(f, { 'global/new.md': 'outside' });
    const { options } = a.sessions.at(-1)!;

    const off = coordinator.subscribe(() => {
      if (coordinator.snapshot.phase !== 'editing') return;

      off();
      options.onEvent({ type: 'running', running: true });
    });

    const editing = assert.rejects(coordinator.editMemory(), /native run/);
    await coordinator['link'].settlement.reached(coordinator['task']);
    options.onEvent({ type: 'running', running: false });
    await editing;
    assert.equal(await workspace().revision(), before);
  } finally {
    await coordinator.close();
  }
});

for (const operation of ['queued prompt', 'compaction'] as const) {
  test(`a ${operation} waits out an independent run at memory setup and starts once`, async () => {
    const { coordinator, a } = await fixture();

    try {
      await coordinator.send('Start');
      const { options } = a.sessions.at(-1)!;

      const running = (value: boolean) =>
        options.onEvent({ type: 'running', running: value });

      if (operation === 'compaction') running(true);
      else {
        const off = coordinator.subscribe(() => {
          if (coordinator.snapshot.phase !== 'running') return;

          off();
          running(true);
        });
      }

      const gate = coordinator['link'].settlement;
      const run = gate.run.bind(gate);
      const waiting = Promise.withResolvers<void>();

      vi.spyOn(gate, 'run').mockImplementationOnce((work) => {
        const result = run(work);
        waiting.resolve();

        return result;
      });

      const done =
        operation === 'compaction'
          ? coordinator.compact()
          : coordinator.send('queued');

      await waiting.promise;
      assert.equal(a.inputs.length, 1);
      assert.equal(a.compactions.length, 0);
      running(false);
      await done;

      if (operation === 'compaction') assert.equal(a.compactions.length, 1);
      else
        assert.deepEqual(
          a.inputs.map((input) => input.prompt),
          ['Start', 'queued'],
        );
    } finally {
      await coordinator.close();
    }
  });
}

test('a refused turn owns its notes after waiting for an independent run', async () => {
  const { coordinator, claude, memory } = await exhaustion();

  try {
    await coordinator.send('Start');
    claude.exhaust = (prompt) => prompt === 'remember-port';
    const { options } = claude.sessions.at(-1)!;

    const off = coordinator.subscribe(() => {
      if (coordinator.snapshot.phase !== 'running') return;

      off();
      options.onEvent({ type: 'running', running: true });
    });

    const gate = coordinator['link'].settlement;
    const run = gate.run.bind(gate);
    const waiting = Promise.withResolvers<void>();

    vi.spyOn(gate, 'run').mockImplementationOnce((work) => {
      const result = run(work);
      waiting.resolve();

      return result;
    });

    const sent = coordinator.send('remember-port');
    await waiting.promise;
    options.onEvent({ type: 'running', running: false });
    await sent;

    const message = await memory.git(memory.root, [
      'log',
      '-1',
      '--format=%B',
      main,
    ]);

    assert.match(message, /save claude notes/);

    assert.ok(
      message.includes(
        'conversation: ' + coordinator.snapshot.conversation!.id,
      ),
    );
  } finally {
    await coordinator.close();
  }
});

test('admitting a prompt preserves staged and working bytes, ignored files and a staged nested repository', async () => {
  const f = await fixture();
  const workspace = f.workspace();
  const note = 'global/draft.md';
  const nested = join(workspace.root, 'global/nested');

  try {
    await f.coordinator.send('Start');
    await writeFile(join(workspace.root, note), 'staged');
    await f.memory.git(workspace.root, ['add', note]);
    await writeFile(join(workspace.root, note), Buffer.from([0, 0xff]));
    await writeFile(join(workspace.root, '.gitignore'), 'ignored\n');
    await writeFile(join(workspace.root, 'ignored'), 'ignored draft');
    await mkdir(nested);
    await f.memory.git(nested, ['init', '--quiet']);
    await writeFile(join(nested, 'nested.txt'), 'nested draft');
    await f.memory.git(nested, ['add', 'nested.txt']);

    await f.memory.git(nested, [
      ...identity,
      'commit',
      '--quiet',
      '-m',
      'nested',
    ]);

    await f.memory.git(workspace.root, ['add', 'global/nested']);
    await f.coordinator.send('Next');
    const archive = await onlyMemoryArchive(workspace);

    assert.deepEqual(
      f.a.inputs.map(({ prompt }) => prompt),
      ['Start', 'Next'],
    );

    assert.equal(await f.memory.git(archive, ['show', ':' + note]), 'staged');

    assert.deepEqual(
      await readFile(join(archive, note)),
      Buffer.from([0, 0xff]),
    );

    assert.equal(
      await readFile(join(archive, 'ignored'), 'utf8'),
      'ignored draft',
    );

    assert.equal(
      await readFile(join(archive, 'global/nested/nested.txt'), 'utf8'),
      'nested draft',
    );

    assert.match(
      await f.memory.git(archive, ['ls-files', '--stage', 'global/nested']),
      /^160000 /,
    );

    assert.equal(await workspace.isDirty(), false);
    assert.equal(await workspace.revision(), await f.memory.resolve(main));
    assertMemoryBaseline(f.a.inputs.at(-1)!.context!);
  } finally {
    await f.coordinator.close();
  }
});

test('compaction settles a completed independent save before native work, then delivers the queued prompt once', async () => {
  const f = await fixture();

  try {
    await f.coordinator.send('Start');
    const workspace = f.coordinator['workspace']!;
    const live = f.a.sessions.at(-1)!;
    const started = Promise.withResolvers<void>();
    const status = workspace.status.bind(workspace);

    vi.spyOn(workspace, 'status').mockImplementationOnce(async () => {
      const result = await status();
      started.resolve();

      return result;
    });

    live.options.onEvent({ type: 'running', running: true });
    await started.promise;

    await writeFile(
      join(workspace.root, 'global/MEMORY.md'),
      'Completed independent save.',
    );

    const waiting = Promise.withResolvers<void>();
    const gate = f.coordinator['link'].settlement;
    const run = gate.run.bind(gate);

    vi.spyOn(gate, 'run').mockImplementationOnce((work) => {
      const pending = run(work);
      waiting.resolve();

      return pending;
    });

    const compact = live.session.compact.bind(live.session);

    live.session.compact = async () => {
      assert.equal(
        await f.memory.read(main, 'global/MEMORY.md'),
        'Completed independent save.',
      );

      assert.equal(await workspace.isDirty(), false);

      return compact();
    };

    const compaction = f.coordinator.compact();
    await waiting.promise;
    await f.coordinator.send('After compaction');
    live.options.onEvent({ type: 'running', running: false, run: 'completed' });
    assert.equal(await compaction, true);

    await within(
      f.coordinator['delivery'].drained ?? Promise.resolve(),
      5000,
      'the queued prompt',
    );

    assert.deepEqual(
      f.a.inputs.map(({ prompt }) => prompt),
      ['Start', 'After compaction'],
    );

    assert.equal(f.a.compactions.length, 1);

    assert.match(
      await f.memory.git(f.memory.root, ['log', '-1', '--format=%B', main]),
      /save a notes/,
    );

    assert.deepEqual(await archivedWorktrees(workspace), []);
  } finally {
    await f.coordinator.close();
  }
});

test('a background writer can keep its old file open and writes at the active path form a separate draft', async () => {
  const f = await fixture();

  try {
    const workspace = f.workspace();
    const path = 'global/watcher.md';
    await f.coordinator.send('Start');
    const { onEvent } = f.a.sessions.at(-1)!.options;

    onEvent({
      type: 'command',
      command: {
        id: 'watcher',
        status: 'running',
        description: 'watcher',
        startedAt: 0,
      },
    });

    await using handle = await open(join(workspace.root, path), 'w');
    await handle.write('first');
    await f.coordinator.send('One');
    const retained = await onlyMemoryArchive(workspace);
    await handle.write(' later');
    await writeFile(join(workspace.root, path), 'active path');
    await f.coordinator.send('Two');

    assert.deepEqual(
      f.a.inputs.map(({ prompt }) => prompt),
      ['Start', 'One', 'Two'],
    );

    assert.equal(
      f.coordinator.snapshot.backgroundCommands.find(
        ({ id }) => id === 'watcher',
      )?.status,
      'running',
    );

    assert.equal(await readFile(join(retained, path), 'utf8'), 'first later');

    const [next] = (await archivedWorktrees(workspace)).filter(
      (path) => path !== retained,
    );

    assert.equal(await readFile(join(next!, path), 'utf8'), 'active path');
    assert.equal(await workspace.isDirty(), false);
  } finally {
    await f.coordinator.close();
  }
});

test('a run that changes origin keeps its connected memory directories after archival', async () => {
  const f = await fixture();

  try {
    const { memoryDirectories, onEvent } = f.a.sessions.at(-1)!.options;
    const project = memoryDirectories[1]!;
    onEvent({ type: 'running', running: true });
    await f.git('init', '-b', 'main');

    await f.git(
      'remote',
      'add',
      'origin',
      'https://example.invalid/new-origin.git',
    );

    assert.notEqual((await f.coordinator.memoryDirectories())[1], project);
    await writeFile(join(project, 'draft.md'), 'unfinished');
    onEvent({ type: 'running', running: false, run: 'unfinished' });
    await when(f.coordinator, () => f.coordinator.snapshot.phase === 'idle');
    assert.equal(f.coordinator.snapshot.error, undefined);
    await onlyMemoryArchive(f.workspace());

    for (const directory of memoryDirectories)
      assert.ok((await stat(directory)).isDirectory());
  } finally {
    await f.coordinator.close();
  }
});
