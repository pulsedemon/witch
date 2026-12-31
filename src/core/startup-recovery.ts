import type { AgentRegistration } from '../agents/registry.js';
import { realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { errorMessage } from '../errors.js';
import { branchOf } from '../memory/names.js';
import type { Memory } from '../memory/memory.js';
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
import { startupMoves } from './repository/move-repair.js';
import { settleMemory } from './memory-settlement.js';
import { createConversation } from './state.js';
import type { Conversation } from './state.js';
import type { StartupTiming } from './startup-timing.js';

export interface Launch {
  continue?: boolean;
  conversation?: string;
  /** marks the steps up to the opened conversation, which the coordinator saves to the state root. */
  timing?: StartupTiming;
}

/**
 * everything a launch does before opening its conversation: move repair, choosing the conversation to open and
 * recovering the others, sharing one scan of the conversation records.
 */
export async function prepareLaunch(
  store: StateStore,
  memory: Memory,
  agents: readonly AgentRegistration[],
  directory: string,
  { continue: resume, conversation, timing }: Launch,
): Promise<{
  moved: string | undefined;
  target: { id: string } | { create: Conversation };
  report: string | undefined;
  archives: Workspace[];
}> {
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

  const archives: Workspace[] = [];
  const report = await recoverConversations(store, memory, scan, id, archives);
  timing?.mark('recovery');

  return {
    moved,
    target: id ? { id } : { create: launchRecord(source, agents, cwd) },
    report,
    archives,
  };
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
  archives?: Workspace[],
): Promise<string | undefined> {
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

    let reason: string | undefined;

    // close() rethrows a save failure the catch already reported
    const problem = (error: unknown) => {
      reason ??= errorMessage(error);
    };

    let files: ConversationStore | undefined;

    try {
      const workspace = memory.workspace(
        join(conversationsPath(store.root), record.id),
        record.id,
      );

      if (
        !record.process &&
        !record.activity &&
        !record.pendingNotes &&
        !record.notesRun?.refusalTree &&
        !ahead.has(record.id) &&
        !(await workspace.exists()) &&
        !(await hasMemoryArchive(workspace))
      )
        continue;

      files = await store.claim(record.id, 'recovery');
      const before = JSON.stringify(files.record);
      await settleMemory(workspace, false, true, files.record);

      if (before !== JSON.stringify(files.record))
        await files.save(files.record);

      if (archives && (await pendingMemoryArchives(workspace)).length)
        archives.push(workspace);
    } catch (error) {
      if (!(error instanceof LockedElsewhere)) problem(error);
    } finally {
      await files?.close().catch(problem);
    }

    if (!reason) continue;

    lines.push(`- ${record.title} in ${record.cwd}: ${reason}`);
  }

  return lines.length
    ? `Could not settle memory for these conversations. Witch will retry on reopen:\n${lines.join('\n')}`
    : undefined;
}
