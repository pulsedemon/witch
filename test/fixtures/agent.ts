import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFile, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pendingReportReceipt } from '../../src/agents/familiar-report.js';
import { Placement } from '../../src/agents/placement.js';
import type {
  AgentAdapter,
  AgentSession,
  AgentStopOptions,
  AnswerInput,
  AccountReading,
  ExhaustedLimit,
  Model,
  ModelDiscoveryOptions,
  SessionInfo,
  SessionOptions,
  Skill,
  SkillCall,
  TurnPurpose,
  TurnResult,
  Usage,
  UserResponse,
  AgentEvent,
} from '../../src/agents/types.js';
import { peerRequestSchema } from '../../src/core/coordination/peer-requests.js';
import type { PeerRequest } from '../../src/core/coordination/peer-requests.js';
import type { DisplayItem } from '../../src/core/state.js';
import { agentDisplay, applyDisplayUpdate } from '../../src/core/state.js';

export function project(events: AgentEvent[]) {
  let items: DisplayItem[] = [];

  for (const event of events) {
    if (event.type === 'tool')
      items = applyDisplayUpdate(
        items,
        agentDisplay(event, event.id, 'Native', '/work'),
      );
  }

  return items;
}

/**
 * a `beforeConnect` that signals `entered`, then holds the connect until `release`, or until the connect aborts with
 * `onAbort: 'resolve'`; `onAbort: 'reject'` fails it with an AbortError instead. `failure` is thrown once it continues.
 */
export function holdConnect(
  entered: { resolve(): void },
  release?: PromiseWithResolvers<void>,
  {
    failure,
    onAbort,
  }: { failure?: Error; onAbort?: 'reject' | 'resolve' } = {},
): (options: SessionOptions) => Promise<void> {
  return async (options) => {
    if (onAbort === 'reject')
      options.signal?.addEventListener('abort', () =>
        release?.reject(new DOMException('Connect aborted', 'AbortError')),
      );

    entered.resolve();

    await (onAbort === 'resolve'
      ? new Promise((resolve) =>
          options.signal?.addEventListener('abort', resolve, { once: true }),
        )
      : release?.promise);

    if (failure) throw failure;
  };
}

/** holds gated turns until `open()`, which releases the current turn and every later one. */
export class TurnGate {
  private readonly opening = Promise.withResolvers<void>();
  private readonly entering = Promise.withResolvers<void>();
  private readonly finishing = Promise.withResolvers<TurnResult>();
  /** resolves once a gated turn has entered. */
  readonly entered = this.entering.promise;
  /** the first gated turn's result. */
  readonly result = this.finishing.promise;

  open(): void {
    this.opening.resolve();
  }

  async hold(ended: Promise<TurnResult>): Promise<TurnResult | undefined> {
    this.entering.resolve();

    return Promise.race([this.opening.promise.then(() => undefined), ended]);
  }

  finish(result: TurnResult): void {
    this.finishing.resolve(result);
  }
}

/** an in-process agent that reports a process and ends turns the way the real adapters do. */
export class FixtureAgent implements AgentAdapter {
  readonly inputs: {
    session: string;
    prompt: string;
    context?: string;
    familiarReports?: readonly string[];
    skill?: SkillCall;
    author?: 'witch';
    purpose?: TurnPurpose;
    answer?: AnswerInput;
    images?: readonly string[];
    typed?: true;
  }[] = [];
  /** prompts steered into a turn in flight. */
  readonly steers: string[] = [];
  /** the steered prompts sent as the person's typed text. */
  readonly typedSteers: string[] = [];
  /** the images of each entry in `steers`. */
  readonly steerImages: (readonly string[])[] = [];
  readonly contextSteers: string[] = [];
  /** the calls of the spells and native commands sessions took as steers. */
  readonly skillSteers: SkillCall[] = [];
  /** the `!` commands sessions ran. */
  readonly shells: string[] = [];
  readonly compactions: string[] = [];
  /** a gated command finishes as the interrupt lands, as a fast one can. */
  finishShellOnInterrupt = false;
  /** an interrupt reports the turn's steered prompts unread, as Claude Code does for those it still holds. */
  unreadOnInterrupt = false;
  /** the turn in flight refuses steered prompts, as Codex refuses one for a turn that has just ended. */
  refuseSteer = false;
  /** the turn in flight refuses a steered spell or native command, as Codex does. */
  refuseSkillSteer = false;
  /** the turn in flight has replied and a familiar holds it open, as Claude's does. */
  replied = false;
  takesModel = false;
  /** models a turn can't take, as Codex can't reload its compaction window mid-turn. */
  readonly reloads = new Set<string>();
  /** what each session's `skills()` returns. */
  skills: Skill[] = [];
  failSkills = false;
  readonly sessions: { options: SessionOptions; session: AgentSession }[] = [];
  reportProcess = true;
  readonly selections: [string, string | null | undefined][] = [];
  readonly responses: [string, UserResponse][] = [];
  readonly stops: {
    operation: 'interrupt' | 'close';
    options?: AgentStopOptions;
  }[] = [];
  failConnect = false;
  /** the next `models()` rejects, as a failed Codex `model/list` does. */
  failModels = false;
  failDiscovery = false;
  readonly discoveries: ModelDiscoveryOptions[] = [];
  readonly catalog: Model[];
  /** an effort connect and selectModel reject, as Claude Code rejects one outside its levels. */
  invalidEffort?: string;
  /** a model connect accepts and checkModel rejects, as Codex does one missing from its catalog. */
  invalidModel?: string;
  failClose = false;
  failInterrupt = false;
  interruptNext = false;
  /** the next turn fails once its gate opens, as a native error ends one. */
  failNext = false;
  /** a turn whose prompt it matches fails once its gate opens, with confirmed usage exhaustion. */
  exhaust?: (prompt: string) => boolean;
  /** the limit an `exhaust` failure reports. */
  exhaustLimit?: ExhaustedLimit;
  /** the next compaction fails once its gate opens, with confirmed usage exhaustion. */
  exhaustCompaction = false;
  peerReply?: (requests: PeerRequest[]) => string;
  /** a completed turn's answer in place of the default, when it returns one. */
  reply?: (prompt: string) => string | undefined;
  gate?: TurnGate;
  /** what a session reports as its usage when it connects. */
  connectUsage?: Usage;
  /** a usage event the session sends while it lists its models. */
  modelsUsage?: Usage;
  /** skills the session changes to while it lists its models, as an event and in what `skills()` returns. */
  modelsSkills?: Skill[];
  /** what a completed turn reports as its session's usage. */
  turnUsage?: Usage;
  /** the compact-hook readers its sessions hold, newest last, which Claude's hook reads from the end. */
  readonly compactionReaders: (() => Promise<string | undefined>)[] = [];
  /** what its sessions report of automatic review. */
  permissions?: SessionInfo['permissions'];
  /** runs before a connect does anything else. */
  beforeConnect?: (options: SessionOptions) => Promise<void>;
  /** runs before checkModel decides. */
  beforeCheck?: () => Promise<void>;
  /** runs as each turn is sent, after its input is recorded, as an agent's edits during the turn would. */
  onSend?: (prompt: string) => Promise<void>;
  /** account reads are kept apart from model discovery. */
  accountReading: AccountReading = { limits: [] };
  accountRead?: (
    options: ModelDiscoveryOptions,
    previous: AccountReading,
  ) => Promise<AccountReading>;
  readonly accountReads: ModelDiscoveryOptions[] = [];
  /** gives the sessions it connects a live account read, which reports its result as a `usage` event. */
  sessionRead?: () => Promise<AccountReading>;
  /** set to give the runtime family aliases, as Claude's adapter has. */
  latest?: (options: ModelDiscoveryOptions) => Promise<Record<string, string>>;

  constructor(
    readonly id: string,
    public label = id,
  ) {
    this.catalog = [
      { id: `${id}-model`, label: `${id}-model`, efforts: [] },
      { id: `${id}-big`, label: `${id}-big`, efforts: ['high'] },
    ];
  }

  async models(options: ModelDiscoveryOptions): Promise<Model[]> {
    this.discoveries.push(options);
    options.signal?.throwIfAborted();

    if (this.failDiscovery) throw new Error('Discovery failed');

    return this.catalog;
  }

  async accountUsage(
    options: ModelDiscoveryOptions,
    previous: AccountReading,
  ): Promise<AccountReading> {
    this.accountReads.push(options);
    options.signal?.throwIfAborted();

    return this.accountRead
      ? this.accountRead(options, previous)
      : this.accountReading;
  }

  async connect(options: SessionOptions): Promise<AgentSession> {
    await this.beforeConnect?.(options);

    if (this.failConnect) throw new Error('Destination unavailable');

    if (options.effort && options.effort === this.invalidEffort)
      throw new Error('Invalid effort');

    let info: SessionInfo = {
      id: options.resume ?? randomUUID(),
      agent: this.id,
      model: options.model ?? `${this.id}-model`,
      permissionMode: 'default',
      hasHistory: true,
      effort: options.effort,
      ...(options.contextWindow && { contextWindow: options.contextWindow }),
      ...(this.permissions && { permissions: this.permissions }),
    };

    options.onEvent({ type: 'info', info });

    // a bounded stand-in for the native process, never the test runner's pid
    const sleeper = this.reportProcess
      ? spawn('/bin/sleep', ['30'], { stdio: 'ignore' })
      : undefined;

    const checkoutStopped = sleeper
      ? new Promise<void>((resolve) => sleeper.once('close', () => resolve()))
      : Promise.resolve();

    if (sleeper) {
      sleeper.unref();
      await options.onProcess(sleeper.pid);
    }

    let closed = false;
    let placement: Placement | undefined;

    // placement can be interrupted before a turn is available for steering.
    const beginPlacement = () => {
      if (closed) throw new Error('Session closed');

      return (placement = new Placement());
    };

    const unsent = {
      status: 'interrupted',
      text: '',
      inputUnsent: true,
    } as const;

    let turn: PromiseWithResolvers<TurnResult> | undefined;
    // apart from `turn`, so steering is refused while a command runs, as the real agents refuse it
    let shell: PromiseWithResolvers<TurnResult> | undefined;
    let steered: string[] = [];
    let usage: Usage = this.connectUsage ?? {};
    const replied = () => this.replied && !!turn && !closed;

    const shellRow = (command: string) =>
      options.onEvent({
        type: 'tool',
        id: randomUUID(),
        title: command,
        text: `ran ${command}\n`,
        done: true,
        shell: true,
      });

    const takesModel = () =>
      !closed && !!turn && !shell && (this.takesModel || replied());

    const readers = this.compactionReaders;
    const { sessionRead } = this;

    const session: AgentSession = {
      checkoutStopped,
      restoreCompactionContext: (read) => {
        // a wrapper per registration, as Claude's handler keeps, so a remover takes out only its own binding
        const entry = () => read();
        readers.push(entry);

        return () => {
          const index = readers.indexOf(entry);

          if (index >= 0) readers.splice(index, 1);
        };
      },
      get info() {
        return info;
      },
      get usage() {
        return usage;
      },
      get closed() {
        return closed;
      },
      get replied() {
        return replied();
      },
      get takesModel() {
        return takesModel();
      },
      backgroundActive: false,
      canSelectModel: (model) =>
        !closed &&
        !shell &&
        (!turn || ((this.takesModel || replied()) && !this.reloads.has(model))),
      contextUsage: async () => usage.context,
      ...(sessionRead && {
        readAccountUsage: async () => {
          usage = { ...usage, account: await sessionRead() };
          options.onEvent({ type: 'usage', usage });
        },
      }),
      compact: async (canStart, onWrite) => {
        const attempt = beginPlacement();

        if ((canStart && !(await attempt.wait(canStart))) || attempt.stopped)
          return unsent;

        onWrite?.('compact');
        this.compactions.push(info.id);
        turn = Promise.withResolvers<TurnResult>();
        const held = this.gate ? await this.gate.hold(turn.promise) : undefined;
        turn = undefined;

        if (held) return held;

        if (this.exhaustCompaction) {
          this.exhaustCompaction = false;

          return {
            status: 'failed',
            text: '',
            error: 'Usage limit reached',
            exhausted: true,
            ...(this.exhaustLimit && { limit: this.exhaustLimit }),
          };
        }

        if (this.failNext) {
          this.failNext = false;

          return { status: 'failed', text: '', error: 'Compaction failed' };
        }

        options.onEvent({ type: 'compacted' });

        return { status: 'completed', text: '' };
      },
      skills: async () => {
        if (this.failSkills) throw new Error('Skills unavailable');

        return this.skills;
      },
      models: async () => {
        if (this.failModels) {
          this.failModels = false;

          throw new Error('model/list failed');
        }

        if (this.modelsSkills) {
          this.skills = this.modelsSkills;
          options.onEvent({ type: 'skills', skills: this.skills });
        }

        if (this.modelsUsage) {
          usage = this.modelsUsage;
          options.onEvent({ type: 'usage', usage });
        }

        return this.catalog;
      },
      checkModel: async (model) => {
        await this.beforeCheck?.();

        if (model === this.invalidModel) throw new Error('Unknown model');
      },
      selectModel: async (model, effort, contextWindow) => {
        if (effort && effort === this.invalidEffort)
          throw new Error('Invalid effort');

        this.selections.push([model, effort]);

        info = {
          ...info,
          // the pinned Claude CLI reports a mid-session `[1m]` switch by its bare id
          model: this.id === 'claude' ? model.replace(/\[1m\]$/, '') : model,
          effort: effort === undefined ? info.effort : (effort ?? undefined),
          ...((contextWindow ?? info.contextWindow) && {
            contextWindow: contextWindow ?? info.contextWindow,
          }),
        };
      },
      respond: (id, response) => {
        this.responses.push([id, response]);
      },
      shell: async (command, onWrite, canDispatch): Promise<TurnResult> => {
        if (closed) throw new Error('Session closed');

        if (canDispatch?.() === false) return unsent;

        onWrite?.();
        this.shells.push(command);
        shellRow(command);
        shell = Promise.withResolvers<TurnResult>();

        const held = this.gate
          ? await this.gate.hold(shell.promise)
          : undefined;

        shell = undefined;

        if (held) return held;

        if (this.failNext) {
          this.failNext = false;

          return { status: 'failed', text: '', error: 'Overloaded' };
        }

        return { status: 'completed', text: '' };
      },
      steer: async (
        prompt,
        { command, skill, contextOnly, images = [], typed, onWrite } = {},
      ) => {
        if (
          !turn ||
          closed ||
          this.refuseSteer ||
          (skill && this.refuseSkillSteer)
        )
          return false;

        onWrite?.();

        if (contextOnly) this.contextSteers.push(prompt);
        else {
          this.steers.push(prompt);
          this.steerImages.push(images);

          if (typed) this.typedSteers.push(prompt);
        }

        if (skill) this.skillSteers.push(skill);

        if (command === undefined) {
          if (!contextOnly) steered.push(prompt);
        } else {
          this.shells.push(command);
          shellRow(command);
        }

        return true;
      },
      interrupt: async (options) => {
        this.stops.push({ operation: 'interrupt', options });

        if (this.failInterrupt) throw new Error('Interrupt failed');

        placement?.stop();

        shell?.resolve({
          status: this.finishShellOnInterrupt ? 'completed' : 'interrupted',
          text: '',
        });

        turn?.resolve({
          status: 'interrupted',
          text: '',
          ...(this.unreadOnInterrupt ? { unread: steered } : {}),
        });
      },
      close: async (stop) => {
        this.stops.push({ operation: 'close', options: stop });
        closed = true;
        placement?.stop();
        turn?.resolve({ status: 'failed', text: '', error: 'Session closed' });

        try {
          if (this.failClose) throw new Error('Close failed');
        } finally {
          if (sleeper) {
            sleeper.kill();
            await options.onProcess(undefined);
          }
        }
      },
      send: async (prompt, input = {}): Promise<TurnResult> => {
        const {
          skill,
          context,
          purpose = 'user',
          answer,
          images = [],
          typed,
          canStart,
          beforeInput,
          onWrite,
          canDispatch,
        } = input;

        const attempt = beginPlacement();
        const beforeReports = this.id === 'codex' && context !== undefined;

        const refused = () => ({
          ...unsent,
          ...pendingReportReceipt(input.familiarReports),
        });

        if (beforeReports) {
          if ((canStart && !(await attempt.wait(canStart))) || attempt.stopped)
            return refused();

          onWrite?.('context');
        }

        const { familiarReports: pendingReports, canStart: start } =
          attempt.reports(input, beforeReports);

        const familiarReports =
          typeof pendingReports === 'function'
            ? await pendingReports()
            : pendingReports;

        if (
          familiarReports === false ||
          (start && !(await attempt.wait(start))) ||
          (beforeInput && !(await attempt.wait(beforeInput))) ||
          attempt.stopped ||
          canDispatch?.() === false
        )
          return refused();

        if (!beforeReports && typed && context !== undefined)
          onWrite?.('context');

        onWrite?.('input');

        this.inputs.push({
          session: info.id,
          prompt,
          ...(context === undefined ? {} : { context }),
          ...(familiarReports?.length && { familiarReports }),
          ...(skill ? { skill } : {}),
          ...(purpose === 'user' ? {} : { author: 'witch' as const, purpose }),
          ...(answer ? { answer } : {}),
          ...(images.length ? { images } : {}),
          ...(typed ? { typed } : {}),
        });

        if (this.onSend) await this.onSend(prompt);

        // MEMORY.md merges both sides, so a note that can conflict goes elsewhere
        // markers can arrive in a report as well as the prompt
        const sent = [prompt, ...(familiarReports ?? [])].join('\n');
        const note = /remember:(\S+)/.exec(sent)?.[1];

        if (note)
          await writeFile(
            join(options.memoryDirectories[1]!, 'notes.md'),
            note,
          );

        if (sent.includes('remember-port'))
          await writeFile(
            join(options.memoryDirectories[1]!, 'MEMORY.md'),
            'Use port 4567.',
          );

        if (sent.includes('symlink-note'))
          await symlink(
            tmpdir(),
            join(options.memoryDirectories[1]!, 'linked.md'),
          );

        if (this.interruptNext) {
          this.interruptNext = false;

          return { status: 'interrupted', text: '' };
        }

        turn = Promise.withResolvers<TurnResult>();
        steered = [];
        const held = this.gate ? await this.gate.hold(turn.promise) : undefined;
        turn = undefined;
        let result = held;

        if (!result && this.failNext) {
          this.failNext = false;
          result = { status: 'failed', text: '', error: 'Overloaded' };
        }

        if (!result && this.exhaust?.(prompt))
          result = {
            status: 'failed',
            text: '',
            error: 'Usage limit reached',
            exhausted: true,
            ...(this.exhaustLimit && { limit: this.exhaustLimit }),
          };

        if (!result) {
          let text =
            this.reply?.(prompt) ??
            (prompt.includes('handoff summary')
              ? `${this.id}: finish the migration`
              : 'Done.');

          if (purpose === 'peer-answer') {
            const path = /Read their messages from ("(?:[^"\\]|\\.)*")/.exec(
              context ?? '',
            )?.[1];

            if (!path) throw new Error('Missing peer request file');

            const requests = peerRequestSchema
              .array()
              .parse(
                JSON.parse(await readFile(JSON.parse(path) as string, 'utf8')),
              );

            text =
              this.peerReply?.(requests) ??
              JSON.stringify({
                answers: requests.map(({ id }) => ({ id, message: 'Done.' })),
              });
          } else options.onEvent({ type: 'text', id: randomUUID(), text });

          if (this.turnUsage) {
            usage = this.turnUsage;
            options.onEvent({ type: 'usage', usage });
          }

          result = { status: 'completed', text };
        }

        if (familiarReports?.length && result.status === 'completed')
          result = { ...result, familiarReportDelivery: 'consumed' };

        this.gate?.finish(result);

        return result;
      },
    };

    this.sessions.push({ options, session });

    return session;
  }
}
