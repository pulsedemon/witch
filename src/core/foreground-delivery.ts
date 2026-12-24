import { contextStart } from './state.js';
import type { PhaseResume } from './turn-options.js';
import type { AgentSession, TurnResult } from '../agents/types.js';
import type { SessionCoordination } from './coordination/coordination.js';
import type { DeliveryHost } from './delivery-host.js';
import type { RuntimeSwitch } from './runtime-switch.js';
import type { SessionLink } from './session-link.js';
import type { TurnRunner } from './turn-runner.js';
import type { Attachments } from './attachments.js';
import type { Pending } from './queue.js';
import { confirmed, type WorkPhase } from './runtime/balancing.js';
import { shellCommand, skillCall } from './prompts.js';
import { answers } from './queue.js';
import { reportsModel } from './runtime/models.js';
import {
  PhaseIneligible,
  PhaseSuperseded,
  selectedModel,
} from './runtime/selection.js';
import { steerPrompt } from './runtime/submission.js';

export class ForegroundDelivery {
  constructor(
    private readonly host: DeliveryHost,
    private readonly link: SessionLink,
    private readonly turns: TurnRunner,
    private readonly runtimes: RuntimeSwitch,
    private readonly attachments: Attachments,
    private readonly held: () => boolean,
    private readonly automaticReady: () => boolean,
    private readonly steerable: (ordinary: boolean) => boolean,
    private readonly recordQueue: () => boolean,
  ) {}
  private phaseGeneration = 0;
  private pendingPhase?: {
    phase: WorkPhase;
    source: AgentSession;
    /** the model the turn yielded on; a phase that moves off it needs included usage until its input is sent. */
    from: string;
    target: string;
    /** the window the source had measured when the phase was requested, which the target must still cover. */
    window?: number;
    generation: number;
  };
  private attemptedPhase?: WorkPhase;
  /** the prompt row of the turn that last requested planning, where a later execution's images start. */
  private planOrigin?: { conversation: string; row: string };
  private planRequested = false;
  /** a yielded turn that settled under a delivery hold, resumed once delivery reopens. */
  private parked?: TurnResult;
  private parkedForRecovery = false;

  finish(): void {
    if (this.planRequested) this.planOrigin = this.turnOrigin();
    else if (
      !this.attemptedPhase &&
      this.turnOrigin()?.row !== this.planOrigin?.row &&
      !this.replied()
    )
      this.planOrigin = undefined;

    this.planRequested = false;

    if (this.parked) return;

    if (this.pendingPhase) this.cancelPhase();

    this.attemptedPhase = undefined;
  }
  cancelPhase(input = false): void {
    if (input && this.pendingPhase)
      this.turns.retain(this.host.current().id, [
        'New user input canceled the pending phase change.',
      ]);

    this.phaseGeneration++;

    // finish() returns early while a turn is parked, so its attempt would otherwise refuse the next turn's request
    if (this.parked) this.attemptedPhase = undefined;

    this.parked = undefined;
    this.parkedForRecovery = false;

    if (this.pendingPhase) {
      this.host.notice(`Canceled pending ${this.pendingPhase.phase} switch.`);
      this.pendingPhase = undefined;
    }
  }

  readonly requestPhase: NonNullable<SessionCoordination['requestPhase']> = (
    phase,
  ) => {
    const source = this.link.session;
    const pending = this.pendingPhase;

    if (phase === 'plan') this.planRequested = true;

    if (pending && pending.phase !== phase)
      throw new Error('End this turn before requesting another phase.');

    if (pending)
      return {
        kind: 'phase',
        decision: 'yield',
        reason: `Switching to ${pending.target}.`,
      };

    if (
      !source ||
      this.host.cancelled() ||
      this.held() ||
      this.host.snapshot().phase !== 'running'
    )
      throw new Error('This turn can no longer change phase.');

    const target =
      phase !== this.attemptedPhase &&
      !this.host.snapshot().queue.length &&
      this.runtimes.phaseChoice(phase);

    this.attemptedPhase = phase;

    if (!target)
      return {
        kind: 'phase',
        decision: 'continue',
        reason: `Keeping ${selectedModel(source, this.host.current().sessions[source.info.agent])} for ${phase}.`,
      };

    this.pendingPhase = {
      phase,
      source,
      from: selectedModel(
        source,
        this.host.current().sessions[source.info.agent],
      ),
      target: target.id,
      window: source.usage.contextWindow,
      generation: this.phaseGeneration,
    };

    this.host.notice(
      `Pending ${phase} switch to ${target.id} after this turn.`,
    );

    return {
      kind: 'phase',
      decision: 'yield',
      reason: `Switching to ${target.id}.`,
    };
  };

  get phasePending() {
    return !!this.pendingPhase;
  }

  /** a new request that asked for no phase starts other work, so a later execution doesn't carry the earlier plan's images. */
  private replied(): boolean {
    const { items } = this.host.snapshot();
    const row = this.turnOrigin()?.row;
    const prompt = items.find(({ id }) => id === row)?.text.trim() ?? '';

    return !row || answers(prompt) || /^approved[.!]?$/iu.test(prompt);
  }

  get parkedPhase() {
    return !!this.parked;
  }

  private turnOrigin() {
    const prompt = this.turns.lastPrompt;

    return prompt?.conversation === this.host.current().id ? prompt : undefined;
  }

  /** the images of the prompt rows and steers from the phase's origin onward, within the current context. */
  private images(phase: WorkPhase): string[] {
    const conversation = this.host.current();
    const { items } = this.host.snapshot();
    const rows = items.slice(contextStart(items));
    const plan = this.planOrigin;

    const origin =
      phase === 'execute' && plan?.conversation === conversation.id
        ? plan.row
        : undefined;

    let start = rows.findIndex(({ id }) => id === origin);

    if (start < 0)
      start = rows.findIndex(({ id }) => id === this.turnOrigin()?.row);

    if (start < 0) return [...(conversation.lastTurn?.images ?? [])];

    return rows
      .slice(start)
      .flatMap((item) =>
        item.kind === 'user' && !item.unread ? (item.images ?? []) : [],
      );
  }

  async resumeParked(): Promise<void> {
    const result = this.parked;
    this.parked = undefined;

    if (this.parkedForRecovery && this.pendingPhase && this.link.session)
      this.pendingPhase.source = this.link.session;

    this.parkedForRecovery = false;

    if (result) await this.runPhases(result);
  }

  async runPhases(result: TurnResult | undefined) {
    const conversation = this.host.current();

    while (
      this.pendingPhase &&
      result?.status === 'completed' &&
      !result.inputUnsent &&
      this.automaticReady()
    ) {
      const { phase, source, from, target, window, generation } =
        this.pendingPhase;

      this.pendingPhase = undefined;

      const current = () =>
        this.phaseGeneration === generation &&
        this.host.record() === conversation &&
        !this.host.closed() &&
        !this.host.cancelled() &&
        !this.held() &&
        !this.host.snapshot().queue.length;

      if (
        !current() ||
        !conversation.lastTurn ||
        this.link.session !== source ||
        source.closed
      )
        break;

      const images = this.images(phase);
      const prompt = `Continue the original user request in the ${phase} phase on the selected model. This phase was already requested. Keep all original constraints, approvals and follow-up audit obligations. Do only authorized work. Stop after delivering a plan when planning alone was requested.`;
      let next: TurnResult | undefined;

      await this.host.operate(async () => {
        const choice = this.runtimes.phaseChoice(phase);

        const before = selectedModel(
          source,
          conversation.sessions[source.info.agent],
        );

        const beforeEffort = source.info.effort ?? source.info.nativeEffort;
        let dispatchable = current;

        if (choice?.id === target) {
          try {
            await this.runtimes.changeModel(
              choice,
              (apply) => this.link.changeModel(choice, apply),
              current,
            );

            if (this.link.session !== source) return;

            // input that won while the selection was saving runs on the model it interrupted. a stop keeps the
            // saved phase model, since a restore would be refused after changing only the live session
            if (!current()) {
              if (
                before !== target &&
                !source.closed &&
                !this.host.cancelled()
              ) {
                const restore = {
                  agent: source.info.agent,
                  id: before,
                  ...(beforeEffort && { effort: beforeEffort }),
                  automatic: true,
                };

                await this.runtimes
                  .changeModel(restore, (apply) =>
                    this.link.changeModel(restore, apply),
                  )
                  .catch((error: unknown) => this.host.report(error));
              }

              return;
            }

            if (!reportsModel(source.info.model, target)) return;

            // a balancing move closes the source, and the destination's placement confirms its own usage.
            // the window is read again as the turn starts, and a read one that fell below the window the phase was requested on stops it
            const placed = () => this.link.session !== source;

            const covers = () =>
              reportsModel(source.info.model, target) &&
              (source.info.agent !== 'claude' ||
                source.usage.contextWindow === undefined ||
                source.usage.contextWindow >= (window ?? 0));

            dispatchable =
              from === target
                ? () => current() && (placed() || covers())
                : () =>
                    current() &&
                    (placed() ||
                      (covers() &&
                        confirmed(
                          this.host.snapshot(),
                          source,
                          { agent: source.info.agent, id: target },
                          Date.now(),
                        )));

            const effort = source.info.effort ?? source.info.nativeEffort;

            this.host.notice(
              `${before === target ? 'Kept ' + target : 'Changed ' + before + ' to ' + target} for ${phase}${effort ? ' at ' + effort + ' effort' : ''}.`,
            );
          } catch (error) {
            if (error instanceof PhaseSuperseded) return;

            if (
              !(error instanceof PhaseIneligible) ||
              this.link.session !== source ||
              source.closed
            )
              throw error;

            this.host.notice(
              `Keeping ${before} because ${target} is no longer eligible: ${error.message}`,
            );
          }
        } else
          this.host.notice(
            `Keeping ${before} because ${target} is no longer eligible.`,
          );

        if (!current() || this.link.session !== source || source.closed) return;

        next = await this.turns.run(prompt, 'turn', {
          silent: 'phase',
          workPhase: phase,
          images,
          canDispatch: dispatchable,
        });
      });

      // memory recovery reconnects the conversation, so the phase resumes on whatever session it leaves
      const recovering = !next && this.host.snapshot().phase === 'recovery';

      // a hold that won before the first native write keeps the phase for when delivery reopens
      if (
        (next?.inputUnsent || recovering) &&
        this.phaseGeneration === generation &&
        this.host.record() === conversation &&
        !this.host.cancelled() &&
        !this.host.closed() &&
        !this.automaticReady()
      ) {
        this.pendingPhase = { phase, source, from, target, window, generation };
        this.parked = result;
        this.parkedForRecovery = recovering;

        return;
      }

      result = next;

      if (result?.exhausted && current()) {
        const resume: PhaseResume = { phase, prompt, current, images };
        await this.runtimes.continueAfterExhaustion(result, undefined, resume);
        result = resume.result;

        if (this.host.snapshot().phase === 'recovery') break;
      }

      if (!result || result.inputUnsent)
        this.host.notice(`The ${phase} continuation was not delivered.`);
      else if (phase === 'plan') {
        this.planOrigin = this.turnOrigin() ?? this.planOrigin;
        this.planRequested = false;
      } else this.planOrigin = undefined;
    }

    if (
      this.pendingPhase &&
      result?.status === 'completed' &&
      !result.inputUnsent &&
      !this.automaticReady()
    ) {
      this.parked = result;

      return;
    }

    this.finish();
  }

  /** `direct` marks a prompt the user just sent, rather than one leaving the queue. */
  async steer(entry: Pending, direct = false): Promise<boolean> {
    const { prompt } = entry;
    const move = this.host.record()?.handoff;

    if (
      this.runtimes.backgroundPending ||
      (move?.balanced &&
        (!move.activated || move.unsubmitted || move.submission))
    )
      return false;

    const session = this.link.session;
    const turn = this.turns.steerable;
    const command = shellCommand(prompt);
    const skill = skillCall(prompt, this.host.snapshot().skills);
    const ordinary = direct && command === undefined && !skill;

    if (!session || !this.steerable(ordinary)) return false;

    // the turn can settle meanwhile and let a Witch-started turn begin, which must not take a prompt sent before it
    const moved = () =>
      !this.steerable(ordinary) ||
      this.turns.steerable !== turn ||
      this.link.session !== session;

    // everything steered in, `!` commands too, follows the context resent after a compaction no hook restored
    if (this.turns.contextResent) {
      while (this.turns.contextResent) await this.turns.contextResent;

      if (moved()) return false;
    }

    if (
      command !== undefined &&
      (this.host.reviews.active || !this.host.replied())
    )
      return false;

    const ids = command === undefined ? this.attachments.resolve(prompt) : [];
    let images: string[] | undefined;

    if (ids.length) {
      // a failure leaves the prompt queued, and its own turn reports it
      images = await this.attachments
        .prepare(ids, this.host.files()!)
        .catch(() => undefined);

      if (!images || moved()) return false;
    }

    const steering = steerPrompt({
      files: this.host.files()!,
      entry,
      session,
      moved,
      images,
      skill,
      command,
      record: () => this.recordQueue(),
      show: (id) => this.host.userRow(prompt, images, id),
      report: (error) => this.host.report(error),
    });

    if (command === undefined || move?.balanced) this.turns.steered(steering);

    return steering;
  }
}
