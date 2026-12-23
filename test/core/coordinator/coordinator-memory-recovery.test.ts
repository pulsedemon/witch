import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  chmod,
  mkdir,
  readFile,
  rename,
  symlink,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { test, vi } from 'vitest';
import { promisify } from 'node:util';
import { Coordinator } from '../../../src/core/coordinator.js';
import { replaceIndex } from '../../../src/memory/index-files.js';
import { main } from '../../../src/memory/names.js';
import { FixtureAgent, TurnGate } from '../../fixtures/agent.js';
import {
  activity,
  fixture,
  readRecord,
  stranded,
} from '../../fixtures/coordinator.js';
import { exhaustion } from '../../fixtures/coordinator-exhaustion.js';
import { passThrough, identity } from '../../fixtures/git.js';
import { within } from '../../fixtures/within.js';
import {
  assertMemoryBaseline,
  publishOutside,
} from '../../fixtures/coordinator-memory.js';

test('an agent-created nested repository is refused on accept and removed on discard', async () => {
  const { coordinator, a, workspace, note } = await fixture();

  try {
    a.interruptNext = true;
    await coordinator.send('remember-port');
    const nested = join(workspace().root, await note(), '..', 'nested');
    await mkdir(nested);
    await promisify(execFile)('git', ['init', '--quiet', nested]);
    const child = join(nested, 'child.md');
    await writeFile(child, 'old');

    await assert.rejects(
      coordinator.recoverMemory('accept'),
      /regular file: .*nested/,
    );

    assert.equal(coordinator.snapshot.recovery?.kind, 'pending');
    await writeFile(child, 'new');
    await coordinator.recoverMemory('discard');
    assert.equal(await readFile(child, 'utf8'), 'new');
    await coordinator.recoverMemory('discard');
    assert.equal(coordinator.snapshot.phase, 'idle');
    assert.equal(await workspace().isDirty(), false);
  } finally {
    await coordinator.close();
  }
});

test('a publish failure in settle is reported and the phase goes idle', async () => {
  const { coordinator, hook, memory } = await fixture();

  try {
    const before = await memory.resolve(main);

    hook.current = async (command, run) => {
      if (command[0] !== 'update-ref') return run();

      hook.current = passThrough;

      return { stdout: Buffer.alloc(0), stderr: 'cannot lock ref', code: 1 };
    };

    await coordinator.send('remember-port');
    assert.equal(coordinator.snapshot.phase, 'idle');
    assert.match(coordinator.snapshot.error ?? '', /cannot lock ref/);
    assert.equal(await memory.resolve(main), before);
  } finally {
    await coordinator.close();
  }
});

test('a failed rebase abort stops in the error phase until restart', async () => {
  const context = await fixture();
  const { coordinator, hook } = context;

  try {
    const target = await stranded(context, { 'global/one.md': 'Mine.\n' });
    await target.files.close();
    await publishOutside(context, { 'global/one.md': 'Theirs.\n' });

    hook.current = async (command, run) => {
      if (command.join(' ') !== 'rebase --abort') return run();

      hook.current = passThrough;

      throw new Error('abort failed');
    };

    await assert.rejects(
      coordinator.selectConversation(target.id),
      /Restart Witch/,
    );

    assert.equal(coordinator.snapshot.phase, 'error');
    await assert.rejects(coordinator.recoverMemory('accept'), /Restart Witch/);
  } finally {
    await coordinator.close().catch(() => {});
  }
});

for (const decision of ['keep', 'discard'] as const) {
  test(`a stale ${decision} refreshes the conflict without changing either side or memory delivery`, async () => {
    const f = await fixture();
    const { coordinator, a, memory } = f;
    const gate = new TurnGate();

    try {
      await coordinator.send('Start');
      const id = coordinator.snapshot.conversation!.id;
      const path = await f.notes();
      a.gate = gate;
      const sending = coordinator.send('remember:mine');
      await gate.entered;
      await publishOutside(f, { [path]: 'theirs' });
      gate.open();
      await sending;
      const shown = coordinator.snapshot.recovery;
      assert.equal(shown?.kind, 'conflict');
      assert.equal(shown.identity, await memory.resolve(main));
      const head = await f.workspace().revision();

      const delivered = (await readRecord(f.root, id)).sessions.a!
        .deliveredRevision;

      assert.ok(delivered);
      await publishOutside(f, { [path]: 'newer' });
      const latest = await memory.resolve(main);
      await coordinator.recoverMemory(decision);
      const fresh = coordinator.snapshot.recovery;
      assert.equal(coordinator.snapshot.phase, 'recovery');
      assert.notEqual(fresh, shown);
      assert.equal(fresh?.kind, 'conflict');
      assert.equal(fresh.identity, latest);
      assert.equal(await f.workspace().revision(), head);
      assert.equal(await memory.resolve(main), latest);

      assert.equal(
        (await readRecord(f.root, id)).sessions.a!.deliveredRevision,
        delivered,
      );

      await coordinator.recoverMemory(decision);
      assert.equal(coordinator.snapshot.phase, 'idle');

      assert.equal(
        await memory.read(main, path),
        decision === 'keep' ? 'mine' : 'newer',
      );
    } finally {
      gate.open();
      await coordinator.close();
    }
  });

  test(`recovery shows the blocked commit after a later local revert (${decision})`, async () => {
    const f = await fixture();

    try {
      await publishOutside(f, { 'global/n.md': 'one\n' });
      const target = await stranded(f, { 'global/n.md': 'a-change\n' });

      try {
        await writeFile(join(target.memory.root, 'global/n.md'), 'one\n');
        await target.memory.commit('revert');
      } finally {
        await target.files.close();
      }

      await publishOutside(f, { 'global/n.md': 'b-change\n' });
      await f.coordinator.selectConversation(target.id);
      const recovery = f.coordinator.snapshot.recovery;
      assert.equal(recovery?.kind, 'conflict');
      assert.deepEqual(recovery.paths, ['global/n.md']);
      assert.match(recovery.diff, /^-one$/m);
      assert.match(recovery.diff, /^\+a-change$/m);
      await f.coordinator.recoverMemory(decision);
      assert.equal(f.coordinator.snapshot.phase, 'idle');
      assert.equal(await f.memory.read(main, 'global/n.md'), 'b-change\n');
    } finally {
      await f.coordinator.close();
    }
  });
}

test('keep mine publishes with the attribution of the conversation that kept its side', async () => {
  const context = await fixture();
  const { coordinator, a, memory, notes } = context;
  const gate = new TurnGate();

  try {
    await coordinator.send('Start');
    a.gate = gate;
    const sending = coordinator.send('remember:mine');
    await within(gate.entered, 2000, 'the gated turn');
    await publishOutside(context, { [await notes()]: 'theirs' });
    gate.open();
    await sending;
    assert.equal(coordinator.snapshot.recovery?.kind, 'conflict');
    await coordinator.recoverMemory('keep');
    assert.equal(coordinator.snapshot.phase, 'idle');
    assert.equal(await memory.read(main, await notes()), 'mine');

    assert.match(
      await memory.git(memory.root, ['log', '-1', '--format=%b', main]),
      new RegExp(`conversation: ${coordinator.snapshot.conversation!.id}`),
    );
  } finally {
    gate.open();
    await coordinator.close();
  }
});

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

test('discard mine after a conflict between two coordinators keeps the other side', async () => {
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
    assert.equal(second.snapshot.recovery?.kind, 'conflict');
    await second.recoverMemory('discard');
    assert.equal(second.snapshot.phase, 'idle');
    assert.equal(await memory.read(main, await notes()), 'text-0');

    assert.equal(
      await context.workspace(second.snapshot.conversation!.id).revision(),
      await memory.resolve(main),
    );

    await assert.rejects(readFile(join(losing.root, 'global/discarded.md')), {
      code: 'ENOENT',
    });

    await second.send('Continue after discard');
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

test('discard after an activated handoff corrects both native sessions', async () => {
  const f = await fixture();

  try {
    await publishOutside(f, {
      'global/MEMORY.md': 'Global preference 17.',
      [await f.note()]: 'Project preference 29.',
      'global/reference.md': 'Reference detail 53.',
    });

    f.a.interruptNext = true;
    await f.coordinator.send('Initial task');
    const source = f.a.sessions.at(-1)!;
    const sourceId = source.session.info.id;
    const send = source.session.send.bind(source.session);

    const writing = vi
      .spyOn(source.session, 'send')
      .mockImplementation(async (...args: Parameters<typeof send>) => {
        await writeFile(
          join(f.workspace().root, 'global/MEMORY.md'),
          'Rejected global preference 71.',
        );

        await writeFile(
          join(f.workspace().root, 'global/reference.md'),
          'Rejected reference detail 97.',
        );

        await publishOutside(f, {
          'global/reference.md': 'Winning reference detail 127.',
        });

        return send(...args);
      });

    await assert.rejects(
      f.coordinator.selectModel({ agent: 'b', id: 'b-model' }),
      /memory changes conflict/,
    );

    writing.mockRestore();
    assert.equal(f.coordinator.snapshot.conversation?.agent, 'b');
    assert.equal(f.coordinator.snapshot.recovery?.kind, 'conflict');
    assert.equal(f.b.inputs.length, 0);
    const destinationId = f.b.sessions.at(-1)!.session.info.id;
    await f.coordinator.recoverMemory('discard');
    await f.coordinator.send('Continue after discard');
    assert.equal(f.b.inputs.at(-1)!.session, destinationId);
    const destinationPrompt = f.b.inputs.at(-1)!.context!;
    await f.coordinator.selectModel({ agent: 'a', id: 'a-model' });
    await f.coordinator.send('Continue on the original runtime');
    assert.equal(f.a.inputs.at(-1)!.session, sourceId);

    for (const prompt of [destinationPrompt, f.a.inputs.at(-1)!.context!]) {
      assertMemoryBaseline(prompt);
      assert.match(prompt, /Global preference 17/);
      assert.match(prompt, /Project preference 29/);
      assert.doesNotMatch(prompt, /Rejected/);
    }
  } finally {
    vi.restoreAllMocks();
    await f.coordinator.close();
  }
});

for (const kind of ['pending', 'conflict'] as const) {
  test(`a failed ${kind} discard preserves memory delivery until retry`, async () => {
    const f = await fixture();
    const gate = new TurnGate();

    try {
      await publishOutside(f, {
        'global/MEMORY.md': 'Global preference 17.',
        [await f.note()]: 'Project preference 29.',
      });

      await f.coordinator.send('Initial task');
      const id = f.coordinator.snapshot.conversation!.id;
      f.a.failNext = kind === 'pending';
      f.a.gate = gate;
      const sending = f.coordinator.send('remember:mine');
      await within(gate.entered, 3000, 'the writing turn');

      if (kind === 'conflict')
        await publishOutside(f, { [await f.notes()]: 'theirs' });

      gate.open();
      await sending;
      assert.equal(f.coordinator.snapshot.recovery?.kind, kind);
      const before = (await readRecord(f.root, id)).sessions;

      f.hook.current = (command, run) => {
        if (command[0] === 'reset') throw new Error('Discard reset failed');

        return run();
      };

      await assert.rejects(
        f.coordinator.recoverMemory('discard'),
        /Discard reset failed/,
      );

      assert.equal(f.coordinator.snapshot.recovery?.kind, kind);
      assert.deepEqual((await readRecord(f.root, id)).sessions, before);
      f.hook.current = passThrough;
      await f.coordinator.recoverMemory('discard');
      await f.coordinator.send('Continue after retry');
      const prompt = f.a.inputs.at(-1)!.context!;
      assertMemoryBaseline(prompt);
      assert.match(prompt, /Global preference 17/);
      assert.match(prompt, /Project preference 29/);
    } finally {
      f.hook.current = passThrough;
      gate.open();
      await f.coordinator.close();
    }
  });
}

test('the launch sweep publishes what it can and reports the rest in one message', async () => {
  const context = await fixture();
  const { root, memory, store } = context;
  await context.coordinator.close();

  const conflict = await stranded(
    context,
    { 'global/one.md': 'Mine.\n' },
    join(root, 'deleted-project'),
  );

  await conflict.files.close();
  await publishOutside(context, { 'global/one.md': 'Theirs.\n' });

  const unpublished = await stranded(
    context,
    { 'global/two.md': 'Two.' },
    join(root, 'deleted-project'),
  );

  await unpublished.files.close();
  const dirty = await stranded(context, {});
  dirty.files.record.activity = activity();
  await dirty.files.save(dirty.files.record);
  await dirty.files.close();
  await writeFile(join(dirty.memory.root, 'global', 'three.md'), 'Three.');
  const stateless = randomUUID();
  const orphan = await context.outsider(stateless);
  await writeFile(join(orphan.root, 'global', 'four.md'), 'Four.');
  await orphan.commit('chore(memory): save outside notes');
  const fresh = join(root, 'fresh');
  await mkdir(fresh);

  for (const launch of [1, 2]) {
    const coordinator = new Coordinator(store, memory, [
      { adapter: context.a, executable: 'a' },
    ]);

    const reports: (string | undefined)[] = [];

    coordinator.subscribe(() => {
      if (coordinator.snapshot.phase !== 'starting')
        reports.push(coordinator.snapshot.error);
    });

    try {
      await coordinator.initialize(fresh);

      if (launch === 1)
        assert.equal(await memory.read(main, 'global/two.md'), 'Two.');

      assert.ok(reports.length > 0);

      for (const report of reports) {
        assert.match(report ?? '', /Open each from \/sessions/);

        assert.match(
          report ?? '',
          new RegExp(
            `Title ${conflict.id} in .*deleted-project \\(start Witch in its new location\\): memory conflicts`,
          ),
        );

        assert.match(
          report ?? '',
          new RegExp(`Title ${dirty.id} in [^(\n]*: unfinished`),
        );

        assert.doesNotMatch(
          report ?? '',
          new RegExp(`Title ${unpublished.id}`),
        );

        assert.match(
          report ?? '',
          new RegExp(`conversations/${stateless} has unpublished memory`),
        );
      }
    } finally {
      await coordinator.close();
    }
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

test('opening a conversation aborts its stopped rebase before classifying it', async () => {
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
    await coordinator.selectConversation(target.id);
    assert.equal(await target.memory.rebaseStopped(), false);
    assert.equal(coordinator.snapshot.recovery?.kind, 'conflict');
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

for (const decision of ['accept', 'discard'] as const) {
  test(`a stale ${decision} shows the new notes and leaves them for a second decision`, async () => {
    const { coordinator, a, workspace, memory, note } = await fixture();

    try {
      a.interruptNext = true;
      await coordinator.send('remember-port');
      const before = await workspace().revision();
      const path = await note();
      const file = join(workspace().root, path);
      await writeFile(file, 'later edit\n');
      await coordinator.recoverMemory(decision);
      assert.match(coordinator.snapshot.recovery!.diff, /later edit/);
      assert.equal(await workspace().revision(), before);
      assert.equal(await readFile(file, 'utf8'), 'later edit\n');
      await coordinator.recoverMemory(decision);
      assert.equal(coordinator.snapshot.phase, 'idle');
      assert.equal(await workspace().isDirty(), false);

      if (decision === 'accept')
        assert.equal(await memory.read(main, path), 'later edit\n');
      else assert.equal(await workspace().revision(), before);
    } finally {
      await coordinator.close();
    }
  });
}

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

for (const kind of ['pending', 'conflict'] as const) {
  test(`an active run blocks resets during ${kind} recovery`, async () => {
    const f = await fixture();
    const { coordinator, a, workspace } = f;
    const gate = new TurnGate();

    try {
      a.failNext = kind === 'pending';
      a.gate = gate;
      const sending = coordinator.send('remember:mine');
      await gate.entered;

      if (kind === 'conflict')
        await publishOutside(f, { [await f.notes()]: 'theirs' });

      gate.open();
      await sending;
      assert.equal(coordinator.snapshot.recovery?.kind, kind);
      const { options } = a.sessions.at(-1)!;
      const before = await workspace().revision();
      const shown = coordinator.snapshot.recovery!.diff;

      const decisions =
        kind === 'conflict'
          ? (['keep', 'discard'] as const)
          : (['discard'] as const);

      for (const decision of decisions) {
        options.onEvent({ type: 'running', running: true });

        const blocked = assert.rejects(
          coordinator.recoverMemory(decision),
          /native run/,
        );

        await coordinator['link'].settlement.reached(coordinator['task']);
        options.onEvent({ type: 'running', running: false });
        await blocked;
        assert.equal(await workspace().revision(), before);
        assert.equal(coordinator.snapshot.recovery?.kind, kind);
        assert.equal(coordinator.snapshot.recovery?.diff, shown);
      }
    } finally {
      gate.open();
      await coordinator.close();
    }
  });
}

test('keep mine leaves a newer note pending before resolving the conflict', async () => {
  const f = await fixture();

  try {
    const target = await stranded(f, { 'global/a.md': 'mine' });
    await target.files.close();
    await publishOutside(f, { 'global/a.md': 'theirs' });
    await f.coordinator.selectConversation(target.id);
    assert.equal(f.coordinator.snapshot.recovery?.kind, 'conflict');
    const path = join(target.memory.root, 'global/late.md');
    await writeFile(path, 'newer');
    await f.coordinator.recoverMemory('keep');
    assert.equal(f.coordinator.snapshot.recovery?.kind, 'pending');
    assert.equal(await readFile(path, 'utf8'), 'newer');
  } finally {
    await f.coordinator.close();
  }
});

for (const decision of ['accept', 'discard'] as const) {
  test(`a stale ${decision} cannot act on replacement bytes with the same UTF-8 rendering`, async () => {
    const { coordinator, a, workspace, note } = await fixture();

    try {
      a.interruptNext = true;
      await coordinator.send('remember-port');
      const before = await workspace().revision();
      const file = join(workspace().root, await note());
      await writeFile(file, Buffer.from([0x80]));
      await coordinator.recoverMemory(decision);
      await writeFile(file, Buffer.from([0x81]));
      await coordinator.recoverMemory(decision);
      assert.equal(coordinator.snapshot.phase, 'recovery');
      assert.equal(await workspace().revision(), before);
      assert.deepEqual(await readFile(file), Buffer.from([0x81]));
    } finally {
      await coordinator.close();
    }
  });
}

test('a note changed during staging needs another accept', async () => {
  const { coordinator, a, workspace, memory, note, hook } = await fixture();

  try {
    a.interruptNext = true;
    await coordinator.send('remember-port');
    const before = await workspace().revision();
    const path = await note();
    const index = () => memory.git(workspace().root, ['write-tree']);
    const original = await index();

    hook.current = async (args, run) => {
      if (args[0] === 'add') {
        hook.current = passThrough;
        await writeFile(join(workspace().root, path), 'during staging');
      }

      return run();
    };

    await coordinator.recoverMemory('accept');
    assert.equal(await workspace().revision(), before);
    assert.equal(await index(), original);
    assert.match(coordinator.snapshot.recovery!.diff, /during staging/);
    await coordinator.recoverMemory('accept');
    assert.equal(await memory.read(main, path), 'during staging');
  } finally {
    await coordinator.close();
  }
});

test('an unreadable note needs a fresh discard and cannot be accepted', async () => {
  const { coordinator, a, workspace, note } = await fixture();

  try {
    a.interruptNext = true;
    await coordinator.send('remember-port');
    const path = join(workspace().root, await note());
    await chmod(path, 0);
    await coordinator.recoverMemory('discard');

    assert.match(
      coordinator.snapshot.recovery!.diff,
      /Cannot read pending notes/,
    );

    assert.equal(coordinator.snapshot.recovery?.discardOnly, true);
    assert.equal(coordinator.snapshot.recovery?.confirmDiscard, true);

    await assert.rejects(
      coordinator.recoverMemory('accept'),
      /Permission denied|unable to index/i,
    );

    await coordinator.recoverMemory('discard');
    assert.equal(coordinator.snapshot.phase, 'idle');
    assert.equal(await workspace().isDirty(), false);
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

test('discard clears a staged addition after the note disappears', async () => {
  const { coordinator, a, workspace, note, memory } = await fixture();

  try {
    a.interruptNext = true;
    await coordinator.send('remember-port');
    const { root } = workspace();
    await memory.git(root, ['add', '--all']);
    await unlink(join(root, await note()));
    await coordinator.recoverMemory('discard');
    assert.equal(coordinator.snapshot.recovery?.discardOnly, true);
    assert.match(coordinator.snapshot.recovery!.diff, /MEMORY.md/);
    await coordinator.recoverMemory('discard');
    assert.equal(await workspace().isDirty(), false);
    await coordinator.send('next');
    assert.equal(a.inputs.at(-1)?.prompt, 'next');
  } finally {
    await coordinator.close();
  }
});

test('a file replacing a tracked directory can be discarded after a fresh preview', async () => {
  const context = await fixture();
  const { coordinator, a, workspace, note } = context;

  try {
    const path = await note();
    await publishOutside(context, { [path]: 'original' });
    a.interruptNext = true;
    await coordinator.send('remember-port');
    const file = join(workspace().root, path);
    const directory = dirname(file);
    await rename(directory, directory + '-old');
    await writeFile(directory, 'replacement');
    await coordinator.recoverMemory('discard');
    assert.equal(coordinator.snapshot.phase, 'recovery');
    assert.equal(await readFile(directory, 'utf8'), 'replacement');
    await coordinator.recoverMemory('discard');
    assert.equal(await readFile(file, 'utf8'), 'original');
    assert.equal(await workspace().isDirty(), false);
  } finally {
    await coordinator.close();
  }
});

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
    assert.equal(coordinator.snapshot.recovery, undefined);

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

test('accept preserves tracked executable notes when Git ignores mode changes', async () => {
  const { coordinator, outsider, a, memory } = await fixture();

  try {
    const other = await outsider();
    const path = 'global/executable.md';
    await writeFile(join(other.root, path), 'exec', { mode: 0o755 });
    await other.commit('add executable');
    await other.publish();
    await memory.git(memory.root, ['config', 'core.fileMode', 'false']);
    a.interruptNext = true;
    await coordinator.send('remember-port');
    await coordinator.recoverMemory('accept');
    assert.equal(coordinator.snapshot.phase, 'idle');

    assert.match(
      await memory.git(memory.root, ['ls-tree', main, path]),
      /^100755/,
    );
  } finally {
    await coordinator.close();
  }
});

test('discard rechecks a staged version even when the worktree stays the same', async () => {
  const { coordinator, a, memory, note, workspace } = await fixture();

  try {
    a.interruptNext = true;
    await coordinator.send('remember-port');
    const { root } = workspace();
    const file = join(root, await note());
    const current = await readFile(file);

    for (const staged of ['first staged note', 'second staged note']) {
      await writeFile(file, staged);
      await memory.git(root, ['add', '--all']);
      await writeFile(file, current);
      await coordinator.recoverMemory('discard');
      assert.ok(coordinator.snapshot.recovery!.diff.includes(staged));
      assert.deepEqual(await readFile(file), current);
    }

    await coordinator.recoverMemory('discard');
    assert.equal(await workspace().isDirty(), false);
  } finally {
    await coordinator.close();
  }
});

test('discard skips tracked children when a symlink replaces their parent', async () => {
  const f = await fixture();
  const { coordinator, a, workspace, note } = f;
  const target = join(f.root, 'inaccessible');
  await mkdir(target, { mode: 0 });

  try {
    const path = await note();
    await publishOutside(f, { [path]: 'original' });
    a.interruptNext = true;
    await coordinator.send('remember-port');
    const file = join(workspace().root, path);
    const directory = dirname(file);
    await rename(directory, directory + '-old');
    await symlink(target, directory);
    await coordinator.recoverMemory('discard');
    assert.equal(coordinator.snapshot.recovery?.discardOnly, true);
    await coordinator.recoverMemory('discard');
    assert.equal(await readFile(file, 'utf8'), 'original');
  } finally {
    await chmod(target, 0o700);
    await coordinator.close();
  }
});

test('the preview shows new notes and only replaced staged versions even with textconv', async () => {
  const f = await fixture();
  const { coordinator, a, memory, workspace } = f;

  try {
    a.interruptNext = true;
    await coordinator.send('remember-port');
    const { root } = workspace();
    const kept = join(root, 'global', 'kept.md');
    const replaced = join(root, 'global', 'replaced.md');
    const attributes = join(f.root, 'attributes');
    await writeFile(attributes, '*.md diff=hidden\nnew.md -diff\n');
    await memory.git(root, ['config', 'core.attributesFile', attributes]);
    await memory.git(root, ['config', 'diff.hidden.textconv', 'true']);
    await writeFile(kept, 'staged and kept\n');
    await writeFile(replaced, 'staged then edited\n');
    await memory.git(root, ['add', '--all']);
    await writeFile(replaced, 'edited after staging\n');
    await writeFile(join(root, 'global', 'new.md'), 'new note\n');
    await writeFile(join(root, 'global', 'converted.md'), 'unconverted\n');
    await coordinator.recoverMemory('discard');

    const [pending, staged] =
      coordinator.snapshot.recovery!.diff.split('Staged versions');

    assert.match(pending!, /\+new note/);
    assert.match(pending!, /\+unconverted/);
    assert.ok(staged);
    assert.match(staged, /-staged then edited/);
    assert.doesNotMatch(staged, /kept/);
  } finally {
    await coordinator.close();
  }
});

test('recovery identifies opaque note bytes and accepts them unchanged', async () => {
  const { coordinator, a, workspace, note } = await fixture();

  try {
    a.interruptNext = true;
    await coordinator.send('remember-port');
    const file = join(workspace().root, await note());
    const bytes = Buffer.from([0x80, 0, 0x81]);
    await writeFile(file, bytes);
    await coordinator.recoverMemory('accept');
    const diff = coordinator.snapshot.recovery!.diff;
    assert.match(diff, /Binary or invalid UTF-8/);
    assert.ok(diff.includes('\\x80\\x00\\x81'));
    await coordinator.recoverMemory('accept');
    assert.equal(coordinator.snapshot.phase, 'idle');
    assert.equal(await workspace().isDirty(), false);
    assert.deepEqual(await readFile(file), bytes);
  } finally {
    await coordinator.close();
  }
});

test('the preview lists both names of a staged rename whose source the worktree restored', async () => {
  const f = await fixture();
  const { coordinator, a, memory, workspace } = f;

  try {
    await publishOutside(f, { 'global/source.md': 'moved note\n' });
    a.interruptNext = true;
    await coordinator.send('remember-port');
    const { root } = workspace();
    await memory.git(root, ['mv', 'global/source.md', 'global/target.md']);
    await writeFile(join(root, 'global/source.md'), 'moved note\n');
    await coordinator.recoverMemory('discard');

    const [, staged] =
      coordinator.snapshot.recovery!.diff.split('Staged versions');

    assert.match(staged ?? '', /global\/source\.md/);
  } finally {
    await coordinator.close();
  }
});

test('accept keeps a version staged after its preview and asks again', async () => {
  const { coordinator, a, workspace, memory, note, hook } = await fixture();

  try {
    a.interruptNext = true;
    await coordinator.send('remember-port');
    const before = await workspace().revision();
    const { root } = workspace();
    const path = await note();

    hook.current = async (args, run) => {
      if (args.includes('--git-path') && args.includes('index')) {
        hook.current = passThrough;
        await writeFile(join(root, path), 'staged later\n');
        await memory.git(root, ['add', '--', path]);
      }

      return run();
    };

    await coordinator.recoverMemory('accept');
    assert.equal(await workspace().revision(), before);

    assert.equal(
      await memory.git(root, ['show', `:${path}`]),
      'staged later\n',
    );

    assert.match(coordinator.snapshot.recovery!.diff, /staged later/);
  } finally {
    await coordinator.close();
  }
});

test('a failed scratch index lookup leaves the live index available for accept', async () => {
  const { coordinator, a, workspace, hook, memory } = await fixture();

  try {
    a.interruptNext = true;
    await coordinator.send('remember-port');
    const { root } = workspace();
    const staged = (await memory.git(root, ['write-tree'])).trim();

    hook.current = async (args, run) => {
      if (args.at(-1)?.startsWith('witch-index-')) {
        hook.current = passThrough;

        throw new Error('scratch index unavailable');
      }

      return run();
    };

    await assert.rejects(
      replaceIndex(workspace(), staged, staged),
      /scratch index unavailable/,
    );

    await coordinator.recoverMemory('accept');
    assert.equal(coordinator.snapshot.phase, 'idle');
  } finally {
    await coordinator.close();
  }
});

test("accept leaves another Git process's index lock in place", async () => {
  const { coordinator, a, workspace, memory } = await fixture();

  try {
    a.interruptNext = true;
    await coordinator.send('remember-port');
    const before = await workspace().revision();
    const { root } = workspace();
    const index = await memory.git(root, ['rev-parse', '--git-path', 'index']);
    const lock = `${resolve(root, index.trim())}.lock`;
    await writeFile(lock, 'held');
    await coordinator.recoverMemory('accept');
    assert.equal(await workspace().revision(), before);
    assert.equal(await readFile(lock, 'utf8'), 'held');
    await unlink(lock);
  } finally {
    await coordinator.close();
  }
});
