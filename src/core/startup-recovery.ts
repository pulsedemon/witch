import type { AgentRegistration } from '../agents/registry.js';
import { realpath } from 'node:fs/promises';
import { errorMessage } from '../errors.js';
import { branchOf } from '../memory/names.js';
import type { Memory } from '../memory/memory.js';
import { present } from '../persistence/directories.js';
import { LockedElsewhere } from '../persistence/store.js';
import type {
  ConversationStore,
  RecordScan,
  StateStore,
} from '../persistence/store.js';
import { startupMoves } from './repository/move-repair.js';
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

  const report = await recoverConversations(store, memory, scan, id);
  timing?.mark('recovery');

  return {
    moved,
    target: id ? { id } : { create: launchRecord(source, agents, cwd) },
    report,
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
): Promise<string | undefined> {
  const ahead = new Set(await memory.unpublished());
  const scanned = new Set(scan.records.map(({ id }) => id));
  // a conversation another Witch created after the scan can already have unpublished memory
  const late = await store.records([...ahead].filter((id) => !scanned.has(id)));
  const records = [...scan.records, ...late.records];
  const unreadable = [...scan.unreadable, ...late.unreadable];

  const lines = unreadable.map(
    ({ file, error }) => `- ${file} can't be read: ${error}`,
  );

  const listed = new Set(records.map(({ id }) => id));

  for (const id of ahead)
    if (!listed.has(id))
      lines.push(`- ${branchOf(id)} has unpublished memory but no state`);

  for (const record of records) {
    if (
      record.id === skip ||
      (!record.process &&
        !record.activity &&
        !record.pendingNotes &&
        record.notesRun?.refusalTree === undefined &&
        !ahead.has(record.id))
    )
      continue;

    let reason: string | undefined;

    // close() rethrows a save failure the catch already reported
    const problem = (error: unknown) => {
      reason ??= errorMessage(error);
    };

    let files: ConversationStore | undefined;

    try {
      files = await store.claim(record.id);
      const workspace = memory.workspace(files.directory, record.id);
      let pending = false;

      if (await workspace.repairWorktree()) {
        pending = await workspace.isDirty();

        if (pending) reason = 'unfinished memory changes';
        else {
          const base = await workspace.refusalBase();

          if ((await workspace.publish(base ?? null)) !== 'published')
            reason = 'memory conflicts with another conversation';
          else {
            if (files.record.notesRun?.refusalTree !== undefined) {
              delete files.record.notesRun;
              await files.save(files.record);
            }

            if (base) await workspace.alignSettledRefusal();
          }
        }
      }

      if (!pending && (files.record.activity || files.record.pendingNotes)) {
        delete files.record.activity;
        delete files.record.pendingNotes;
        await files.save(files.record);
      }
    } catch (error) {
      if (!(error instanceof LockedElsewhere)) problem(error);
    } finally {
      await files?.close().catch(problem);
    }

    if (!reason) continue;

    const where = await present(record.cwd).then(
      (found) => (found ? '' : ' (start Witch in its new location)'),
      (error: unknown) => ` (can't be checked: ${errorMessage(error)})`,
    );

    lines.push(`- ${record.title} in ${record.cwd}${where}: ${reason}`);
  }

  return lines.length
    ? `These conversations need attention. Open each from /sessions in its directory:\n${lines.join('\n')}`
    : undefined;
}
