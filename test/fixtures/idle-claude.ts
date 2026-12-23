import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { setImmediate as tick } from 'node:timers/promises';
import { vi, type TestContext } from 'vitest';
import type { SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { Coordinator } from '../../src/core/coordinator.js';
import { main } from '../../src/memory/names.js';
import { StateStore } from '../../src/persistence/store.js';
import { result, state } from './claude-background.js';
import {
  frameWriter,
  jsonLines,
  launcher,
  stubClaudeSideQueries,
} from './claude-adapter.js';
import { hookCalls } from './claude-hooks.js';
import { quiescent } from './coordinator.js';
import { seededMemory } from './seeded-memory.js';
import { scratch } from './scratch.js';
import { onChange, unlessAborted, written } from './within.js';

export const failed = {
  ...result('Failed.'),
  subtype: 'error_during_execution',
  is_error: true,
  errors: ['Failed.'],
};

/**
 * an idle conversation on the scripted Claude, after a first turn that wrote no notes. a timed-out test's body keeps
 * running, so the waits, emits and gate awaits returned here start nothing once its own test aborts and stop waiting
 * when it does, though a frame write already underway can finish. the body's other awaits don't.
 */
export async function idleClaude(
  { signal, onTestFinished }: TestContext,
  editFile?: (file: string) => Promise<void>,
) {
  /** runs `start` unless the test has aborted, and rejects once it aborts, even if the work settles afterwards. */
  const reached = async (start: () => Promise<unknown>): Promise<void> => {
    signal.throwIfAborted();
    await unlessAborted(start(), signal);
    signal.throwIfAborted();
  };

  const root = await scratch('witch-background-memory-');
  const project = join(root, 'project');
  await mkdir(project);
  const store = await StateStore.open(join(root, 'state'));
  const memory = await seededMemory(join(root, 'memory.git'));
  const source = await launcher('background');
  stubClaudeSideQueries(source.adapter);
  const skills = new Set<string>();
  const waiting = new Map<string, (received: boolean) => void>();
  const connect = source.adapter.connect.bind(source.adapter);
  let memorySettling: (() => boolean) | undefined;

  vi.spyOn(source.adapter, 'connect').mockImplementation((options) => {
    memorySettling = options.memorySettling;

    return connect({
      ...options,
      onEvent: (event) => {
        options.onEvent(event);

        if (event.type === 'skills' && event.skills[0]) {
          const { name } = event.skills[0];
          skills.add(name);
          waiting.get(name)?.(true);
        }
      },
    });
  });

  signal.throwIfAborted();

  const coordinator = new Coordinator(
    store,
    memory,
    [{ adapter: source.adapter, executable: '/fake/claude' }],
    undefined,
    editFile,
  );

  const reading = new Set<() => void>();

  const eventually = async (
    what: string,
    predicate: () => boolean | Promise<boolean>,
  ) => {
    await onChange(
      (notify) => {
        const off = coordinator.subscribe(notify);
        reading.add(notify);

        return () => {
          reading.delete(notify);
          off();
        };
      },
      async () => {
        // admission and the worktree read settle in continuations of the observed events.
        await tick();
        signal.throwIfAborted();

        return predicate();
      },
      signal,
    ).catch((cause: unknown) => {
      signal.throwIfAborted();

      throw new Error(`Failed waiting for ${what}`, { cause });
    });
  };

  let closing: Promise<void> | undefined;
  // a second close returns before the first finishes, so the test and its hook share one
  const close = () => (closing ??= coordinator.close());
  // a timed-out body may never resume to run its own cleanup. vitest runs finish hooks in reverse order, so a gate
  // a test registers afterwards releases before this close waits on it
  onTestFinished(close);
  await coordinator.initialize(project);
  await coordinator.selectModel({ agent: 'claude', id: 'claude-fable-5-2' });
  const initial = coordinator.send('Start the brew');
  await eventually('initial native result', () => skills.has('result-1'));
  // setup or the first turn can replace a Claude that exited, so the exit check and diagnostics watch the latest one
  const child = source.children.at(-1)!;

  const barrier = frameWriter(
    source.cwd,
    (name) => {
      signal.throwIfAborted();

      if (skills.has(name)) return true;

      const failure = () =>
        new Error('the scripted Claude exited before its barrier');

      if (child.exitCode !== null || child.signalCode !== null) throw failure();

      const received = Promise.withResolvers<boolean>();
      const closed = () => received.reject(failure());
      const aborted = () => received.reject(signal.reason);
      waiting.set(name, received.resolve);
      child.once('close', closed);
      signal.addEventListener('abort', aborted, { once: true });

      return received.promise.finally(() => {
        waiting.delete(name);
        child.off('close', closed);
        signal.removeEventListener('abort', aborted);
      });
    },
    child,
    signal,
  );

  const emit = (...frames: object[]) => reached(() => barrier(...frames));
  const { hook } = await hookCalls(source.cwd, barrier);

  /** the session's answer to a tool call of the main agent, through its tool guards. */
  const preToolUse = (input: object) => {
    signal.throwIfAborted();

    return unlessAborted(hook('PreToolUse', 1, input), signal);
  };

  /** another conversation's workspace, for publishing to main from outside. */
  const outsider = async () => {
    const id = randomUUID();
    const directory = join(root, 'state', 'conversations', id);
    await mkdir(directory, { recursive: true });
    const other = memory.workspace(directory, id);
    await other.ensureWorktree();
    await other.scope(project);

    return other;
  };

  await emit(state('idle'));
  await initial;

  // a run that starts while the first turn still settles is left for recovery
  await eventually(
    'idle after the first turn',
    () => coordinator.snapshot.phase === 'idle',
  );

  const [, notes] = await coordinator.memoryDirectories();
  // the coordinator replaces its workspace only on opening a conversation, so its spies stay with this test
  const workspace = coordinator['workspace']!;

  // isClean starts isDirty after exists resolves. a clean read at the end can finish without a snapshot.
  const observe = (method: 'exists' | 'isDirty') => {
    const read = workspace[method].bind(workspace);

    return vi.spyOn(workspace, method).mockImplementation(() =>
      read().finally(() => {
        for (const notify of reading) notify();
      }),
    );
  };

  observe('exists');
  const reads = observe('isDirty');

  /** starts a run with no turn open and waits for the coordinator's read of the worktree at its start. */
  const run = async () => {
    const read = reads.mock.calls.length;
    await emit(state('running'));
    const current = coordinator['runs'].current;
    assert.ok(current);
    await reached(() => current.clean);
    // the coordinator turns a failed read into a dirty start. let the test see the original failure.
    const settled = reads.mock.settledResults[read];

    if (settled?.type === 'rejected') throw settled.value;

    assert.equal(settled?.type, 'fulfilled');
  };

  const published = () => memory.resolve(main);

  const dirty = async () =>
    (await memory.git(notes!, ['status', '--porcelain'])).trim() !== '';

  /** the prompts the scripted Claude took, without the Witch context messages that go ahead of typed ones. */
  const inputs = async () =>
    (
      (await jsonLines(join(source.cwd, 'inputs.jsonl'))) as SDKUserMessage[]
    ).filter(({ shouldQuery }) => shouldQuery !== false);

  /** waits until the scripted Claude sessions have recorded `count` inputs between them, then checks there are exactly `count` and the last matches `prompt`. */
  const delivered = (count: number, prompt: RegExp) =>
    reached(async () => {
      await written(
        join(source.cwd, 'inputs.jsonl'),
        async () => (await inputs()).length >= count,
        signal,
      );

      const received = (await inputs()) as { message: { content: string } }[];
      assert.equal(received.length, count);
      assert.match(received[count - 1]!.message.content, prompt);
    });

  /** waits until the coordinator has acted on every event so far. */
  const quiet = () =>
    eventually('the coordinator settles', async () => {
      const delivery = coordinator['delivery'];

      for (;;) {
        // a drain can finish without publishing another snapshot, even during the idle check.
        const before = delivery.drained;

        if (await quiescent(coordinator)) return true;

        const pending = before ?? delivery.drained;

        if (!pending) return false;

        await unlessAborted(pending, signal);
      }
    });

  /** closes this coordinator and opens the conversation again on a new one, as a restart does. */
  const reopen = async () => {
    await close();

    // a new scripted Claude would replay the frames the closed one already read
    for (const file of await readdir(source.cwd))
      if (/^events-\d+\.json$/.test(file)) await rm(join(source.cwd, file));

    const reopened = new Coordinator(store, memory, [
      { adapter: source.adapter, executable: '/fake/claude' },
    ]);

    onTestFinished(() => reopened.close());
    await reopened.initialize(project, { continue: true });

    return reopened;
  };

  /** the reasons notices give for notes a self-started run left unsaved. */
  const unsaved = () =>
    coordinator.snapshot.items.flatMap(({ kind, text }) => {
      const reason =
        kind === 'notice' &&
        /^Claude Code's notes from its own run wait for recovery: (.*)\.$/.exec(
          text,
        )?.[1];

      return reason ? [reason] : [];
    });

  /** the message of the commit an accepted recovery put on `main`. */
  const recovered = async () =>
    (
      await memory.git(memory.root, ['log', '-1', '--format=%B', main])
    ).trimEnd();

  return {
    coordinator,
    memory,
    /** whether the latest Claude session is told to refuse the tool calls no turn owns while memory settles. */
    settling: () => !!memorySettling?.(),
    emit,
    preToolUse,
    outsider,
    eventually,
    reached,
    run,
    workspace,
    notes: notes!,
    published,
    dirty,
    inputs,
    delivered,
    quiet,
    child,
    children: source.children,
    close,
    reopen,
    recovered,
    unsaved,
  };
}
