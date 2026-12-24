import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { promisify } from 'node:util';
import type { AgentSession } from '../../src/agents/types.js';
import { Coordinator } from '../../src/core/coordinator.js';
import type { ConversationRecord } from '../../src/core/state.js';
import { ConversationStore, StateStore } from '../../src/persistence/store.js';
import { FixtureAgent } from './agent.js';
import { hookedGit, passThrough } from './git.js';
import { scratch } from './scratch.js';
import { seededMemory } from './seeded-memory.js';
import { EmptyMemory } from './empty-memory.js';
import { ephemeralFiles } from './ephemeral-files.js';
import { record } from './store.js';

export function activity(): ConversationRecord['activity'] {
  return {
    id: 'stale-turn',
    agent: 'a',
    kind: 'turn',
    baseRevision: 'unknown',
    startedAt: new Date().toISOString(),
  };
}

/** holds the save after the session's first turn returns, where only Witch's settlement keeps the turn running. */
export function holdSettlement(session: AgentSession) {
  const entered = Promise.withResolvers<void>();
  const held = Promise.withResolvers<void>();
  const save = ConversationStore.prototype.save;
  let armed: boolean | undefined;
  const send = session.send.bind(session);

  session.send = async (...args) => {
    const result = await send(...args);
    armed ??= true;

    return result;
  };

  ConversationStore.prototype.save = function (record) {
    if (!armed) return save.call(this, record);

    armed = false;
    entered.resolve();

    return held.promise.then(() => save.call(this, record));
  };

  return {
    entered: entered.promise,
    release: () => held.resolve(),
    fail: (error: Error) => held.reject(error),
    /** releases a pending hold, so close() can't wait on it. */
    restore: () => {
      held.resolve();
      ConversationStore.prototype.save = save;
    },
  };
}

export async function readRecord(
  root: string,
  id: string,
): Promise<ConversationRecord> {
  return JSON.parse(
    await readFile(
      join(root, 'state', 'conversations', id, 'state.json'),
      'utf8',
    ),
  ) as ConversationRecord;
}

/** the model-choice notices a conversation saved; its coordinator must be closed so the history is flushed. */
export async function savedModelNotices(
  store: StateStore,
  id: string,
): Promise<string[]> {
  const history = await readFile(
    join(store.root, 'conversations', id, 'history.jsonl'),
    'utf8',
  );

  return history
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { kind: string; text: string })
    .filter(
      ({ kind, text }) =>
        kind === 'notice' && /^Model (choice|applied)/.test(text),
    )
    .map(({ text }) => text);
}

export async function fixture(
  editFile?: ConstructorParameters<typeof Coordinator>[4],
  /** runs before the launch connects. */
  prepare?: (a: FixtureAgent, b: FixtureAgent) => void,
  unit = false,
  changes?: ConstructorParameters<typeof Coordinator>[6],
  projectName = 'project',
) {
  const root = await scratch('witch-coordinator-');

  if (unit) ephemeralFiles(root);

  const project = join(root, projectName);
  await mkdir(project);
  const store = await StateStore.open(join(root, 'state'));
  const hook = { current: passThrough };
  const memoryRoot = join(store.root, 'memory.git');

  const memory = unit
    ? new EmptyMemory(memoryRoot)
    : await seededMemory(memoryRoot, hookedGit(hook));

  const a = new FixtureAgent('a');
  const b = new FixtureAgent('b');
  const agents = [a, b].map((adapter) => ({ adapter, executable: adapter.id }));
  const tracked: number[] = [];
  /** the activity the coordinator reports to the job watch, once per change. */
  const active: boolean[] = [];

  const jobs = {
    track: (group: number) => {
      tracked.push(group);
    },
    setActive: (value: boolean) => {
      if (active.at(-1) !== value) active.push(value);
    },
    environment: {},
  };

  // a directory of its own, so a staging path shows which directory the coordinator forwarded
  const staging = join(root, 'staging');
  await mkdir(staging);

  const coordinator = new Coordinator(
    store,
    memory,
    agents,
    jobs,
    editFile,
    undefined,
    changes,
    { staging },
  );

  prepare?.(a, b);
  await coordinator.initialize(project);

  const workspace = (id = coordinator.snapshot.conversation!.id) =>
    memory.workspace(join(root, 'state', 'conversations', id), id);

  const note = async () =>
    `${(await memory.scopePaths(project)).project}/MEMORY.md`;

  const notes = async () =>
    `${(await memory.scopePaths(project)).project}/notes.md`;

  const git = (...args: string[]) =>
    promisify(execFile)('git', ['-C', project, ...args]);

  /** another conversation's workspace, for publishing to main from outside. */
  const outsider = async (id = randomUUID()) => {
    await mkdir(join(root, 'state', 'conversations', id), { recursive: true });
    const other = workspace(id);
    await other.ensureWorktree();
    await other.scope(project);

    return other;
  };

  /** a second instance continuing the project's conversation, as `witch -c` does. */
  const reopen = async () => {
    const reopened = new Coordinator(store, memory, agents);

    try {
      await reopened.initialize(project, { continue: true });
    } catch (error) {
      await reopened.close();

      throw error;
    }

    return reopened;
  };

  return {
    coordinator,
    store,
    memory,
    hook,
    a,
    b,
    root,
    staging,
    project,
    workspace,
    note,
    notes,
    git,
    outsider,
    reopen,
    tracked,
    active,
    jobs,
  };
}

/** unit cases keep real state files; memory publication and disk durability require the real fixture. */
export function unitFixture(
  editFile?: Parameters<typeof fixture>[0],
  prepare?: Parameters<typeof fixture>[1],
) {
  return fixture(editFile, prepare, true);
}

/** a conversation whose branch holds an unpublished commit, made after any launch sweep. */
export async function stranded(
  context: Awaited<ReturnType<typeof fixture>>,
  files: Record<string, string>,
  cwd = context.project,
) {
  const { store, workspace } = context;
  const created = await store.create(record(randomUUID(), cwd));
  const id = created.record.id;
  await created.append({ id: 'n', kind: 'notice', text: 'Earlier', cwd });
  const memory = workspace(id);
  await memory.ensureWorktree();

  for (const [path, text] of Object.entries(files)) {
    await mkdir(join(memory.root, path, '..'), { recursive: true });
    await writeFile(join(memory.root, path), text);
  }

  await memory.commit(`chore(memory): save notes\n\nconversation: ${id}`);

  return { id, files: created, memory };
}

/** whether no operation, run save or prompt delivery is in flight, before and after an event-loop turn, so every decision an earlier event or a settled promise's continuation started has been made. */
export async function quiescent(coordinator: Coordinator): Promise<boolean> {
  const internals = coordinator as unknown as {
    task?: Promise<unknown>;
    runSave?: object;
    delivery: { drained?: Promise<void> };
  };

  const idle = () =>
    !internals.task && !internals.runSave && !internals.delivery.drained;

  if (!idle()) return false;

  await setImmediate();

  return idle();
}

/** resolves once a published snapshot satisfies `ready`, without a polling cap a loaded run can outlast. */
export const when = (coordinator: Coordinator, ready: () => boolean) =>
  new Promise<void>((resolve) => {
    const check = () => {
      if (!ready()) return;

      off();
      resolve();
    };

    const off = coordinator.subscribe(check);
    check();
  });

/** whether a memory settlement has met an active native run since this call, which it waits out. */
export function settlementWaited(coordinator: Coordinator): () => boolean {
  const { settlement } = coordinator['link'];
  const run = settlement.run.bind(settlement);
  let waited = false;

  settlement.run = (work) => {
    waited ||= !!coordinator.snapshot.nativeRunning;

    return run(work);
  };

  return () => waited;
}

export const notices = (coordinator: Coordinator) =>
  coordinator.snapshot.items
    .filter(({ kind }) => kind === 'notice')
    .map(({ text }) => text);

/** each turn's prompt and spell, in the order the agent got them. */
export const turns = (a: FixtureAgent) =>
  a.inputs.map(({ prompt, skill }) => [prompt, skill]);

/** resolves once the running operation awaits the pending model change; `await` calls a returned thenable's `then`, which a native promise hides. */
export function awaitedModelChange(coordinator: Coordinator): Promise<void> {
  const change = (coordinator as unknown as { changingModel: Promise<void> })
    .changingModel;

  const awaited = Promise.withResolvers<void>();

  change.catch = (onRejected) => {
    const caught = Promise.prototype.catch.call(change, onRejected);

    return {
      then: (...args: Parameters<typeof caught.then>) => {
        awaited.resolve();

        return caught.then(...args);
      },
    } as typeof caught;
  };

  return awaited.promise;
}
