import type { TurnResult } from '../../agents/types.js';
import type { Workspace } from '../../memory/workspace.js';
import { settleMemory } from '../memory-settlement.js';
import type { SessionLink } from '../session-link.js';
import type { ConversationRecord } from '../state.js';
import type { TurnRunner } from '../turn-runner.js';
import type { Correction } from './review.js';

export interface ReviewTurnsHost {
  conversation(): ConversationRecord;

  workspace(): Workspace;

  cancelled(): boolean;

  halted(): boolean;

  notice(text: string): void;
}

/** the turns that run inside a /review's operation. */
export class ReviewTurns {
  constructor(
    private readonly host: ReviewTurnsHost,
    private readonly turns: Pick<TurnRunner, 'run'>,
    private readonly link: Pick<SessionLink, 'settlement'>,
  ) {}

  /** the review's correction turn: its final answer once it and its memory publication settle. */
  async correction(
    { instruction, report, check }: Correction,
    delivered?: () => void,
  ): Promise<string | undefined> {
    const done = await this.settled(
      await this.turns.run(instruction, 'correction', {
        silent: 'correction',
        delivered,
        report: { text: report, check },
      }),
    );

    return done && (done.final ?? done.text);
  }

  /** the turn's result once it completed and its memory publication settled. */
  private async settled(
    done: TurnResult | undefined,
  ): Promise<TurnResult | undefined> {
    if (
      done?.status !== 'completed' ||
      this.host.cancelled() ||
      this.host.halted() ||
      this.host.conversation().activity
    )
      return;

    const settled = await this.link.settlement.run((beside) =>
      settleMemory(this.host.workspace(), beside),
    );

    if (!settled) return;

    const { recovery, failure } = settled;

    if (failure) this.host.notice(`Memory publication failed: ${failure}`);

    // a stop or error during memory settlement also ends the review.
    if (!recovery && !failure && !this.host.cancelled() && !this.host.halted())
      return done;
  }
}
