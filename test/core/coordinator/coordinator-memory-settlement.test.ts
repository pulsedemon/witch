import {
  onlyMemoryArchive,
  archivedWorktrees,
} from '../../fixtures/coordinator-memory.js';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { test, vi } from 'vitest';
import { main } from '../../../src/memory/names.js';
import { Workspace } from '../../../src/memory/workspace.js';
import { NativeStopTimeout } from '../../../src/agents/shutdown.js';
import { settleMemory } from '../../../src/core/memory-settlement.js';
import {
  lifecycle,
  result,
  runInit,
  state,
} from '../../fixtures/claude-background.js';
import { fixture, quiescent } from '../../fixtures/coordinator.js';
import { written } from '../../fixtures/within.js';
import { failed, idleClaude } from '../../fixtures/idle-claude.js';
import { harness } from '../../fixtures/review-harness.js';

type Fixture = Awaited<ReturnType<typeof idleClaude>>;

/** starts a run Claude Code begins on its own as the next settlement reaches its gate, and resolves once that settlement waits on it. */
function overlapped(f: Fixture): Promise<void> {
  const { settlement } = f.coordinator['link'];
  const run = settlement.run.bind(settlement);
  const waiting = Promise.withResolvers<void>();

  vi.spyOn(settlement, 'run').mockImplementationOnce(async (work) => {
    await f.emit(state('running'));
    const settled = run(work);
    waiting.resolve();

    return settled;
  });

  return waiting.promise;
}

/** whether a native run was active at each read of the worktree's status, which every settlement starts with. */
function statusReads(f: Fixture): boolean[] {
  const status = Workspace.prototype.status.bind(f.workspace);
  const active: boolean[] = [];

  vi.spyOn(f.workspace, 'status').mockImplementation(() => {
    active.push(!!f.coordinator.snapshot.nativeRunning);

    return status();
  });

  return active;
}

/** sends a prompt and has the scripted Claude end its turn with `outcome` after `during` ran. */
async function turn(f: Fixture, outcome: object, during: () => Promise<void>) {
  const sent = f.coordinator.send('Next');
  await f.delivered(2, /Next/);
  const uuid = (await f.inputs())[1]!.uuid!;
  await during();

  await f.emit(
    lifecycle(uuid, 'started'),
    state('running'),
    { ...outcome, user_message_uuids: [uuid] },
    state('idle'),
  );

  return sent;
}

const note = (f: Fixture, name: string, text: string) =>
  writeFile(join(f.notes, name), text);

/** whether accepted memory holds the file at `path`, relative to a worktree's root. */
const accepts = (memory: Fixture['memory'], path: string) =>
  memory.git(memory.root, ['cat-file', '-e', `${main}:${path}`]).then(
    () => true,
    () => false,
  );

const onMain = (f: Fixture, name: string) =>
  accepts(f.memory, relative(f.workspace.root, join(f.notes, name)));

for (const spanning of [false, true])
  test(`a run ending ${spanning ? 'after' : 'before'} setup returns ${spanning ? 'blocks' : 'allows'} the completed save`, async (context) => {
    const f = await idleClaude(context);
    const begin = f.workspace.begin.bind(f.workspace);
    const idle = () => f.emit(result('Done.'), state('idle'));

    vi.spyOn(f.workspace, 'begin').mockImplementationOnce(async (...args) => {
      assert.equal(f.settling(), true);
      await f.emit(state('running'));

      if (!spanning) await idle();

      const baseline = await begin(...args);

      if (spanning) {
        const files = f.coordinator['files']!;
        const save = files.save.bind(files);

        vi.spyOn(files, 'save').mockImplementationOnce(async (...args) => {
          assert.equal(f.settling(), false);
          await idle();

          return save(...args);
        });
      }

      return baseline;
    });

    await turn(f, result('Answer.'), () => note(f, 'own.md', 'owned'));
    assert.equal(await onMain(f, 'own.md'), !spanning);
  });

for (const owned of [false, true])
  test(`a steer ${owned ? 'starting' : 'folded into'} the next batch before idle ${owned ? 'publishes' : 'archives'} its notes`, async (context) => {
    const f = await idleClaude(context);
    const sent = f.coordinator.send('Next');
    await f.delivered(2, /Next/);
    const first = (await f.inputs())[1]!.uuid!;

    await f.emit(
      lifecycle(first, 'started'),
      state('running'),
      result('Answer.', [first]),
    );

    const session = f.coordinator['link'].session!;
    const id = session.info.id;
    assert.equal(await session.steer('Follow'), true);
    await f.delivered(3, /Follow/);
    const uuid = (await f.inputs())[2]!.uuid!;
    const started = lifecycle(uuid, 'started');
    const init = await runInit(id, owned ? [uuid] : []);

    if (owned) {
      const other = randomUUID();
      const input = randomUUID();

      await f.emit(
        {
          type: 'assistant',
          parent_tool_use_id: 'helper',
          message: {
            role: 'assistant',
            content: [{ type: 'text', text: 'Helper.' }],
          },
        },
        await runInit(other, [input]),
        { ...result('Other.', [input]), session_id: other },
      );

      assert.equal(session.info.id, id);
      await f.emit(started, init);
    } else await f.emit(init, started);

    await note(f, 'steer.md', 'notes');
    await f.emit(result('Followed.', [uuid]), state('idle'));
    await sent;
    assert.equal(await onMain(f, 'steer.md'), owned);

    if (!owned) {
      const archive = await onlyMemoryArchive(f.workspace);

      assert.equal(
        await readFile(
          join(archive, relative(f.workspace.root, f.notes), 'steer.md'),
          'utf8',
        ),
        'notes',
      );
    }
  });

for (const timing of ['before', 'during', 'after'] as const)
  test(`a run starting ${timing} capture ${timing === 'after' ? 'leaves the captured notes publishable' : 'prevents a turn commit'}`, async (context) => {
    const f = await idleClaude(context);
    const before = await f.published();
    const capture = f.workspace.capture.bind(f.workspace);

    const overlap = async () => {
      await f.emit(state('running'));
      await note(f, 'run.md', 'independent');
      await f.emit(result('Done.'), state('idle'));
    };

    vi.spyOn(f.workspace, 'capture').mockImplementationOnce(async (...args) => {
      if (timing === 'before') await overlap();

      if (timing === 'during') {
        const dirty = f.workspace.isDirty.bind(f.workspace);

        vi.spyOn(f.workspace, 'isDirty').mockImplementationOnce(async () => {
          await overlap();

          return dirty();
        });
      }

      const tree = await capture(...args);

      if (timing === 'after') await overlap();

      return tree;
    });

    await turn(f, result('Next answer.'), () => note(f, 'turn.md', 'original'));
    assert.equal(await onMain(f, 'run.md'), false);
    const archive = await onlyMemoryArchive(f.workspace);
    const project = relative(f.workspace.root, f.notes);

    assert.equal(
      await readFile(join(archive, project, 'run.md'), 'utf8'),
      'independent',
    );

    if (timing === 'after') {
      assert.equal(
        await f.memory.read(main, join(project, 'turn.md')),
        'original',
      );
    } else {
      assert.equal(await f.published(), before);
      assert.equal(await f.workspace.revision(), before);

      assert.equal(
        await readFile(join(archive, project, 'turn.md'), 'utf8'),
        'original',
      );
    }
  });

test('a result naming a foreign input leaves completed notes in the archive', async (context) => {
  const f = await idleClaude(context);
  const before = await f.published();
  const sent = f.coordinator.send('Next');
  await f.delivered(2, /Next/);
  const uuid = (await f.inputs())[1]!.uuid!;
  await note(f, 'mixed.md', 'mixed');

  await f.emit(
    lifecycle(uuid, 'started'),
    state('running'),
    result('Done.', [uuid, randomUUID()]),
    state('idle'),
  );

  await sent;
  assert.equal(await f.published(), before);
  const archive = await onlyMemoryArchive(f.workspace);

  assert.equal(
    await readFile(
      join(archive, relative(f.workspace.root, f.notes), 'mixed.md'),
      'utf8',
    ),
    'mixed',
  );
});

for (const busy of [false, true])
  test(`Claude compaction ${busy ? 'after a reply before idle' : 'from idle'} keeps owned notes publishable`, async (context) => {
    const f = await idleClaude(context);
    const sent = busy ? f.coordinator.send('Next') : undefined;

    if (busy) {
      await f.delivered(2, /Next/);
      const uuid = (await f.inputs())[1]!.uuid!;

      await f.emit(
        lifecycle(uuid, 'started'),
        state('running'),
        result('Answer.', [uuid]),
      );
    }

    const compact = f.coordinator.compact();
    await f.delivered(busy ? 3 : 2, /^\/compact$/);
    const input = (await f.inputs()).at(-1)!;
    const uuid = input.uuid!;
    await note(f, 'compact.md', 'owned');

    await f.emit(
      ...(busy ? [] : [state('running')]),
      lifecycle(uuid, 'queued'),
      lifecycle(uuid, 'started'),
      await runInit(input.session_id!, [uuid]),
      {
        type: 'system',
        subtype: 'compact_boundary',
        compact_metadata: {
          trigger: 'manual',
          pre_tokens: 1000,
          post_tokens: 100,
        },
      },
      { ...result('', [uuid]), local_command: 'compact', num_turns: 0 },
      lifecycle(uuid, 'completed'),
      state('idle'),
    );

    await sent;
    assert.equal(await compact, true);
    assert.equal(await onMain(f, 'compact.md'), true);
  });

test("a turn saves with its own brew running, then the brew's later writes and the next turn's notes are archived together", async (t) => {
  const f = await fixture();
  t.onTestFinished(() => f.coordinator.close());
  const { options } = f.a.sessions.at(-1)!;

  const brew = (status: 'running' | 'completed') =>
    options.onEvent({
      type: 'command',
      command: { id: 'watch', description: 'watch', startedAt: 0, status },
    });

  f.a.onSend = async () => {
    brew('running');

    for (const status of ['running', 'completed'] as const)
      options.onEvent({
        type: 'subagent',
        subagent: { id: 'helper', name: 'helper', kind: 'worker', status },
      });
  };

  await f.coordinator.send('remember-port');
  assert.equal(await f.memory.read(main, await f.note()), 'Use port 4567.');
  const accepted = await f.memory.resolve(main);
  const workspace = f.workspace();
  const earlier = 'global/brew.md';

  f.a.onSend = async () => {
    await writeFile(join(workspace.root, earlier), 'earlier');
    brew('completed');
  };

  await f.coordinator.send('remember:current');
  assert.ok(f.coordinator.snapshot.completedTurn);
  assert.deepEqual(f.coordinator.snapshot.backgroundCommands, []);
  assert.equal(await f.memory.resolve(main), accepted);
  assert.equal(await workspace.revision(), accepted);
  const archive = await onlyMemoryArchive(workspace);
  assert.equal(await readFile(join(archive, earlier), 'utf8'), 'earlier');

  assert.equal(
    await readFile(join(archive, await f.notes()), 'utf8'),
    'current',
  );
});

for (const late of [false, true])
  test(`an unlisted command that writes and exits ${late ? 'after' : 'before'} the clean baseline ${late ? 'blocks' : 'allows'} the next turn's save`, async (t) => {
    const f = await fixture();
    t.onTestFinished(() => f.coordinator.close());
    const { session } = f.a.sessions.at(-1)!;
    const workspace = f.coordinator['workspace']!;
    const begin = workspace.begin.bind(workspace);
    const accepted = await f.memory.resolve(main);
    let running = true;
    Object.defineProperty(session, 'backgroundActive', { get: () => running });

    vi.spyOn(workspace, 'begin').mockImplementationOnce(async (...args) => {
      const baseline = late ? await begin(...args) : undefined;
      await writeFile(join(workspace.root, 'global/brew.md'), 'unlisted');
      running = false;

      return baseline ?? begin(...args);
    });

    await f.coordinator.send('remember:current');
    assert.ok(f.coordinator.snapshot.completedTurn);
    const archive = await onlyMemoryArchive(workspace);

    assert.equal(
      await readFile(join(archive, 'global/brew.md'), 'utf8'),
      'unlisted',
    );

    const current = await f.notes();

    if (late) {
      assert.equal(await f.memory.resolve(main), accepted);
      assert.equal(await readFile(join(archive, current), 'utf8'), 'current');
    } else {
      assert.equal(await accepts(f.memory, 'global/brew.md'), false);
      assert.equal(await f.memory.read(main, current), 'current');
    }
  });

for (const confirmed of [false, true])
  test(`a brew that times out during setup ${confirmed ? 'allows a save after a late exit report' : 'keeps both writers’ notes off main'}`, async (context) => {
    const f = await idleClaude(context);
    const before = await f.published();
    const list = { type: 'system', subtype: 'background_tasks_changed' };
    const task = { task_id: 'brew', run_id: '2' };
    const begin = f.workspace.begin.bind(f.workspace);

    await f.emit({
      ...list,
      tasks: [{ ...task, task_type: 'local_bash', description: 'Write notes' }],
    });

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    await f.emit({ ...list, tasks: [] });

    assert.equal(
      f.coordinator.snapshot.backgroundCommands[0]?.awaitingExit,
      true,
    );

    vi.spyOn(f.workspace, 'begin').mockImplementationOnce(async (...args) => {
      const baseline = await begin(...args);
      vi.advanceTimersByTime(10_000);
      vi.useRealTimers();
      assert.deepEqual(f.coordinator.snapshot.backgroundCommands, []);

      if (confirmed)
        await f.emit({
          ...task,
          type: 'system',
          subtype: 'task_notification',
          status: 'completed',
          output_file: '',
          summary: 'Background command "Write notes" completed (exit code 0)',
        });

      return baseline;
    });

    await turn(f, result('Done.'), async () => {
      if (!confirmed) await note(f, 'brew.md', 'earlier');

      await note(f, 'turn.md', 'current');
    });

    const project = relative(f.workspace.root, f.notes);

    if (confirmed) {
      assert.equal(
        await f.memory.read(main, join(project, 'turn.md')),
        'current',
      );
    } else {
      assert.equal(await f.published(), before);
      const archive = join(await onlyMemoryArchive(f.workspace), project);
      assert.equal(await readFile(join(archive, 'brew.md'), 'utf8'), 'earlier');
      assert.equal(await readFile(join(archive, 'turn.md'), 'utf8'), 'current');
    }
  });

test("a completed turn's notes stay unread and off main while a run Claude Code started is active, and publish when it ends", async (context) => {
  const f = await idleClaude(context);
  const before = await f.published();
  const waiting = overlapped(f);
  const reads = statusReads(f);

  const sent = turn(f, result('Next answer.'), () =>
    note(f, 'turn.md', 'saved by the turn\n'),
  );

  await f.reached(() => waiting);
  const settled = reads.length;
  assert.equal(await f.published(), before);
  assert.equal(f.coordinator.snapshot.phase, 'running');
  await f.emit(result('Done.'), state('idle'));
  await f.reached(() => sent);
  assert.equal(f.coordinator.snapshot.phase, 'idle');
  assert.equal(await onMain(f, 'turn.md'), true);
  assert.equal(await f.dirty(), false);
  assert.ok(reads.length > settled);
  assert.equal(reads.includes(true), false);
});

test('a failed turn and its overlapping run are archived after the writer exits', async (context) => {
  const f = await idleClaude(context);
  const waiting = overlapped(f);
  const reads = statusReads(f);

  const sent = turn(f, failed, () =>
    note(f, 'turn.md', 'written by the turn\n'),
  );

  await f.reached(() => waiting);
  await note(f, 'run.md', 'written by the run\n');
  assert.equal(await f.dirty(), true);
  assert.deepEqual(await archivedWorktrees(f.workspace), []);
  await f.emit(result('Done.'), state('idle'));
  await f.reached(() => sent.catch(() => {}));
  const retained = await onlyMemoryArchive(f.workspace);
  const project = relative(f.workspace.root, f.notes);

  assert.equal(
    await readFile(join(retained, project, 'turn.md'), 'utf8'),
    'written by the turn\n',
  );

  assert.equal(
    await readFile(join(retained, project, 'run.md'), 'utf8'),
    'written by the run\n',
  );

  assert.equal(reads.includes(true), false);
  assert.equal(await onMain(f, 'turn.md'), false);
});

test('an intervening native writer prevents a pending save from being attributed', async (context) => {
  const f = await idleClaude(context);
  const before = await f.published();
  await f.run();
  await note(f, 'brew.md', 'saved before another run\n');
  const waiting = overlapped(f);
  const reads = statusReads(f);
  await f.emit(result('Saved.'), state('idle'));
  await f.reached(() => waiting);
  assert.equal(await f.published(), before);
  assert.equal(await f.dirty(), true);
  await f.emit(result('Done.'), state('idle'));
  await f.eventually('settled', () => f.coordinator.snapshot.phase === 'idle');
  const retained = await onlyMemoryArchive(f.workspace);

  assert.equal(
    await readFile(
      join(retained, relative(f.workspace.root, f.notes), 'brew.md'),
      'utf8',
    ),
    'saved before another run\n',
  );

  assert.equal(await onMain(f, 'brew.md'), false);
  assert.equal(reads.includes(true), false);
});

test("a run that starts while a save publishes is refused its tool calls until the save's outcome is recorded, and the commit reaches main", async (context) => {
  const f = await idleClaude(context);
  const publish = Workspace.prototype.publish;
  const files = f.coordinator['files']!;
  const save = files.save.bind(files);
  const refused: boolean[] = [];
  let publishing = false;
  await f.run();
  await note(f, 'brew.md', 'saved before another run\n');

  vi.spyOn(f.workspace, 'publish').mockImplementationOnce(async function (
    this: Workspace,
    ...args: Parameters<Workspace['publish']>
  ) {
    await f.emit(state('running'));
    refused.push(f.settling());
    publishing = true;

    return publish.apply(this, args);
  });

  vi.spyOn(files, 'save').mockImplementation((record) => {
    if (publishing) refused.push(f.settling());

    return save(record);
  });

  assert.equal(f.settling(), false);
  await f.emit(result('Saved.'), state('idle'));

  await f.eventually(
    'settled',
    () => publishing && f.coordinator.snapshot.phase === 'idle',
  );

  assert.deepEqual(refused, [true, true]);
  assert.equal(f.settling(), false);
  assert.equal(f.coordinator.snapshot.nativeRunning, true);
  assert.equal(await onMain(f, 'brew.md'), true);
});

test("an interrupt while a settlement waits releases it under the run that is still active, and the turn's commit stays off main until a later publication", async (context) => {
  const f = await idleClaude(context);
  const waiting = overlapped(f);
  const reads = statusReads(f);

  const sent = turn(f, result('Next answer.'), () =>
    note(f, 'turn.md', 'saved by the turn\n'),
  );

  await f.reached(() => waiting);
  assert.equal(reads.includes(true), false);
  await f.reached(() => f.coordinator.interrupt());
  await f.reached(() => sent.catch(() => {}));
  assert.equal(f.coordinator.snapshot.phase, 'idle');
  assert.equal(f.coordinator.snapshot.nativeRunning, true);
  assert.equal(await f.dirty(), false);
  assert.equal(await onMain(f, 'turn.md'), false);
  await f.reached(() => f.close());
  assert.equal(await onMain(f, 'turn.md'), true);
});

test('a prompt queued while a settlement waits stays queued after the interrupt that released it, past the end of the run', async (context) => {
  const f = await idleClaude(context);
  const waiting = overlapped(f);
  const sent = turn(f, result('Next answer.'), () => Promise.resolve());
  await f.reached(() => waiting);
  const queued = f.coordinator.send('Later');
  await f.reached(() => f.coordinator.interrupt());
  await f.reached(() => Promise.all([sent, queued]));
  assert.equal(f.coordinator.snapshot.phase, 'idle');
  await f.emit(result('Done.'), state('idle'));
  await f.quiet();
  assert.deepEqual(f.coordinator.snapshot.queue, ['Later']);
  assert.equal((await f.inputs()).length, 2);
});

test('an interrupt before the settlement of an operation a run overlaps holds what was queued, even when the run ends first', async (context) => {
  const f = await idleClaude(context);
  const { settlement } = f.coordinator['link'];
  const run = settlement.run.bind(settlement);
  const reached = Promise.withResolvers<void>();
  const enter = Promise.withResolvers<void>();
  context.onTestFinished(() => enter.resolve());

  vi.spyOn(settlement, 'run').mockImplementationOnce(async (work) => {
    await f.emit(state('running'));
    reached.resolve();
    await enter.promise;

    return run(work);
  });

  const sent = turn(f, result('Next answer.'), () => Promise.resolve());
  await f.reached(() => reached.promise);
  const queued = f.coordinator.send('Later');
  await f.reached(() => f.coordinator.interrupt());
  await f.emit(result('Done.'), state('idle'));
  enter.resolve();
  await f.reached(() => Promise.all([sent, queued]));
  await f.quiet();
  assert.deepEqual(f.coordinator.snapshot.queue, ['Later']);
  assert.equal((await f.inputs()).length, 2);
});

test('an interrupt while a turn finishes under a run that started after its reply holds what was queued', async (context) => {
  const f = await idleClaude(context);
  const commit = Workspace.prototype.commit;
  const finishing = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  context.onTestFinished(() => resume.resolve());

  vi.spyOn(f.workspace, 'commit').mockImplementationOnce(async function (
    this: Workspace,
    ...args: Parameters<Workspace['commit']>
  ) {
    await f.emit(state('running'));
    finishing.resolve();
    await resume.promise;

    return commit.apply(this, args);
  });

  const sent = turn(f, result('Next answer.'), () => Promise.resolve());
  await f.reached(() => finishing.promise);
  assert.equal(f.coordinator['turns'].turnOpen, true);
  const queued = f.coordinator.send('Later');
  await f.reached(() => f.coordinator.interrupt());
  resume.resolve();
  await f.reached(() => Promise.all([sent.catch(() => {}), queued]));
  assert.equal(f.coordinator.snapshot.nativeRunning, true);
  await f.emit(result('Done.'), state('idle'));
  await f.quiet();
  assert.deepEqual(f.coordinator.snapshot.queue, ['Later']);
  assert.equal((await f.inputs()).length, 2);
});

test("the user's interrupt holds the queue only under a run no Witch turn's input started", async (t) => {
  const { coordinator, a } = await fixture();
  t.onTestFinished(() => coordinator.close());
  const link = coordinator['link'];
  const emit = a.sessions.at(-1)!.options.onEvent;
  let owned = false;
  emit({ type: 'running', running: true, turnOwned: true });
  assert.equal(link.settlement.release(), false);
  emit({ type: 'running', running: false });
  assert.equal(link.settlement.release(), false);
  emit({ type: 'running', running: true, pendingTurnOwnership: () => owned });
  // a start beside pending input stays independent until its first init shows the input began it
  assert.equal(link.settlement.release(), true);
  owned = true;
  assert.equal(link.settlement.release(), false);
  emit({ type: 'running', running: false });
  emit({ type: 'running', running: true });
  assert.equal(link.settlement.release(), true);
});

test("the user's interrupt under a run a Witch turn started leaves a settlement waiting until that run ends", async (t) => {
  const { coordinator, a } = await fixture();
  t.onTestFinished(() => coordinator.close());
  const { settlement } = coordinator['link'];
  const emit = a.sessions.at(-1)!.options.onEvent;
  const ran: boolean[] = [];
  emit({ type: 'running', running: true, turnOwned: true });

  const settled = settlement.run((beside, overlapped) => {
    ran.push(beside, overlapped);

    return Promise.resolve();
  });

  await coordinator.interrupt();
  assert.deepEqual(ran, []);
  emit({ type: 'running', running: false });
  await settled;
  assert.deepEqual(ran, [false, false]);
});

test("a turn's run that ends with its connection leaves the next connection's run independent", async (t) => {
  const { coordinator, a } = await fixture();
  t.onTestFinished(() => coordinator.close());
  const link = coordinator['link'];

  a.sessions
    .at(-1)!
    .options.onEvent({ type: 'running', running: true, turnOwned: true });

  await link.disconnect();
  await coordinator.send('Reconnect');
  a.sessions.at(-1)!.options.onEvent({ type: 'running', running: true });
  assert.equal(link.settlement.release(), true);
});

test('an interrupt a committed review handoff refuses leaves the settlement waiting for the run', async (context) => {
  const f = await idleClaude(context);
  const before = await f.published();
  const waiting = overlapped(f);

  const sent = turn(f, result('Next answer.'), () =>
    note(f, 'turn.md', 'saved by the turn\n'),
  );

  await f.reached(() => waiting);

  vi.spyOn(f.coordinator['runtimes'], 'cancelReviewChoice').mockReturnValue(
    false,
  );

  await f.reached(() => f.coordinator.interrupt());
  // a released settlement would hold its mark by now
  assert.equal(f.settling(), false);
  assert.equal(await f.published(), before);
  assert.equal(f.coordinator.snapshot.phase, 'running');
  await f.emit(result('Done.'), state('idle'));
  await f.reached(() => sent);
  assert.equal(await onMain(f, 'turn.md'), true);
});

test('a stop Witch asks itself while a settlement waits leaves it waiting until the run ends', async (context) => {
  const f = await idleClaude(context);
  const before = await f.published();
  const waiting = overlapped(f);
  const reads = statusReads(f);

  const sent = turn(f, result('Next answer.'), () =>
    note(f, 'turn.md', 'saved by the turn\n'),
  );

  await f.reached(() => waiting);
  // a pause, a handoff and a review stop through this, without the user's interrupt
  await f.reached(() => f.coordinator['stopCurrent']());
  assert.equal(await f.published(), before);
  assert.equal(f.coordinator.snapshot.phase, 'running');
  await f.emit(result('Done.'), state('idle'));
  await f.reached(() => sent.catch(() => {}));
  assert.equal(await onMain(f, 'turn.md'), true);
  assert.equal(reads.includes(true), false);
});

test('closing while a settlement waits archives the failed turn for reopening', async (context) => {
  const f = await idleClaude(context);
  const waiting = overlapped(f);

  const sent = turn(f, failed, () =>
    note(f, 'turn.md', 'written by the turn\n'),
  );

  await f.reached(() => waiting);
  await f.reached(() => f.close());
  await sent.catch(() => {});
  const reopened = await f.reopen();
  assert.equal(reopened.snapshot.phase, 'idle');
  const retained = await onlyMemoryArchive(f.workspace);

  assert.equal(
    await readFile(
      join(retained, relative(f.workspace.root, f.notes), 'turn.md'),
      'utf8',
    ),
    'written by the turn\n',
  );

  assert.equal(await onMain(f, 'turn.md'), false);
});

/** a conversation holding a commit that settlement has yet to publish, with the session whose close the test controls. */
async function accepted() {
  const f = await fixture();
  const workspace = f.workspace();
  await workspace.ensureWorktree();
  await writeFile(join(workspace.root, 'accepted.md'), 'accepted\n');
  await workspace.commit('accepted notes');
  const session = f.a.sessions.at(-1)!.session;
  const close = session.close.bind(session);
  const exit = Promise.withResolvers<void>();
  // a real session reports exit only after its process has gone. the fixture starts with exit already resolved.
  Object.defineProperty(session, 'checkoutStopped', { value: exit.promise });

  session.close = async (options) => {
    await close(options);
    exit.resolve();
  };

  return { ...f, before: await f.memory.resolve(main), session };
}

/** a conversation whose worktree holds a captured refusal that has yet to publish and a note written after it. */
async function refusedThenEdited() {
  const f = await fixture();
  const workspace = f.workspace();
  await workspace.ensureWorktree();
  await writeFile(join(workspace.root, 'refused.md'), 'refused\n');

  await workspace.commitCaptured(
    (await workspace.capture())!,
    'refused turn',
    undefined,
    true,
  );

  await writeFile(join(workspace.root, 'later.md'), 'later\n');

  return { ...f, workspace };
}

test('beside an active run settlement leaves an ordinary commit for a later settlement, and still publishes a captured refusal', async (t) => {
  const ordinary = await accepted();
  t.onTestFinished(() => ordinary.coordinator.close());
  const workspace = ordinary.workspace();
  assert.equal(await settleMemory(workspace, true), false);
  assert.equal(await ordinary.memory.resolve(main), ordinary.before);
  await settleMemory(workspace);
  assert.equal(await accepts(ordinary.memory, 'accepted.md'), true);
  const refused = await refusedThenEdited();
  t.onTestFinished(() => refused.coordinator.close());
  await settleMemory(refused.workspace, true);
  assert.equal(await refused.workspace.isDirty(), true);
  assert.equal(await accepts(refused.memory, 'refused.md'), true);
  assert.equal(await accepts(refused.memory, 'later.md'), false);
});

test('close publishes a captured refusal and archives the later draft', async () => {
  const { coordinator, memory, workspace } = await refusedThenEdited();
  await coordinator.close();
  assert.equal(await accepts(memory, 'refused.md'), true);
  assert.equal(await accepts(memory, 'later.md'), false);
  assert.equal(await workspace.isDirty(), false);

  assert.equal(
    await readFile(
      join(await onlyMemoryArchive(workspace), 'later.md'),
      'utf8',
    ),
    'later\n',
  );
});

test('close without a reserved source publishes accepted memory only after the native session has closed', async (t) => {
  const { coordinator, memory, before, session } = await accepted();
  t.onTestFinished(() => coordinator.close());
  const close = session.close.bind(session);
  const entered = Promise.withResolvers<void>();
  const allow = Promise.withResolvers<void>();
  const closed: boolean[] = [];
  const status = Workspace.prototype.status;

  vi.spyOn(Workspace.prototype, 'status').mockImplementation(function (
    this: Workspace,
  ) {
    closed.push(session.closed);

    return status.call(this);
  });

  session.close = async (options) => {
    entered.resolve();
    await allow.promise;
    await close(options);
  };

  const closing = coordinator.close();

  try {
    await entered.promise;
    assert.equal(await memory.resolve(main), before);
    assert.deepEqual(closed, []);
  } finally {
    allow.resolve();
    await closing;
  }

  assert.ok(closed.length > 0 && closed.every(Boolean));
  assert.notEqual(await memory.resolve(main), before);
});

test('close publishes accepted memory when cleanup fails after the native session closed, and reports that failure', async () => {
  const { coordinator, memory, session } = await accepted();
  const link = coordinator['link'];
  const disconnect = link.disconnect.bind(link);

  vi.spyOn(link, 'disconnect').mockImplementationOnce(async (options) => {
    await disconnect(options);

    throw new Error('presence cleanup failed');
  });

  await assert.rejects(coordinator.close(), /presence cleanup failed/);
  assert.equal(session.closed, true);
  assert.equal(await accepts(memory, 'accepted.md'), true);
});

test('close still ends the native session when publishing its disconnect fails, and publishes accepted memory only after', async () => {
  const { coordinator, memory, session } = await accepted();
  const host = coordinator['link']['host'];
  const publish = host.publish.bind(host);
  const status = Workspace.prototype.status;
  const closed: boolean[] = [];
  let failing = true;

  vi.spyOn(host, 'publish').mockImplementation((update) => {
    if (failing && 'skills' in update) {
      failing = false;

      throw new Error('a subscriber failed');
    }

    publish(update);
  });

  vi.spyOn(Workspace.prototype, 'status').mockImplementation(function (
    this: Workspace,
  ) {
    closed.push(session.closed);

    return status.call(this);
  });

  await assert.rejects(coordinator.close(), /a subscriber failed/);
  assert.ok(closed.length > 0 && closed.every(Boolean));
  assert.equal(await accepts(memory, 'accepted.md'), true);
});

test('close publishes accepted memory when the native session reports a cleanup failure after its process exited', async () => {
  const { coordinator, memory, session } = await accepted();
  const close = session.close.bind(session);

  session.close = async (options) => {
    await close(options);

    throw new Error('command cleanup failed');
  };

  await assert.rejects(coordinator.close(), /command cleanup failed/);
  assert.equal(await accepts(memory, 'accepted.md'), true);
});

test('close publishes nothing when the native session fails to close and its process has not exited', async () => {
  const { coordinator, memory, before, session } = await accepted();
  session.close = () => Promise.reject(new Error('the child ignored the stop'));
  await assert.rejects(coordinator.close(), /the child ignored the stop/);
  assert.equal(await memory.resolve(main), before);
});

test('close publishes accepted memory once its second disconnect closes a session the first failed to reach, and reports the first failure', async () => {
  const { coordinator, memory, session } = await accepted();
  const status = Workspace.prototype.status;
  const closed: boolean[] = [];

  vi.spyOn(Workspace.prototype, 'status').mockImplementation(function (
    this: Workspace,
  ) {
    closed.push(session.closed);

    return status.call(this);
  });

  vi.spyOn(coordinator['link'], 'disconnect').mockImplementationOnce(() =>
    Promise.reject(new Error('quiesce failed')),
  );

  await assert.rejects(coordinator.close(), /quiesce failed/);
  assert.ok(closed.length > 0 && closed.every(Boolean));
  assert.equal(await accepts(memory, 'accepted.md'), true);
});

test('close reports both failures when the native cleanup and the publication after it fail', async () => {
  const { coordinator, session } = await accepted();
  const close = session.close.bind(session);
  const publish = vi.spyOn(Workspace.prototype, 'publish');
  publish.mockRejectedValue(new Error('main could not be updated'));

  session.close = async (options) => {
    await close(options);

    throw new Error('command cleanup failed');
  };

  await assert.rejects(
    coordinator.close(),
    /command cleanup failed[^]*main could not be updated/,
  );

  assert.equal(publish.mock.calls.length, 1);
});

test('changing conversations shows the source archive once after installing the selected transcript', async (t) => {
  const f = await accepted();
  t.onTestFinished(() => f.coordinator.close());
  const id = f.coordinator.snapshot.conversation!.id;
  const other = await f.outsider();
  await writeFile(join(other.root, 'accepted.md'), 'accepted outside\n');
  await other.commit('outside edit');
  await other.publish();
  await f.coordinator.newConversation();
  assert.equal(f.coordinator.snapshot.error, undefined);

  const notices = () =>
    f.coordinator.snapshot.items.filter(({ text }) =>
      text?.startsWith('Memory archive ' + id),
    );

  assert.equal(notices().length, 1);

  assert.equal(
    await readFile(
      join(await onlyMemoryArchive(f.workspace(id)), 'accepted.md'),
      'utf8',
    ),
    'accepted\n',
  );

  assert.equal((await f.workspace(id).status()).ahead, 0);
  await f.coordinator.selectConversation(id);
  assert.equal(notices().length, 0);
});

test('changing conversations publishes the accepted memory the old one leaves, only after its native session has closed', async (t) => {
  const { coordinator, memory, before, session } = await accepted();
  t.onTestFinished(() => coordinator.close());
  const status = Workspace.prototype.status;
  const closed: boolean[] = [];

  vi.spyOn(Workspace.prototype, 'status').mockImplementationOnce(function (
    this: Workspace,
  ) {
    closed.push(session.closed);

    return status.call(this);
  });

  await coordinator.newConversation();
  assert.ok(closed.length > 0 && closed.every(Boolean));
  assert.notEqual(await memory.resolve(main), before);
  assert.equal(await accepts(memory, 'accepted.md'), true);
});

test('close publishes accepted memory after an earlier disconnect timed out on cleanup once its process had exited, and keeps that error', async () => {
  const { coordinator, memory, session } = await accepted();
  const link = coordinator['link'];
  const close = session.close.bind(session);

  session.close = async (options) => {
    await close(options);

    throw new NativeStopTimeout();
  };

  await assert.rejects(link.disconnect(), /shutdown timed out/);
  await coordinator.close().catch(() => {});
  assert.match(link.shutdownError!.message, /shutdown timed out/);
  assert.equal(await accepts(memory, 'accepted.md'), true);
});

test('close publishes nothing once a connect failed with a native process nothing watched exit', async () => {
  const { coordinator, a, memory, workspace: active } = await fixture();
  const before = await memory.resolve(main);
  const workspace = active();
  await coordinator['link'].disconnect();

  a.beforeConnect = async () => {
    await writeFile(join(workspace.root, 'accepted.md'), 'accepted\n');
    await workspace.commit('unpublished notes');

    throw new NativeStopTimeout();
  };

  await coordinator.send('Reconnect').catch(() => {});
  assert.ok(coordinator['link'].shutdownError);
  await coordinator.close().catch(() => {});
  assert.equal(await memory.resolve(main), before);
});

/** a /review whose source Witch stops for a model choice on the other runtime, as a self-started run starts under the stopped review's settlement. */
async function handoffUnderRun(t: Parameters<typeof harness>[0]) {
  const h = await harness(t);
  const held = Promise.withResolvers<void>();
  const stopped = Promise.withResolvers<void>();
  const dispatched = Promise.withResolvers<void>();
  const runtimes = h.coordinator['runtimes'];
  const { settlement } = h.coordinator['link'];
  const handoff = runtimes.reviewHandoff.bind(runtimes);
  const run = settlement.run.bind(settlement);

  const running = (running: boolean) =>
    h.claude.sessions.at(-1)!.options.onEvent({ type: 'running', running });

  h.state.hold = held.promise;
  h.state.during = () => Promise.resolve(dispatched.resolve());

  // the handoff commits to its choice until these both settle
  vi.spyOn(runtimes, 'reviewHandoff').mockImplementation((selection, hold) =>
    handoff(selection, {
      ...hold,
      stop: async () => {
        await Promise.all([hold.stop(), hold.settling]);
        stopped.resolve();
      },
    }),
  );

  const reviewing = h.coordinator.review('plan.md');

  t.onTestFinished(async () => {
    running(false);
    held.resolve();
    await reviewing.catch(() => {});
  });

  await dispatched.promise;

  vi.spyOn(settlement, 'run').mockImplementationOnce((work) => {
    running(true);

    return run(work);
  });

  const switching = h.coordinator
    .selectModel({ agent: 'codex', id: 'codex-model' })
    .catch(() => {});

  await stopped.promise;
  // the handoff's own wait on the same promises resumes after this one
  await setImmediate();

  return { h, running, switching, reviewing };
}

test('a model choice on another runtime can be cancelled once its stopped source waits for a self-started run, which keeps the wait until then', async (t) => {
  const { h, switching } = await handoffUnderRun(t);
  assert.notEqual(h.coordinator.snapshot.phase, 'idle');
  await h.coordinator.interrupt();
  await switching;
  assert.equal(h.coordinator.snapshot.phase, 'idle');
  assert.equal(h.coordinator.snapshot.conversation?.agent, 'claude');
  assert.equal(h.coordinator.snapshot.pendingModel, undefined);
  assert.equal(h.codex.sessions.length, 0);
});

test('a model choice on another runtime left alone hands off once the self-started run its source waited for ends', async (t) => {
  const { h, running, switching } = await handoffUnderRun(t);
  assert.equal(h.codex.sessions.length, 0);
  running(false);
  await switching;
  assert.equal(h.coordinator.snapshot.conversation?.agent, 'codex');
});

test('close publishes nothing once an earlier disconnect left the native shutdown unconfirmed', async (t) => {
  const { coordinator, memory, before, session } = await accepted();
  t.onTestFinished(() => coordinator.close().catch(() => {}));
  session.close = () => Promise.reject(new NativeStopTimeout());
  await assert.rejects(coordinator['link'].disconnect(), /shutdown timed out/);
  await coordinator.close().catch(() => {});
  assert.equal(await memory.resolve(main), before);
});

test("a released settlement keeps the writer's approval reachable until archival can run", async (context) => {
  const f = await idleClaude(context);
  const waiting = overlapped(f);
  const sent = turn(f, failed, () => note(f, 'turn.md', 'saved by the turn\n'));
  await f.reached(() => waiting);

  await f.emit({
    type: 'control_request',
    request_id: 'ask',
    request: {
      subtype: 'can_use_tool',
      tool_name: 'Bash',
      input: { command: 'true' },
      tool_use_id: 'ask',
    },
  });

  await f.eventually(
    'the request',
    () => !!f.coordinator.snapshot.requests.length,
  );

  await f.reached(() => f.coordinator.interrupt());
  await f.reached(() => sent.catch(() => {}));
  assert.equal(f.coordinator.snapshot.requests.length, 1);
  assert.deepEqual(await archivedWorktrees(f.workspace), []);

  await f.coordinator.respond(f.coordinator.snapshot.requests[0]!.id, {
    decision: 'accept',
  });

  const wire = join(f.cwd, 'wire.jsonl');

  await written(
    wire,
    async () =>
      (await readFile(wire, 'utf8'))
        .split('\n')
        .some(
          (line) =>
            line.includes('"control_response"') && line.includes('"ask"'),
        ),
    context.signal,
  );

  await f.emit(result('Done.'), state('idle'));

  await f.eventually(
    'archive after the writer exits',
    async () =>
      (await archivedWorktrees(f.workspace)).length === 1 &&
      (await quiescent(f.coordinator)),
  );

  assert.equal(
    await readFile(
      join(
        await onlyMemoryArchive(f.workspace),
        relative(f.workspace.root, f.notes),
        'turn.md',
      ),
      'utf8',
    ),
    'saved by the turn\n',
  );

  assert.equal(await onMain(f, 'turn.md'), false);
});
