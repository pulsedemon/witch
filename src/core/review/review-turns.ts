import type { ReviewHold, TurnResult } from '../../agents/types.js';
import { errorMessage } from '../../errors.js';
import type { Workspace } from '../../memory/workspace.js';
import { settleMemory } from '../memory-settlement.js';
import type { SessionLink } from '../session-link.js';
import type { Snapshot } from '../snapshot.js';
import type { ConversationRecord } from '../state.js';
import type { TurnRunner } from '../turn-runner.js';
import type { Correction } from './review.js';
import type { Unsettled } from './review-host.js';
import { ExpandedReviewRefusal } from './review-staging.js';
import type { Reviewers } from './reviewers.js';

export interface ReviewTurnsHost {
  conversation(): ConversationRecord;

  workspace(): Workspace;

  cancelled(): boolean;

  halted(): boolean;

  snapshot(): Pick<Snapshot, 'phase'>;

  /** sets whether a failed turn holds the queue for the composer. */
  failed(failed: boolean): void;

  notice(text: string): void;

  report(error: unknown): void;

  /** runs an operation in the running phase. */
  operate(operation: () => Promise<void>): Promise<void>;

  /** the running review's hold; undefined with no live target, once it ended, or once its reviewers were retained past a stop. */
  held(): ReviewHold | undefined;
}

export interface QueuedTurn {
  delivered: boolean;
  result?: TurnResult;
}

/** one reviewer wait of one review. */
interface Window {
  token: object;
  /** set once a prompt turn delivered its input and did not settle, so the window takes no other and its review stops with it. */
  refusal?: string;
}

const reading =
  "A /review is still running. This turn can read and answer, but leave the working tree and the checked-out commit unchanged until Witch reports the review's outcome: a change to a reviewed file stops the review. Take up checkout work on a later prompt.";

/** the turns that run inside a /review's operation: its corrections, and the user's prompts while its reviewers run. */
export class ReviewTurns {
  constructor(
    private readonly host: ReviewTurnsHost,
    private readonly turns: Pick<TurnRunner, 'run'>,
    private readonly link: Pick<SessionLink, 'settlement'>,
    private readonly prompts: {
      /** whether delivery could start a prompt turn now. */
      ready(): boolean;

      /** takes the queue's next turn and runs it with `reviewPrompt` as its context, without an operation of its own. */
      run(reviewPrompt: string): Promise<QueuedTurn>;
    },
  ) {}

  /** the review operation in progress, which a reviewer wait retained past its stop no longer belongs to. */
  private token?: object;
  private window?: Window;
  /** `dispatched` once its input can go, when the agent's calls are the prompt's. */
  private turn?: { token: object; dispatched: boolean; done: Promise<void> };

  /** whether a prompt turn is in flight, which nothing steers into. */
  get prompting(): boolean {
    return !!this.turn?.dispatched;
  }

  /** the review's hold as the session sees it, marked while a prompt turn is open. */
  hold(): ReviewHold | undefined {
    const held = this.host.held();

    return this.prompting
      ? { ...(held ?? { names: [], paths: [] }), prompt: true }
      : held;
  }

  /** runs a review's rounds as one operation, which settles after its prompt turn still in flight. */
  operation(rounds: () => Promise<void>): Promise<void> {
    return this.host.operate(async () => {
      const token = (this.token = {});

      try {
        await rounds();
      } finally {
        await this.joined(token);

        if (this.token === token) this.token = undefined;
      }
    });
  }

  /** `reviewers` with the user's prompts answered while they run; reads `run` at call time, since tests replace it. */
  reviewers(reviewers: Pick<Reviewers, 'run'>): Pick<Reviewers, 'run'> {
    return { run: (batch) => this.during(() => reviewers.run(batch)) };
  }

  /** runs the reviewers while the user's queued prompts go to the agent as turns; settles after its last such turn, and refuses when one delivered and did not settle. */
  private async during<T>(reviewers: () => Promise<T>): Promise<T> {
    const window: Window | undefined = this.token && { token: this.token };
    this.window = window;
    this.wake();
    let result: T;

    try {
      result = await reviewers();
    } finally {
      if (this.window === window) this.window = undefined;

      if (window) await this.joined(window.token);
    }

    // a stop reports its own reason
    if (
      window?.refusal &&
      !this.host.cancelled() &&
      this.token === window.token
    )
      throw new ExpandedReviewRefusal(window.refusal);

    return result;
  }

  private async joined(token: object): Promise<void> {
    if (this.turn?.token === token) await this.turn.done;
  }

  /** starts a prompt turn when one may start. */
  wake(): void {
    const window = this.window;

    if (!this.open(window) || this.turn || !this.prompts.ready()) return;

    const turn = {
      token: window.token,
      dispatched: false,
      done: Promise.resolve(),
    };

    this.turn = turn;

    turn.done = this.answer(window, turn)
      .catch((error: unknown) => {
        this.host.report(error);

        return false;
      })
      .then((again) => {
        this.turn = undefined;

        // one that never delivered waits for the next send or wake, as a drain stops after one
        if (again) this.wake();
      });
  }

  private open(window: Window | undefined): window is Window {
    return (
      !!window &&
      window === this.window &&
      window.token === this.token &&
      !window.refusal
    );
  }

  /** whether the turn delivered its prompt and settled. */
  private async answer(
    window: Window,
    turn: { dispatched: boolean },
  ): Promise<boolean> {
    // a native run's notes wait for the review's own settlement, and a turn's memory setup refuses them
    if (await this.host.workspace().isDirty()) return false;

    if (!this.open(window) || !this.prompts.ready()) return false;

    turn.dispatched = true;

    const { delivered, result } = await this.prompts.run(
      reading +
        (this.host.conversation().agent === 'claude'
          ? ' Use mcp__witch_review_issues__issue for its supported actions under the standing issue rules. Defer other issue actions until the review ends.'
          : ' For GitHub issue work under the standing issue rules, run gh from outside the checkout with an explicit repository.'),
    );

    if (!delivered) return false;

    const refusal = 'a prompt sent during the review did not settle';

    try {
      const done = await this.settled(result);

      if (done && !('unsettled' in done)) return true;

      window.refusal = done ? `${refusal}: ${done.unsettled}` : refusal;
    } catch (error) {
      window.refusal = `${refusal}: ${errorMessage(error)}`;

      throw error;
    }

    return false;
  }

  /** the review's correction turn: its final answer once it and its memory publication settle, what kept a completed turn from settling, or the usage refusal of a correction whose review continues elsewhere. */
  async correction(
    { instruction, report, byFile, check, continues }: Correction,
    delivered?: () => void,
  ): Promise<string | TurnResult | Unsettled | undefined> {
    const turn = await this.turns.run(instruction, 'correction', {
      silent: 'correction',
      delivered,
      report: { text: report, check, requireFinalAnswer: byFile },
      continues,
    });

    if (continues && turn?.status === 'failed' && turn.exhausted) {
      // no switch holds the queue once a stop has won.
      if (this.host.cancelled()) this.host.failed(true);

      return turn;
    }

    const done = await this.settled(turn);

    return done && ('unsettled' in done ? done : (done.final ?? done.text));
  }

  /** the turn's result once it completed and its memory publication settled, or what kept a completed turn from settling. */
  private async settled(
    done: TurnResult | undefined,
  ): Promise<TurnResult | Unsettled | undefined> {
    if (done?.status !== 'completed') return;

    const unsettled = await this.unsettled();

    return unsettled ? { unsettled } : done;
  }

  /** publishes a completed turn's memory unless something already holds it, and names what kept the turn from settling. */
  private async unsettled(): Promise<string | undefined> {
    const { host } = this;
    const unsaved = 'memory notes were left unsaved';

    /** a close asks a stop too, so its phase is read first. */
    const stopped = () =>
      host.snapshot().phase === 'closing'
        ? 'Witch is closing'
        : host.cancelled()
          ? 'a stop was asked'
          : host.halted()
            ? 'a failure or error is unresolved'
            : undefined;

    const before = stopped() ?? (host.conversation().activity && unsaved);

    if (before) return before;

    const settled = await this.link.settlement.run((beside) =>
      settleMemory(host.workspace(), beside),
    );

    if (settled?.failure)
      host.notice(`Memory publication failed: ${settled.failure}`);

    // a stop or error during memory settlement also ends the review.
    const after = stopped();

    if (after) return after;

    // settlement is off outside a close only when the native session's shutdown is unconfirmed
    if (!settled) return 'a failure or error is unresolved';

    if (settled.failure) return 'memory publication failed';

    if (settled.recovery)
      return settled.recovery.kind === 'conflict'
        ? "memory notes conflict with another conversation's"
        : unsaved;
  }
}
