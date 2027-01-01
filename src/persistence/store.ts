import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import {
  mkdir,
  open,
  readFile,
  readdir,
  stat,
  writeFile,
} from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { errorMessage } from '../errors.js';
import { unnumbered } from '../core/attachments.js';
import {
  conversationRecordSchema,
  displayUpdateSchema,
  foldDisplayUpdates,
} from '../core/state.js';
import type {
  Conversation,
  ConversationRecord,
  DisplayItem,
  DisplayUpdate,
} from '../core/state.js';
import type { AnswerTokens } from '../agents/types.js';
import type { StartupStep } from '../core/startup-timing.js';
import type { ControlTiming } from './control-timing.js';
import { mapper, newestMoveTime, readLedger } from './directories.js';
import { within } from '../paths.js';
import { gone, replaceFile, unlessGone, writeJson } from './json.js';
import { nativeProcessKeys, stopLeftProcesses } from './process.js';
import { bracketedLocks, lockedFiles, tryOpenLocked } from './lock.js';

const promptSchema = z.object({ cwd: z.string(), text: z.string() });
const promptsFile = 'prompts.jsonl';

export function conversationsPath(root: string): string {
  return join(root, 'conversations');
}

export function recordPath(directory: string): string {
  return join(directory, 'state.json');
}

export function historyPath(directory: string): string {
  return join(directory, 'history.jsonl');
}

/**
 * `history` with each row under `from` moved to the same place under `to`, and how many rows that changed. every other
 * byte stays, including torn, foreign and CRLF lines.
 */
function moveRows(
  history: Buffer,
  from: string,
  to: string,
): { content: Buffer; changed: number } {
  const parts: Buffer[] = [];
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let changed = 0;

  for (let start = 0; start < history.length;) {
    const newline = history.indexOf(10, start);
    const end = newline < 0 ? history.length : newline;
    const next = newline < 0 ? end : end + 1;
    const textEnd = history[end - 1] === 13 ? end - 1 : end;
    let line = history.subarray(start, next);

    try {
      const raw: unknown = JSON.parse(
        decoder.decode(history.subarray(start, textEnd)),
      );

      const checked = displayUpdateSchema.safeParse(raw);

      if (checked.success && within(checked.data.cwd, from)) {
        const cwd = to + checked.data.cwd.slice(from.length);

        if (cwd !== checked.data.cwd) {
          line = Buffer.concat([
            Buffer.from(
              JSON.stringify({ ...(raw as Record<string, unknown>), cwd }),
            ),
            history.subarray(textEnd, next),
          ]);

          changed++;
        }
      }
    } catch {
      // a torn or unreadable line stays available for the store's existing recovery rules
    }

    parts.push(line);
    start = next;
  }

  return { content: changed ? Buffer.concat(parts) : history, changed };
}

/**
 * rewrites `directory`'s history, keeping its times, so rows under the path `from` gives for its inode sit under `to`;
 * undefined leaves it. `checkpoint` records the move before the write, so a claim after a crash can finish it.
 */
export async function moveHistory(
  directory: string,
  to: string,
  from: (inode: number) => string | undefined,
  checkpoint?: (move: { from: string; inode: number }) => Promise<void>,
): Promise<void> {
  const file = historyPath(directory);
  const times = await unlessGone(stat(file));
  const source = times && from(times.ino);

  if (!times || source === undefined) return;

  const moved = moveRows(await readFile(file), source, to);

  if (!moved.changed) return;

  await checkpoint?.({ from: source, inode: times.ino });
  await replaceFile(file, moved.content, times);
}

export class LockedElsewhere extends Error {}

async function tryLock(file: string, shared = false): Promise<FileHandle> {
  const handle = await tryOpenLocked(
    file,
    constants.O_RDWR | constants.O_CREAT,
    { mode: 0o600, shared },
  );

  if (!handle)
    throw new LockedElsewhere(
      'This conversation is open in another Witch instance or being recovered.',
    );

  return handle;
}

/**
 * current Witches serialize on `coordinated`; the shared conversation lock excludes legacy owners and identifies
 * current ones. a hold that leaves the conversation closed also takes `recovering`, which `openSessions` reads.
 */
async function hold(
  directory: string,
  mode?: 'recovery',
): Promise<() => Promise<void>> {
  const held: FileHandle[] = [];

  // the last lock taken leaves first, and each leaves even when another's close fails
  const release = () =>
    held.reduceRight(
      (closed, handle) => closed.finally(() => handle.close()),
      Promise.resolve(),
    );

  try {
    held.push(await tryLock(join(directory, 'coordinated')));

    if (mode) held.push(await tryLock(join(directory, 'recovering')));

    held.push(await tryLock(join(directory, 'lock'), true));
  } catch (error) {
    await release();

    throw error;
  }

  return release;
}

async function readRecord(directory: string): Promise<ConversationRecord> {
  return conversationRecordSchema.parse(
    JSON.parse(await readFile(recordPath(directory), 'utf8')),
  );
}

/** `modified`, the time the listing sorts by, is when its history, or its record without history, last changed, in epoch milliseconds. */
export type ListedConversation = Conversation & { modified: number };

interface UnreadableRecord {
  file: string;
  error: string;
}

export interface RecordScan {
  records: ConversationRecord[];
  unreadable: UnreadableRecord[];
}

export class StateStore {
  private adding: Promise<void> = Promise.resolve();
  private readonly appending = new Set<Promise<void>>();

  private constructor(readonly root: string) {}

  /** where `/review` keeps each review's record across exits, outside agent scratch for the same reason as `staging/`. */
  get reviewRecords(): string {
    return join(this.root, 'reviews');
  }

  static async open(root: string): Promise<StateStore> {
    await mkdir(conversationsPath(root), { recursive: true, mode: 0o700 });

    return new StateStore(root);
  }

  async records(ids?: readonly string[]): Promise<RecordScan> {
    const records: ConversationRecord[] = [];
    const unreadable: UnreadableRecord[] = [];

    for (const id of ids ?? (await readdir(conversationsPath(this.root)))) {
      try {
        records.push(await readRecord(this.directory(id)));
      } catch (error) {
        if (!gone(error))
          unreadable.push({
            file: recordPath(this.directory(id)),
            error: errorMessage(error),
          });
      }
    }

    return { records, unreadable };
  }

  /** conversations that have history or a saved draft or queue, newest first: this directory's, or every directory's without one. */
  async conversations(cwd?: string): Promise<ListedConversation[]> {
    return this.listing((await this.records()).records, cwd);
  }

  /** `records` as `conversations` lists them. */
  async listing(
    records: readonly ConversationRecord[],
    cwd?: string,
  ): Promise<ListedConversation[]> {
    const listed: ListedConversation[] = [];

    for (const record of records) {
      if (cwd !== undefined && record.cwd !== cwd) continue;

      const directory = this.directory(record.id);
      const history = await unlessGone(stat(historyPath(directory)));

      if (history?.size) listed.push({ ...record, modified: history.mtimeMs });
      else if (record.draft || record.queue?.length)
        listed.push({
          ...record,
          modified: (await stat(recordPath(directory))).mtimeMs,
        });
    }

    return listed.sort((a, b) => b.modified - a.modified);
  }

  /** O_NONBLOCK keeps a FIFO planted at the path from holding the open; a nonregular file reads as empty history. */
  private async readPrompts(): Promise<Buffer> {
    const file = await unlessGone(
      open(
        join(this.root, promptsFile),
        constants.O_RDONLY | constants.O_NONBLOCK,
      ),
    );

    if (!file) return Buffer.alloc(0);

    try {
      return (await file.stat()).isFile()
        ? await file.readFile()
        : Buffer.alloc(0);
    } finally {
      await file.close();
    }
  }

  /**
   * the prompts sent in `cwd`, newest first, skipping a line a crash cut short. a line sent from a directory that has
   * since moved here counts, matched by its byte offset against when each move was recorded.
   */
  async prompts(cwd: string): Promise<string[]> {
    const content = await this.readPrompts();
    // an unreadable ledger leaves exact matching
    const ledger = await readLedger(this.root).catch(() => undefined);

    const { map } = ledger
      ? await mapper(ledger)
      : { map: (path: string) => path };

    // lines from one directory between the same two move boundaries map alike, so each pair maps once
    const boundaries = [
      ...new Set((ledger?.moves ?? []).map(({ prompts }) => prompts)),
    ].sort((a, b) => a - b);

    const mapped = new Map<string, string | undefined>();
    // lines come in offset order, so the count of boundaries passed only grows
    let passed = 0;

    const destination = (cwd: string, start: number) => {
      while (passed < boundaries.length && boundaries[passed]! <= start)
        passed++;

      const key = `${passed}\0${cwd}`;

      if (!mapped.has(key))
        mapped.set(
          key,
          map(cwd, {
            predates: (move) => start < move.prompts,
            throughReused: true,
          }),
        );

      return mapped.get(key);
    };

    const prompts: string[] = [];

    for (let start = 0; start < content.length;) {
      const end = content.indexOf(10, start);
      const next = end < 0 ? content.length : end + 1;

      try {
        const prompt = promptSchema.parse(
          JSON.parse(content.toString('utf8', start, next)),
        );

        if ((destination(prompt.cwd, start) ?? prompt.cwd) === cwd)
          prompts.push(prompt.text);
      } catch {
        // a torn or foreign line isn't a prompt
      }

      start = next;
    }

    return prompts.reverse();
  }

  /** serialize appends so the file keeps submission order even after a failed write. */
  addPrompt(cwd: string, text: string): Promise<void> {
    const line = { cwd, text: unnumbered(text) };
    const added = this.adding.then(() => this.append(promptsFile, [line]));
    const queued = added.catch(() => {});
    this.adding = queued;
    // queued behind earlier prompts, so it counts before its own append starts
    this.appending.add(queued);
    void queued.finally(() => this.appending.delete(queued));

    return added;
  }

  /** settles once every append started so far, prompts and timing records included, is written or has failed. */
  async appended(): Promise<void> {
    while (this.appending.size) await Promise.all(this.appending);
  }

  /** appends one peer answer's spend for `scripts/token-usage.ts`, one line per model. */
  async addAnswerUsage(
    answer: { at: string; conversation: string; runtime: string },
    tokens: readonly AnswerTokens[],
  ): Promise<void> {
    await this.append(
      'peer-answer-usage.jsonl',
      tokens.map((model) => ({ ...answer, ...model })),
    );
  }

  /** appends how long each step of this launch's startup took, up to opening `conversation`, to find a slow one. */
  async addStartupTiming(
    conversation: string,
    steps: readonly StartupStep[],
  ): Promise<void> {
    await this.append('startup-timing.jsonl', [
      { at: new Date().toISOString(), pid: process.pid, conversation, steps },
    ]);
  }

  /** appends one slow or expired mailbox exchange's step timing, to find the step that held it. */
  async addControlTiming(
    mailbox: 'task' | 'familiar',
    timing: ControlTiming,
  ): Promise<void> {
    await this.append('control-timing.jsonl', [
      { at: new Date().toISOString(), pid: process.pid, mailbox, ...timing },
    ]);
  }

  private append(name: string, entries: readonly object[]): Promise<void> {
    const appended = this.write(name, entries);
    const settled = appended.catch(() => {});
    this.appending.add(settled);
    void settled.finally(() => this.appending.delete(settled));

    return appended;
  }

  private async write(name: string, entries: readonly object[]) {
    // each line starts with a newline, so a line a crash cut short can't swallow the next one
    const lines = Buffer.from(
      entries.map((entry) => `\n${JSON.stringify(entry)}`).join(''),
    );

    // O_NONBLOCK keeps a FIFO planted at the path from holding the open, and with it the quit
    const file = await open(
      join(this.root, name),
      constants.O_WRONLY |
        constants.O_APPEND |
        constants.O_CREAT |
        constants.O_NONBLOCK,
      0o600,
    );

    try {
      // a FIFO a reader holds open would otherwise take prompt history into another process
      if (!(await file.stat()).isFile())
        throw new Error(`${name} is not a regular file`);

      // one write call, which other instances' appends never split; a short one is a failure, not a retry
      const { bytesWritten } = await file.write(lines);

      if (bytesWritten < lines.length)
        throw new Error(`wrote ${bytesWritten} of ${lines.length} bytes`);
    } finally {
      await file.close();
    }
  }

  /**
   * rewrites a closed conversation's raw `state.json` under its lock, without the recovery `claim` does, keeping the
   * fields its schema doesn't know and its times. `change` returns the new record, or undefined to leave it, and can
   * `save` one before then.
   */
  async repairRecord(
    id: string,
    change: (
      raw: Record<string, unknown>,
      directory: string,
      save: (record: Record<string, unknown>) => Promise<void>,
    ) => Promise<Record<string, unknown> | undefined>,
  ): Promise<'repaired' | 'unchanged'> {
    const directory = this.directory(id);
    const unlock = await hold(directory, 'recovery');

    try {
      const file = recordPath(directory);
      const { atime, mtime } = await stat(file);

      const save = (record: Record<string, unknown>) =>
        replaceFile(file, `${JSON.stringify(record, null, 2)}\n`, {
          atime,
          mtime,
        });

      const record = await change(
        JSON.parse(await readFile(file, 'utf8')) as Record<string, unknown>,
        directory,
        save,
      );

      if (!record) return 'unchanged';

      await save(record);

      return 'repaired';
    } finally {
      await unlock();
    }
  }

  /**
   * locks before writing `state.json`, so `records()` never lists an unlocked new conversation. dates its cwd from the
   * ledger, so move repair never takes a move recorded while the clock read ahead for this conversation's own.
   */
  async create(conversation: Conversation): Promise<ConversationStore> {
    const directory = this.directory(conversation.id);
    // an unreadable ledger leaves `createdAt`, as move repair can't run until it reads
    const ledger = await readLedger(this.root).catch(() => undefined);

    const record = ledger
      ? { ...conversation, cwdSince: newestMoveTime(ledger) }
      : conversation;

    await mkdir(directory, { mode: 0o700 });
    const unlock = await hold(directory);
    const files = new ConversationStore(directory, unlock, record);

    try {
      await files.save(record);
    } catch (error) {
      await files.close().catch(() => {});

      throw error;
    }

    return files;
  }

  /** `recovery` settles a conversation that stays closed, so `openSessions` leaves it out. */
  async claim(id: string, mode?: 'recovery'): Promise<ConversationStore> {
    const directory = this.directory(id);
    const unlock = await hold(directory, mode);

    try {
      // a recovery save must not make an older queue or draft the next --continue target.
      const times =
        mode === 'recovery' ? await stat(recordPath(directory)) : undefined;

      const record = await readRecord(directory);

      const files = new ConversationStore(
        directory,
        unlock,
        record,
        times && {
          atime: times.atimeMs / 1000,
          mtime: times.mtimeMs / 1000,
        },
      );

      // rows the conversation adds go to `cwd`, so a move repair a crash stopped finishes before any are added
      const { historyMove } = record;

      if (historyMove) {
        await moveHistory(directory, record.cwd, (inode) =>
          inode === historyMove.inode ? historyMove.from : undefined,
        );

        delete record.historyMove;
        await files.save(record);
      }

      if (await stopLeftProcesses(record)) {
        delete record.shell;

        for (const key of nativeProcessKeys) delete record[key];

        await files.save(record);
      }

      return files;
    } catch (error) {
      await unlock();

      throw error;
    }
  }

  /** observes ownership without creating a lock or recovering native processes. */
  async isOpen(id: string): Promise<boolean> {
    return (await this.openConversations([id])).has(id);
  }

  async openConversations(
    ids?: readonly string[],
    options: { timeout?: number } = {},
  ): Promise<Map<string, { coordinated: boolean }>> {
    ids ??= await readdir(conversationsPath(this.root));
    const paths = ids.map((id) => join(this.directory(id), 'lock'));
    const locked = await lockedFiles(paths, options);
    const open = new Map<string, { coordinated: boolean }>();

    for (const [index, path] of paths.entries()) {
      const mode = locked.get(path);

      if (mode) open.set(ids[index]!, { coordinated: mode === 'shared' });
    }

    return open;
  }

  /**
   * the conversations a Witch has open: the locked ones, without any a Witch holds only to recover or repair. one whose
   * holder keeps changing as it is read counts as open, and so can a recovery that begins and ends within one query.
   */
  async openSessions(): Promise<string[]> {
    const lock = (id: string) => join(this.directory(id), 'lock');
    const recovering = (id: string) => join(this.directory(id), 'recovering');
    const sessions: string[] = [];
    // only the locked ones get `recovering` read, since the Linux query holds every file it reads open at once
    let unsettled = [...(await this.openConversations()).keys()];

    for (let read = 0; unsettled.length && read < 3; read++) {
      const states = await bracketedLocks(
        unsettled.map((id) => ({ marker: recovering(id), lock: lock(id) })),
      );

      const changed: string[] = [];

      for (const [index, id] of unsettled.entries()) {
        const [before, mode, after] = states[index]!;

        // a legacy owner's lock is exclusive, and a claim it refuses holds `recovering` while it fails
        // keep the initial sighting across a gap between sessions. only a retry has already seen a recovery marker.
        if (mode === 'exclusive' || (!before && !after && (mode || read === 0)))
          sessions.push(id);
        // `recovering` held on one side only: a holder came or went, so the lock read can't say whose lock it saw
        else if (before !== after) changed.push(id);
      }

      unsettled = changed;
    }

    return [...sessions, ...unsettled];
  }

  private directory(id: string): string {
    return join(conversationsPath(this.root), id);
  }

  /** the size of `prompts.jsonl`, 0 while it doesn't exist. */
  async promptsSize(): Promise<number> {
    return (await unlessGone(stat(join(this.root, promptsFile))))?.size ?? 0;
  }
}

interface PendingHistory {
  update: DisplayUpdate;
  release: () => void;
  written: Promise<void>;
  timer: ReturnType<typeof setTimeout>;
}

export class ConversationStore {
  private queue: Promise<unknown> = Promise.resolve();
  private failure?: Error;
  private historyFile?: FileHandle;
  private pending?: PendingHistory;
  private released = false;
  // kept out of `queue`, whose first failure ends every later write, so a failed save can be retried
  private readonly savingImages = new Set<Promise<unknown>>();

  constructor(
    readonly directory: string,
    private readonly unlock: () => Promise<void>,
    readonly record: ConversationRecord,
    private readonly times?: { atime: number; mtime: number },
  ) {}

  get closed(): boolean {
    return this.released;
  }

  /** the absolute path of a new image file in the conversation, private like the rest of its state. */
  async saveImage(bytes: Buffer, extension: string): Promise<string> {
    if (this.released) throw new Error('This conversation is no longer open.');

    const directory = join(this.directory, 'images');
    const file = join(directory, `${randomUUID()}.${extension}`);

    const saving = mkdir(directory, { recursive: true, mode: 0o700 }).then(() =>
      writeFile(file, bytes, { mode: 0o600 }),
    );

    this.savingImages.add(saving);

    try {
      await saving;
    } finally {
      this.savingImages.delete(saving);
    }

    return file;
  }

  save(record: ConversationRecord, retryable = false): Promise<void> {
    return this.enqueueRecord(record, undefined, retryable);
  }

  /** a cancelled turn can finish staging late. keep its receipt writes ahead of the next save. */
  stageSubmission(stage: () => Promise<void>): Promise<void> {
    return this.enqueueRecord(this.record, stage);
  }

  private enqueueRecord(
    record: ConversationRecord,
    stage?: () => Promise<void>,
    retryable = false,
  ): Promise<void> {
    const captured = JSON.parse(JSON.stringify(record)) as ConversationRecord;
    this.drainHistory();

    return this.enqueue(async () => {
      await writeJson(
        recordPath(this.directory),
        captured,
        undefined,
        this.times,
      );

      await stage?.();
    }, retryable);
  }

  append(update: DisplayUpdate): Promise<void> {
    const captured = JSON.parse(JSON.stringify(update)) as DisplayUpdate;

    if (
      (captured.kind !== 'assistant' && captured.kind !== 'tool') ||
      captured.retracted ||
      this.released ||
      this.failure
    ) {
      this.drainHistory();

      return this.enqueue(() => this.writeHistory(captured));
    }

    if (
      this.pending &&
      (this.pending.update.id !== captured.id ||
        this.pending.update.kind !== captured.kind)
    )
      this.drainHistory();

    if (this.pending) {
      const previous = this.pending.update;

      this.pending.update = {
        ...foldDisplayUpdates([previous, captured])[0]!,
        replace: previous.replace || captured.replace,
      };
    } else {
      const ready = Promise.withResolvers<void>();

      const pending: PendingHistory = {
        update: captured,
        release: ready.resolve,
        written: this.enqueue(async () => {
          await ready.promise;
          await this.writeHistory(pending.update);
        }),
        timer: setTimeout(() => this.drainHistory(), 100),
      };

      this.pending = pending;
    }

    const { written } = this.pending;

    if (captured.replace || captured.done) this.drainHistory();

    return written;
  }

  async history(): Promise<DisplayUpdate[]> {
    await this.flush();

    try {
      const content = await readFile(historyPath(this.directory), 'utf8');
      const lines = content.split('\n');

      if (!content.endsWith('\n')) lines.pop();

      return lines
        .filter(Boolean)
        .map((line) => displayUpdateSchema.parse(JSON.parse(line)));
    } catch (error) {
      if (gone(error)) return [];

      throw error;
    }
  }

  async items(): Promise<DisplayItem[]> {
    return foldDisplayUpdates(await this.history());
  }

  async flush(): Promise<void> {
    this.drainHistory();
    await this.queue;

    if (this.failure) throw this.failure;

    await this.historyFile?.sync();
  }

  async close(): Promise<void> {
    if (this.released) return;

    this.released = true;

    try {
      await Promise.allSettled(this.savingImages);
      await this.flush();
    } finally {
      try {
        await this.historyFile?.close();
      } finally {
        this.historyFile = undefined;
        await this.unlock();
      }
    }
  }

  private drainHistory(): void {
    const pending = this.pending;

    if (!pending) return;

    this.pending = undefined;
    clearTimeout(pending.timer);
    pending.release();
  }

  private async writeHistory(update: DisplayUpdate): Promise<void> {
    const file = await this.openHistory();
    await file.writeFile(`${JSON.stringify(update)}\n`);
  }

  private async openHistory(): Promise<FileHandle> {
    if (this.historyFile) return this.historyFile;

    const file = await open(historyPath(this.directory), 'a+', 0o600);

    try {
      const { size } = await file.stat();
      const buffer = Buffer.alloc(Math.min(4096, size));
      let end = size;
      let length = Math.min(1, size);

      while (end) {
        const start = end - length;
        let read = 0;

        while (read < length) {
          const { bytesRead } = await file.read(
            buffer,
            read,
            length - read,
            start + read,
          );

          if (!bytesRead) break;

          read += bytesRead;
        }

        const newline = buffer.subarray(0, read).lastIndexOf(10);

        if (newline >= 0) {
          const complete = start + newline + 1;

          if (complete < size) await file.truncate(complete);

          break;
        }

        end = start;
        length = Math.min(buffer.length, end);

        if (!end) await file.truncate(0);
      }

      this.historyFile = file;

      return file;
    } catch (error) {
      await file.close();

      throw error;
    }
  }

  private enqueue(
    operation: () => Promise<void>,
    retryable = false,
  ): Promise<void> {
    if (this.released)
      return Promise.reject(new Error('This conversation is no longer open.'));

    const next = this.queue.then(() => {
      if (this.failure) throw this.failure;

      return operation();
    });

    this.queue = next.catch((error: unknown) => {
      if (!retryable)
        this.failure =
          error instanceof Error ? error : new Error(String(error));
    });

    return next;
  }
}
