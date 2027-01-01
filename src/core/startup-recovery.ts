import type { AgentRegistration } from '../agents/registry.js';
import { realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { errorMessage, failureOf } from '../errors.js';
import { branchOf } from '../memory/names.js';
import type { Memory, MemoryScope } from '../memory/memory.js';
import {
  hasMemoryArchive,
  pendingMemoryArchives,
} from '../memory/recovery-archive.js';
import type { Workspace } from '../memory/workspace.js';
import {
  conversationsPath,
  LockedElsewhere,
  recordPath,
} from '../persistence/store.js';
import type {
  ConversationStore,
  RecordScan,
  StateStore,
} from '../persistence/store.js';
import { nativeProcessKeys } from '../persistence/process.js';
import { startupMoves } from './repository/move-repair.js';
import { adoptionOnOpen } from './activity.js';
import type { SessionLink } from './session-link.js';
import type { ConversationOutput } from './conversation-output.js';
import {
  settleMemory,
  type memoryArchiveNotices,
} from './memory-settlement.js';
import { createConversation } from './state.js';
import type { Conversation, ConversationRecord } from './state.js';
import type { StartupTiming } from './startup-timing.js';

export interface Launch {
  continue?: boolean;
  conversation?: string;
  /** marks the steps up to the opened conversation. */
  timing?: StartupTiming;
}

interface Recovery {
  store: StateStore;
  memory: Memory;
  remaining: ConversationRecord[];
  showArchives: ReturnType<typeof memoryArchiveNotices>;
  notice: ConversationOutput['notice'];
}

/** move repair, launch selection and recovery share one scan of the conversation records. */
export async function launchConversation(
  recovery: Recovery,
  agents: readonly AgentRegistration[],
  directory: string,
  { continue: resume, conversation, timing }: Launch,
  host: {
    open(target: { id: string } | { create: Conversation }): Promise<{
      scope: MemoryScope;
      workspace: Workspace;
      record: ConversationRecord;
    }>;

    link: SessionLink;
    settle(report?: string): Promise<void>;
  },
): Promise<void> {
  const { store, memory, showArchives, notice } = recovery;
  await memory.initialize();
  timing?.mark('memory');
  const cwd = await realpath(directory);
  const read = await store.records();
  timing?.mark('records');
  const { notice: moved, scan } = await startupMoves(store, memory, cwd, read);
  timing?.mark('moves');
  let id = conversation;
  let source: Conversation | undefined;

  if (id === undefined) {
    if (resume) id = (await store.listing(scan.records, cwd))[0]?.id;

    if (id === undefined) [source] = await store.listing(scan.records);

    timing?.mark('listing');
  }

  const { report, archives, remaining } = await recoverConversations(
    store,
    memory,
    scan,
    id,
  );

  recovery.remaining = remaining;
  timing?.mark('recovery');
  const target = id ? { id } : { create: launchRecord(source, agents, cwd) };

  const { scope, workspace, record } = await host
    .open(target)
    .catch((error: unknown) => {
      if (report === undefined) throw error;

      throw new Error(`${errorMessage(error)}\n\n${report}`, { cause: error });
    });

  if (timing) {
    timing.mark('open');

    await store
      .addStartupTiming(record.id, timing.steps)
      .catch((error: unknown) =>
        notice(`Could not save startup timing: ${errorMessage(error)}`, {
          save: false,
        }),
      );
  }

  const adopting = adoptionOnOpen(
    workspace,
    scope,
    record.cwd,
    store.root,
    (text) => notice(text, { save: false }),
  );

  const failure = await failureOf(host.link.open(scope, adopting.before));

  if (host.link.shutdownError) throw host.link.shutdownError;

  if (moved) notice(moved, { save: false });

  for (const source of archives) await showArchives(source, store);

  const errors = [report, failure, adopting.failure].filter(Boolean);
  await host.settle([...new Set(errors)].join('\n\n') || undefined);
}

/** a new conversation in `cwd` continues on `source`, the latest conversation, and its agent while it is installed. */
function launchRecord(
  source: Conversation | undefined,
  agents: readonly AgentRegistration[],
  cwd: string,
): Conversation {
  const installed = agents.filter(({ executable }) => executable);

  const agent =
    installed.find(({ adapter }) => adapter.id === source?.agent) ??
    installed[0] ??
    agents[0]!;

  return createConversation(cwd, agent.adapter.id, source);
}

export async function recoverConversations(
  store: StateStore,
  memory: Memory,
  scan: RecordScan,
  skip: string | undefined,
) {
  const remaining: ConversationRecord[] = [];
  const archives: Workspace[] = [];
  const ahead = new Set(await memory.unpublished());
  const scanned = new Set(scan.records.map(({ id }) => id));
  // a conversation another Witch created after the scan can already have unpublished memory
  const late = await store.records([...ahead].filter((id) => !scanned.has(id)));
  const records = [...scan.records, ...late.records];

  // the late read retries a state file the scan failed on, and can succeed
  const recovered = new Set(
    late.records.map(({ id }) =>
      recordPath(join(conversationsPath(store.root), id)),
    ),
  );

  const unreadable = [
    ...new Map(
      [...scan.unreadable, ...late.unreadable]
        .filter(({ file }) => !recovered.has(file))
        .map((entry) => [entry.file, entry]),
    ).values(),
  ];

  const lines = unreadable.map(
    ({ file, error }) => `- ${file} can't be read: ${error}`,
  );

  const listed = new Set(records.map(({ id }) => id));
  const unread = new Set(unreadable.map(({ file }) => file));

  for (const id of ahead)
    if (
      !listed.has(id) &&
      !unread.has(recordPath(join(conversationsPath(store.root), id)))
    )
      lines.push(`- ${branchOf(id)} has unpublished memory but no state`);

  for (const record of records) {
    if (record.id === skip) continue;

    if (
      !nativeProcessKeys.some((key) => record[key]) &&
      !record.shell &&
      !record.historyMove &&
      !record.activity &&
      !record.pendingNotes &&
      !record.notesRun &&
      !ahead.has(record.id)
    ) {
      remaining.push(record);

      continue;
    }

    const reason = await recoverRecord(
      store,
      memory,
      record,
      async (workspace) => {
        if ((await pendingMemoryArchives(workspace)).length)
          archives.push(workspace);
      },
    );

    if (reason) lines.push(`- ${record.title} in ${record.cwd}: ${reason}`);
  }

  const report = lines.length
    ? `Could not settle memory for these conversations. Witch will retry on reopen:\n${lines.join('\n')}`
    : undefined;

  return { report, archives, remaining };
}

async function needsRecovery(workspace: Workspace): Promise<boolean> {
  if (await hasMemoryArchive(workspace)) return true;

  if (
    (await pendingMemoryArchives(workspace)).length ||
    (await workspace.refusalBase())
  )
    return true;

  if (!(await workspace.exists())) return false;

  if (await workspace.rebaseStopped()) return true;

  const { dirty, ahead } = await workspace.status('probe');

  return dirty || ahead !== 0;
}

const workspaceOf = (store: StateStore, memory: Memory, id: string) =>
  memory.workspace(join(conversationsPath(store.root), id), id);

async function recoverRecord(
  store: StateStore,
  memory: Memory,
  record: ConversationRecord,
  settled: (workspace: Workspace) => Promise<void>,
): Promise<string | undefined> {
  let files: ConversationStore | undefined;
  let reason: string | undefined;

  // close() rethrows a save failure the catch already reported
  const problem = (error: unknown) => {
    reason ??= errorMessage(error);
  };

  try {
    const workspace = workspaceOf(store, memory, record.id);
    files = await store.claim(record.id, 'recovery');
    const before = JSON.stringify(files.record);
    await settleMemory(workspace, false, true, files.record);

    if (before !== JSON.stringify(files.record)) await files.save(files.record);

    await settled(workspace);
  } catch (error) {
    if (!(error instanceof LockedElsewhere)) problem(error);
  } finally {
    await files?.close().catch(problem);
  }

  return reason;
}

/** recovers `remaining` one at a time beside the open conversation. */
export function recoverClosed(
  { store, memory, remaining, showArchives, notice }: Recovery,
  host: {
    closed(): boolean;

    opened(): boolean;

    opening(): Promise<void> | undefined;
  },
) {
  const opening = () => !!host.opening();
  let claimed: { id: string; released: Promise<unknown> } | undefined;

  /** runs `work`, which can claim `id`, unless Witch is closing. it starts only between openings, so an opening can wait for any claim on its target. */
  const claiming = async <T>(id: string, work: () => Promise<T>) => {
    while (host.opening()) await host.opening();

    if (host.closed()) return;

    const result = work();
    claimed = { id, released: result.catch(() => {}) };

    return result;
  };

  const sweep = async () => {
    for (const record of remaining) {
      if (host.closed()) return;

      // probed outside `claiming`, so an opening never waits for a stalled probe. only a successful one can rule out recovery without the claim
      const needed = await needsRecovery(
        workspaceOf(store, memory, record.id),
      ).catch(() => true);

      if (!needed) continue;

      let retry: Workspace | undefined;

      let reason = await claiming(record.id, () =>
        recoverRecord(store, memory, record, async (workspace) => {
          if (
            host.opened() &&
            (await showArchives(workspace, undefined, opening)) === 'retry'
          )
            retry = workspace;
        }),
      );

      try {
        while (retry) {
          const workspace = retry;

          const shown = await claiming(record.id, () =>
            showArchives(workspace, store, opening),
          );

          if (shown !== 'retry') break;
        }
      } catch (error) {
        reason ??= errorMessage(error);
      }

      if (!reason) continue;

      while (host.opening()) await host.opening();

      const failure = `Could not recover memory for ${record.title} (${record.id}) in ${record.cwd}: ${reason}`;

      if (host.closed()) return failure;

      notice(failure, { save: false, warning: true });
    }
  };

  return {
    /** settles once recovery stops, with the failure Witch was closing too soon to show. */
    finished: sweep(),
    /** settles once recovery holds no claim on `id`. */
    released: async (id: string) => {
      if (claimed?.id === id) await claimed.released;
    },
  };
}
