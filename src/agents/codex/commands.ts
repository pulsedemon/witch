import { z } from 'zod';
import type { ControlBinding } from '../../persistence/control.js';
import {
  addFamiliar,
  admitFamiliar,
  admitted,
  blocksSwitch,
  carriesOnly,
  checkReporting,
  createFamiliar,
  findFamiliar,
  pendingFamiliarVerifications,
  respondFamiliar,
  scanMarkers,
} from '../familiar-report.js';
import type { FamiliarCleanup } from '../familiar-process.js';
import { FamiliarRun } from '../familiar-requests.js';
import type {
  FamiliarAction,
  FamiliarOutcome,
  FamiliarSlot,
  MarkerLine,
  ReviewScope,
} from '../familiar-report.js';
import { beforeDeadline, NativeStopTimeout } from '../shutdown.js';
import { pages } from './json-rpc.js';
import type { JsonRpc, RpcMessage } from './json-rpc.js';
import { errorMessage } from '../../errors.js';
import type {
  AgentEvent,
  AgentStopOptions,
  BackgroundCommand,
  FamiliarOwner,
  SessionOptions,
  UnlistedCommand,
  UserResponse,
} from '../types.js';

interface Command {
  threadId: string;
  turnId: string;
  itemId: string;
  startedAt: number;
  unlisted: UnlistedCommand;
  /** list reads in progress for this command since its turn ended. */
  reads: number;
  /** the newest list reads that succeeded and failed, so an older error can't outlast a newer list. */
  listedRead: number;
  failedRead: number;
  processId?: string;
  lookup?: Promise<void>;
  lookupError?: string;
  ended: boolean;
  interrupted?: boolean;
  done?: boolean;
  terminal?: 'exited' | 'terminated';
  command?: BackgroundCommand;
  line: MarkerLine;
  familiars: FamiliarSlot[];
  /** the command does nothing but launch its familiars. */
  carrier: boolean;
  cleanup?: Promise<void>;
}

export type Notification = {
  method: RpcMessage['method'];
  params: Record<string, unknown>;
  item?: Record<string, unknown>;
};

const commandStatus = z.enum(['completed', 'failed', 'declined']);

const backgroundList = z.object({
  data: z.array(
    z.object({
      itemId: z.string(),
      command: z.string(),
      processId: z.string().optional(),
    }),
  ),
  nextCursor: z.string().nullish(),
});

function ownedCarrier(entry: Command): boolean {
  return (
    entry.carrier &&
    !!entry.familiars.length &&
    entry.familiars.every(({ familiar }) => familiar?.owner)
  );
}

/** one native command owns its brew and the familiars it reports, including after its turn ends. */
export class CodexCommands {
  get active(): boolean {
    return [...this.entries.values()].some((entry) => !entry.done);
  }

  private readonly entries = new Map<string, Command>();
  private unlisted: readonly UnlistedCommand[] = [];
  private listReads = 0;
  switching?: (id: string, startedAt: number) => boolean;

  /** a command that only launched familiars Witch owns leaves them running past the switch. */
  get blocksSwitch(): boolean {
    return [...this.entries.values()].some(
      (entry) =>
        !entry.done &&
        !ownedCarrier(entry) &&
        (entry.familiars.some(blocksSwitch) ||
          // an unlisted command can outlive its familiar, so only a running reviewer the switch reroutes lets it go
          (!entry.command &&
            !entry.familiars.some(
              ({ familiar }) =>
                familiar?.planReview && familiar.subagent.status === 'running',
            ))),
    );
  }

  private stopped = false;
  private closing = false;
  private finalizing?: ReturnType<typeof pendingFamiliarVerifications>;
  private readonly binding: ControlBinding | undefined;
  private readonly prefix: string | undefined;
  private readonly cleanup: FamiliarCleanup | undefined;
  private readonly owner: FamiliarOwner | undefined;

  constructor(
    private readonly rpc: JsonRpc,
    options: Pick<
      SessionOptions,
      | 'familiarBinding'
      | 'commandPrefixes'
      | 'familiarCleanup'
      | 'familiarOwner'
    >,
    private readonly mainThread: () => string,
    private readonly knownThread: (thread: string) => boolean,
    private readonly interrupted: (thread: string, turn: string) => boolean,
    private readonly emit: (event: AgentEvent) => void,
  ) {
    this.binding = options.familiarBinding;
    this.prefix = options.commandPrefixes?.familiar;
    this.cleanup = options.familiarCleanup;
    this.owner = options.familiarOwner;
  }

  receive(message: Notification): void {
    // buffered exits still settle switching brews and can overturn a plan review
    if (this.stopped && message.method !== 'item/completed') return;

    const { params, item } = message;

    if (!item && message.method !== 'turn/completed') return;

    if (item && item.type !== 'commandExecution') return;

    const threadId = z.string().parse(params.threadId);

    if (!this.knownThread(threadId)) return;

    if (!item) {
      const { turn } = z
        .object({
          turn: z.object({ id: z.string(), status: z.string().optional() }),
        })
        .parse(params);

      for (const entry of this.entries.values())
        if (entry.threadId === threadId && entry.turnId === turn.id) {
          entry.ended = true;

          entry.interrupted =
            turn.status === 'interrupted' ||
            this.interrupted(threadId, turn.id);
        }

      void this.readBackground(threadId);

      return;
    }

    const itemId = z.string().parse(item.id);
    const key = `${threadId}/${itemId}`;

    if (message.method === 'item/started') {
      // a repeated start keeps the familiars the command launched
      if (this.entries.has(key)) return;

      this.entries.set(key, {
        threadId,
        turnId: z.string().parse(params.turnId),
        itemId,
        startedAt: Date.now(),
        unlisted: {
          description: typeof item.command === 'string' ? item.command : '',
        },
        reads: 0,
        listedRead: 0,
        failedRead: 0,
        processId:
          typeof item.processId === 'string' ? item.processId : undefined,
        ended: false,
        line: { partial: '', discarding: false },
        familiars: [],
        carrier:
          typeof item.command === 'string' &&
          carriesOnly(item.command, this.prefix),
      });

      return;
    }

    const entry = this.entries.get(key);

    if (!entry) return;

    const familiars = admitted(entry.familiars);

    if (
      params.turnId !== entry.turnId &&
      familiars.some((familiar) => familiar.planReview)
    )
      return;

    if (entry.done) {
      // a later record that does not confirm the zero exit contradicts it
      if (item.exitCode !== 0 || item.status !== 'completed')
        for (const familiar of familiars)
          if (familiar.planReview)
            familiar.end(
              'failed',
              `Codex reported a conflicting exit for the plan review command: status ${String(item.status)}, exit code ${String(item.exitCode)}.`,
            );

      return;
    }

    const status =
      entry.command && !familiars.length
        ? commandStatus.parse(item.status)
        : undefined;

    entry.done = true;

    if (familiars.length) {
      const stopped =
        this.closing ||
        entry.interrupted ||
        this.interrupted(entry.threadId, entry.turnId);

      const failure =
        typeof item.exitCode === 'number' && item.exitCode !== 0
          ? `The plan review command exited with code ${item.exitCode}.`
          : 'Codex did not confirm a successful zero exit for the plan review command.';

      for (const familiar of familiars) {
        const success =
          item.exitCode === 0 &&
          (!familiar.planReview || item.status === 'completed');

        // a runtime switch stops the turn, not a reviewer that already finished
        const finished = success && familiar.planReview && !!this.switching;

        familiar.end(
          stopped && !finished ? 'stopped' : success ? 'completed' : 'failed',
          failure,
        );
      }

      this.publish(entry, item.status === 'completed' ? 'completed' : 'failed');

      // leave a real exit for the parent to read. Codex can reuse the process id after that read.
      if (typeof item.exitCode === 'number' && item.exitCode >= 0)
        entry.terminal ??= 'exited';

      if (!entry.terminal) void this.collect(entry);
    } else {
      this.publish(entry, status === 'completed' ? 'completed' : 'failed');

      if (!entry.familiars.length) this.entries.delete(key);
    }

    this.reportUnlisted();
  }

  /** emits the ended turns' commands that a list read is looking for or failed to, when they change. */
  private reportUnlisted(): void {
    const commands = [...this.entries.values()].flatMap((entry) =>
      (entry.reads || entry.failedRead > entry.listedRead) &&
      !entry.done &&
      !entry.command
        ? [entry.unlisted]
        : [],
    );

    if (
      commands.length === this.unlisted.length &&
      commands.every((command, index) => command === this.unlisted[index])
    )
      return;

    this.unlisted = commands;
    this.emit({ type: 'unlisted-commands', commands });
  }

  /** reports a listed command with the familiars it launched. */
  private publish(
    entry: Command,
    status: BackgroundCommand['status'] = 'running',
  ): void {
    if (!entry.command) return;

    const familiars = admitted(entry.familiars).map(
      ({ subagent }) => subagent.id,
    );

    this.emit({
      type: 'command',
      command: {
        ...entry.command,
        status,
        ...(familiars.length ? { familiars } : {}),
        ...(familiars.length && entry.carrier && { carrier: true as const }),
      },
    });
  }

  output(params: unknown): void {
    if (!this.binding || this.stopped) return;

    const parsed = z
      .object({
        threadId: z.string(),
        turnId: z.string(),
        itemId: z.string(),
        delta: z.string(),
      })
      .safeParse(params);

    if (!parsed.success) return;

    const { threadId, turnId, itemId, delta } = parsed.data;
    const entry = this.entries.get(`${threadId}/${itemId}`);

    if (
      !entry ||
      entry.done ||
      entry.turnId !== turnId ||
      !this.knownThread(threadId)
    )
      return;

    scanMarkers(entry.line, delta, this.binding, (marker) =>
      addFamiliar(entry.familiars, marker),
    );
  }

  report(
    action: FamiliarAction,
    deadline: number,
    scope?: ReviewScope,
  ): FamiliarOutcome {
    checkReporting(deadline, !this.stopped && !this.closing && !!this.binding);
    const found = findFamiliar(this.entries.values(), action);

    if (!found) return { kind: 'familiar-pending' };

    const { entry, slot } = found;
    const { prefix, cleanup, owner } = this;

    return admitFamiliar(
      slot,
      entry.done === true,
      action,
      (action) => {
        if (!entry.processId) {
          if (entry.lookupError) throw new Error(entry.lookupError);

          entry.lookup ??= this.readHandle(entry)
            .catch((error: unknown) => {
              entry.lookupError = errorMessage(error);
            })
            .finally(() => {
              entry.lookup = undefined;
            });

          return { kind: 'familiar-pending' };
        }

        return createFamiliar(
          action,
          owner,
          prefix,
          this.binding,
          entry.carrier ? entry.itemId : undefined,
          (emit = this.emit) =>
            new FamiliarRun(
              action,
              emit,
              entry.threadId === this.mainThread() ? undefined : entry.threadId,
              scope,
              prefix && cleanup ? { prefix, cleanup } : undefined,
            ),
        );
      },
      () => this.publish(entry),
    );
  }

  respond(id: string, response: UserResponse): boolean {
    return respondFamiliar(this.entries.values(), id, response);
  }

  async close(): Promise<void> {
    this.closing = true;

    await Promise.all(
      [...this.entries]
        .filter(
          ([id, entry]) =>
            !entry.terminal &&
            (admitted(entry.familiars).some(({ owner }) => !owner?.released) ||
              (!entry.done && this.switching?.(id, entry.startedAt))),
        )
        .map(([, entry]) => this.collect(entry)),
    );

    await this.stop();
  }

  /** Codex can unload a child after stopping its terminals without sending item/completed. */
  unload(threadId: string): void {
    for (const [key, entry] of this.entries) {
      if (entry.threadId !== threadId) continue;

      entry.terminal ??= 'terminated';

      // a switch can still receive a buffered exit before it checks termination.
      if (this.closing || this.stopped || entry.done) continue;

      entry.done = true;

      for (const familiar of admitted(entry.familiars)) familiar.end('stopped');

      this.publish(entry, 'stopped');

      // keep the slots for terminal reports still in flight.
      if (!entry.familiars.length) this.entries.delete(key);
    }

    this.reportUnlisted();
  }

  stop(): Promise<void> | undefined {
    if (this.stopped) return this.finalizing?.done;

    this.stopped = true;
    this.finalizing = pendingFamiliarVerifications(this.entries.values());

    for (const [key, entry] of this.entries) {
      const familiars = admitted(entry.familiars);

      // a switch keeps a running reviewer for an exit frame that can still verify its receipt
      const reviewing =
        !entry.done &&
        !!this.switching &&
        familiars.some(({ planReview }) => planReview);

      if (!reviewing) for (const familiar of familiars) familiar.end('stopped');

      if (reviewing || (!entry.done && this.switching?.(key, entry.startedAt)))
        continue;

      if (!entry.done) this.publish(entry, 'stopped');

      // an ended plan review stays until the stream closes, since a buffered record can still contradict its exit
      if (!entry.done || !familiars.some(({ planReview }) => planReview))
        this.entries.delete(key);
    }

    return this.finalizing?.done;
  }

  /** stops, then closes the native stream, after which no exit frame can arrive for the reviewers stop kept. */
  async closeStream(
    rpc: Pick<JsonRpc, 'close'>,
    options: AgentStopOptions & { deadline: number },
  ): Promise<boolean> {
    void this.stop();
    const timedOut = await rpc.close(options);

    for (const entry of this.entries.values())
      for (const familiar of admitted(entry.familiars)) familiar.end('stopped');

    const pending = pendingFamiliarVerifications(this.entries.values());

    try {
      if (pending) await beforeDeadline(pending.done, options.deadline);
    } catch (error) {
      if (!(error instanceof NativeStopTimeout)) throw error;

      pending?.fail();

      return true;
    }

    return timedOut;
  }

  failPendingVerifications(): void {
    void this.stop();
    this.finalizing?.fail();
  }

  /**
   * completion and close can both reach one entry; they share its cleanup.
   * Codex reuses a freed process id, so only a record it still lists under this item is terminated.
   */
  private collect(entry: Command): Promise<void> {
    entry.cleanup ??= this.terminate(entry).catch((error: unknown) => {
      if (this.stopped) return;

      if (!admitted(entry.familiars).length) return;

      const names = admitted(entry.familiars)
        .map(({ subagent }) => subagent.name)
        .join(', ');

      this.emit({
        type: 'notice',
        text: `Witch could not confirm cleanup of ${names}: ${errorMessage(error)}`,
      });
    });

    return entry.cleanup;
  }

  private async terminate(entry: Command): Promise<void> {
    // the command can exit or its child thread can unload during the list read.
    if (!(await this.listed(entry)) || this.stopped || entry.terminal) return;

    const result = await this.rpc.request(
      'thread/backgroundTerminals/terminate',
      { threadId: entry.threadId, processId: entry.processId },
    );

    if (!z.object({ terminated: z.boolean() }).parse(result).terminated)
      throw new Error(
        'The native terminal was not found; check remaining jobs.',
      );

    entry.terminal = 'terminated';
  }

  terminated(id: string, startedAt: number): boolean {
    const entry = this.entries.get(id);

    return entry?.startedAt === startedAt && entry.terminal === 'terminated';
  }

  private async listed(entry: Command): Promise<boolean> {
    for await (const data of this.backgroundPages(entry.threadId)) {
      const terminal = data.find(({ itemId }) => itemId === entry.itemId);

      if (!terminal?.processId) continue;

      entry.processId ??= terminal.processId;

      return terminal.processId === entry.processId;
    }

    return false;
  }

  /** approval starts omit the handle and suppress the later native start; the list retains the same item id. */
  private async readHandle(entry: Command): Promise<void> {
    for await (const data of this.backgroundPages(entry.threadId)) {
      if (
        this.stopped ||
        this.closing ||
        entry.done ||
        this.entries.get(`${entry.threadId}/${entry.itemId}`) !== entry
      )
        return;

      const terminal = data.find((item) => item.itemId === entry.itemId);

      if (terminal) {
        if (!terminal.processId)
          throw new Error('The native terminal has no process handle.');

        entry.processId = terminal.processId;

        return;
      }
    }
  }

  private backgroundPages(threadId: string) {
    return pages(
      this.rpc,
      'thread/backgroundTerminals/list',
      { threadId },
      backgroundList,
    );
  }

  private async readBackground(threadId: string): Promise<void> {
    const candidates = [...this.entries].filter(
      ([, entry]) =>
        entry.threadId === threadId &&
        entry.ended &&
        !entry.done &&
        !entry.command,
    );

    if (!candidates.length) return;

    const read = ++this.listReads;

    for (const [, entry] of candidates) entry.reads++;

    this.reportUnlisted();

    try {
      const listed = new Map<string, string>();

      for await (const data of this.backgroundPages(threadId)) {
        if (this.stopped || this.closing) return;

        for (const { itemId, command } of data)
          listed.set(`${threadId}/${itemId}`, command);
      }

      for (const [id, entry] of candidates) {
        entry.listedRead = Math.max(entry.listedRead, read);
        const description = listed.get(id);

        if (
          description === undefined ||
          this.entries.get(id) !== entry ||
          entry.command ||
          entry.done
        )
          continue;

        entry.command = {
          id,
          description,
          status: 'running',
          startedAt: entry.startedAt,
          unlisted: entry.unlisted,
        };

        this.publish(entry);
      }
    } catch (error) {
      if (!this.stopped && !this.closing) {
        for (const [, entry] of candidates)
          entry.failedRead = Math.max(entry.failedRead, read);

        this.emit({
          type: 'notice',
          text: `Witch could not list Codex's background commands: ${errorMessage(error)}`,
        });
      }
    } finally {
      for (const [, entry] of candidates) entry.reads--;

      this.reportUnlisted();
    }
  }
}
