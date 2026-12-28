import { spawn } from 'node:child_process';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { setImmediate } from 'node:timers/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CodexAdapter } from '../../src/agents/codex/adapter.js';
import { readLines } from '../../src/agents/stderr.js';
import type { readContextCatalog } from '../../src/agents/codex/compaction-policy.js';
import type {
  AgentEvent,
  AgentSession,
  CommandMark,
  SessionOptions,
} from '../../src/agents/types.js';
import type { RpcMessage } from '../../src/agents/codex/json-rpc.js';
import { writeJson } from '../../src/persistence/json.js';
import { eventLog, onChange, within } from './within.js';
import { writeMarker } from './codex-markers.js';
import type { Coordinator } from '../../src/core/coordinator.js';
import { scratch } from './scratch.js';
import type { ControlBinding } from '../../src/persistence/control.js';
import type { CommandPrefixes } from '../../src/agents/tool-title.js';

const codex = fileURLToPath(new URL('./codex.mjs', import.meta.url));

/** protocol-only fixtures omit the separate native model-window catalog. */
export const unreportedContextCatalog: typeof readContextCatalog =
  async () => ({ models: [] });

export async function fixture(
  onEvent: (event: AgentEvent) => void = () => {},
  {
    effort,
    resume,
    mode,
    signal,
    mark,
    familiarBinding,
    commandPrefixes,
    familiarCleanup,
    familiarOwner,
    onClient,
    onServer,
    onAnswerProcess,
    onAnswerUsage,
    model,
    automaticCompaction,
    configuration,
    contextCatalog,
    contextWindow,
    autoReview,
    requiredHumanApproval,
    lean,
    reviewControlDirectory,
    warningStateRoot,
    permissionScript,
  }: Pick<
    SessionOptions,
    | 'requiredHumanApproval'
    | 'autoReview'
    | 'lean'
    | 'reviewControlDirectory'
    | 'warningStateRoot'
  > & {
    /** written as the fixture's `permissions.json`. */
    permissionScript?: Record<string, unknown>;
    effort?: string;
    resume?: string;
    mode?: string;
    signal?: AbortSignal;
    mark?: CommandMark;
    familiarBinding?: ControlBinding;
    commandPrefixes?: CommandPrefixes;
    familiarCleanup?: SessionOptions['familiarCleanup'];
    familiarOwner?: SessionOptions['familiarOwner'];
    onClient?: (message: RpcMessage) => void;
    onServer?: (message: RpcMessage) => void;
    onAnswerProcess?: SessionOptions['onAnswerProcess'];
    onAnswerUsage?: SessionOptions['onAnswerUsage'];
    model?: string;
    automaticCompaction?: true;
    configuration?: Record<string, unknown>;
    contextCatalog?: typeof readContextCatalog;
    contextWindow?: SessionOptions['contextWindow'];
  } = {},
) {
  const cwd = await scratch('witch-codex-');

  if (configuration) await writeJson(join(cwd, 'config.json'), configuration);

  if (permissionScript)
    await writeJson(join(cwd, 'permissions.json'), permissionScript);

  let child: ChildProcessWithoutNullStreams;
  const files = eventLog<string>();
  const { events, record, received } = eventLog<AgentEvent>();

  const adapter = new CodexAdapter((_, directory, signal) => {
    child = spawn(process.execPath, [codex, ...(mode ? [mode] : [])], {
      cwd: directory,
      stdio: ['pipe', 'pipe', 'pipe', 'ipc'],
      signal,
    }) as ChildProcessWithoutNullStreams;

    child.on('message', files.record);

    if (onServer)
      readLines(child.stdout, (line) =>
        onServer(JSON.parse(line) as RpcMessage),
      );

    if (onClient) {
      const write = child.stdin.write;

      child.stdin.write = (...args) => {
        onClient(JSON.parse(args[0] as string) as RpcMessage);

        return Reflect.apply(write, child.stdin, args) as boolean;
      };
    }

    return child;
  }, contextCatalog ?? unreportedContextCatalog);

  const session = await adapter.connect({
    cwd,
    executable: 'codex',
    autoReview,
    requiredHumanApproval,
    lean,
    reviewControlDirectory,
    model,
    contextWindow,
    automaticCompaction,
    effort,
    resume,
    signal,
    memoryDirectories: ['/shared/global', '/shared/project'],
    warningStateRoot,
    onEvent(event) {
      record(event);
      onEvent(event);
    },
    onProcess: async () => {},
    onAnswerProcess,
    onAnswerUsage,
    mark,
    familiarBinding,
    commandPrefixes,
    familiarCleanup,
    familiarOwner,
  });

  return {
    session,
    cwd,
    child: child!,
    adapter,
    events,
    received,
    emit: frameWriter(cwd, (text) =>
      received((event) => event.type === 'notice' && event.text === text, text),
    ),
    written: (path: string, signal?: AbortSignal) =>
      files.received((name) => name === path, signal ?? path),
  };
}

/** lets a held fixture event go, so a reverted guard can't hang cleanup. */
export async function close(session: AgentSession, cwd: string) {
  await writeMarker(cwd, 'release');
  await session.close();
}

/** stops the session's command registry, as a close does before the native stream drains. */
export function stopCommands(session: AgentSession): void {
  void (
    session as unknown as { commands: { stop(): unknown } }
  ).commands.stop();
}

export const commandFrame = (
  id: string,
  turnId = 'turn-1',
  threadId = 'native-thread',
  status = 'inProgress',
  exitCode = 0,
): RpcMessage => ({
  method: status === 'inProgress' ? 'item/started' : 'item/completed',
  params: {
    threadId,
    turnId,
    item: {
      type: 'commandExecution',
      id,
      command: `provisional ${id}`,
      source: 'agent',
      processId: null,
      cwd: '/fixture',
      status,
      aggregatedOutput: status === 'inProgress' ? null : 'finished\n',
      exitCode: status === 'inProgress' ? null : exitCode,
    },
  },
});

export const turnFrame = (
  id = 'turn-1',
  status = 'completed',
  threadId = 'native-thread',
): RpcMessage => ({
  method: status === 'inProgress' ? 'turn/started' : 'turn/completed',
  params: { threadId, turn: { id, items: [], status, error: null } },
});

/** wait for the consumer to process the notice following the entire batch. */
function frameWriter(
  cwd: string,
  noticed: (text: string) => Promise<unknown>,
): (...frames: RpcMessage[]) => Promise<void> {
  let sequence = 0;

  return async (...frames) => {
    const index = ++sequence;
    const text = `fixture barrier ${index}`;

    await writeMarker(cwd, `events-${index}.json`, [
      ...frames,
      {
        method: 'error',
        params: { error: { message: text }, willRetry: true },
      },
    ]);

    await noticed(text);
  };
}

export function coordinatorFrames(cwd: string, coordinator: Coordinator) {
  return frameWriter(cwd, (text) =>
    onChange(
      coordinator.subscribe,
      () =>
        coordinator.snapshot.items.some(
          (item) => item.kind === 'notice' && item.text === text,
        ),
      text,
    ),
  );
}

export async function controlledFixture(
  mode = 'brews',
  commandPrefixes?: CommandPrefixes,
  familiarBinding?: ControlBinding,
) {
  const context = await fixture(undefined, {
    mode,
    commandPrefixes,
    familiarBinding,
  });

  const { session, cwd, events } = context;

  const emit = async (...batch: RpcMessage[]) => {
    await context.emit(...batch);
    await session.skills();
  };

  const reply = async (index: number, response: unknown, kind = 'list') => {
    await context.written(`${kind}-${index}.json`);
    await writeMarker(cwd, `${kind}-reply-${index}.json`, response);
    await context.written(`${kind}-replied-${index}`);
    await emit();
  };

  return {
    ...context,
    emit,
    reply,
    commands: () =>
      events.flatMap((e) => (e.type === 'command' ? [e.command] : [])),
  };
}

/** options for a fixture, and a promise that settles once the adapter's reader has taken the reply to the first `method` request. */
export function replyTo(method: string) {
  const done = Promise.withResolvers<void>();
  let id: RpcMessage['id'];

  return {
    onClient(message: RpcMessage) {
      if (message.method === method) id ??= message.id;
    },
    onServer(message: RpcMessage) {
      if (
        id !== undefined &&
        message.id === id &&
        message.method === undefined &&
        ('result' in message || 'error' in message)
      )
        done.resolve();
    },
    get replied() {
      return within(done.promise, 3000, `the ${method} reply`).then(() =>
        setImmediate(),
      );
    },
  };
}
