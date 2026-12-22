import type { PermissionMode, Query } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import { errorMessage, Refusal } from '../../errors.js';
import type {
  PermissionState,
  SendOptions,
  SessionInfo,
  SessionOptions,
} from '../types.js';

const modes = z.enum([
  'default',
  'acceptEdits',
  'auto',
  'plan',
  'dontAsk',
  'bypassPermissions',
]);

// the initialize response carries this field on the wire only
const initialMode = (response: unknown) =>
  z.object({ current_permission_mode: modes }).safeParse(response).data
    ?.current_permission_mode;

/** one mode change: the status messages that named a mode around its reply. */
interface Pending {
  /** the newest mode a status message named before the reply was read, and after it. */
  before?: PermissionMode;
  after?: PermissionMode;
  replied: boolean;
  /** the change stopped waiting for its reply. */
  settled: boolean;
  /** resolves at the first status message. */
  named: PromiseWithResolvers<void>;
}

class ModeChange {
  private pending?: Pending;
  /** the newest mode a status message or an init frame named. */
  private seen?: PermissionMode;

  /** `late` takes the mode a reply names after its change stopped waiting for it. */
  constructor(private readonly late: (mode: PermissionMode) => void) {}

  status(mode: PermissionMode) {
    this.seen = mode;
    const { pending } = this;

    if (!pending) return;

    if (pending.replied) pending.after = mode;
    else pending.before = mode;

    pending.named.resolve();
  }

  /**
   * asks Claude for `mode` and hands `settle` the newest mode Claude named for the change, in the order its messages
   * came: a status message behind the reply, else the reply's own, else a status message ahead of it, and none when
   * Claude named none. `settle` runs in the step that reads them, so no later message comes between. the wait is
   * bounded from the request, since a reply that never comes would keep the connect waiting on it.
   */
  async set(
    query: Query,
    mode: PermissionMode,
    settle: (named?: PermissionMode) => void,
  ) {
    const pending: Pending = {
      replied: false,
      settled: false,
      named: Promise.withResolvers<void>(),
    };

    this.pending = pending;
    const silent = Promise.withResolvers<undefined>();
    const deadline = setTimeout(() => silent.resolve(undefined), 10_000);

    try {
      const reply = query.setPermissionMode(mode).then((result) => {
        // marked as the reply is read, so a status message behind it counts as newer
        pending.replied = true;

        const late = pending.settled
          ? modes.safeParse(result?.mode).data
          : undefined;

        // Claude changed mode after the deadline; taken as the reply is read, so only a later message replaces it
        if (late) this.late(late);

        return { mode: result?.mode };
      });

      // a refusal that arrives after the deadline has no one left to report it to
      void reply.catch(() => {});
      const answer = await Promise.race([reply, silent.promise]);
      const own = answer?.mode ? modes.parse(answer.mode) : undefined;

      // a reply without a mode leaves a status message a moment to name it, and silence only one already received
      if (answer && !own && !pending.before && !pending.after) {
        const timer = setTimeout(() => pending.named.resolve(), 1500);

        try {
          // the request's own deadline still ends the wait
          await Promise.race([pending.named.promise, silent.promise]);
        } finally {
          clearTimeout(timer);
        }
      }

      const named = pending.after ?? own ?? pending.before;
      // a reply can name the mode with no status message beside it
      this.seen = named ?? this.seen;
      settle(named);
    } finally {
      clearTimeout(deadline);
      pending.settled = true;
      this.pending = undefined;
    }
  }

  /**
   * whether the newest mode Claude named leaves a peer answer's calls to the answer's own refusal. `initial` is the
   * mode the initialize response named. a status message that came since is newer, and a fork that named no mode may
   * be in `auto`.
   */
  answerSafe(initial?: PermissionMode) {
    const mode = this.seen ?? initial;

    return !!mode && mode !== 'auto';
  }

  /**
   * a peer answer forks the owner's session and can start in the owner's mode. under `auto` Claude's reviewer would
   * answer the calls an answer's own refusal is there to stop, so the fork returns to `default` before any input.
   */
  async restoreAnswer(query: Query, initial?: PermissionMode) {
    if (this.answerSafe(initial)) return;

    const confirmed: { mode?: PermissionMode } = {};

    await this.set(query, 'default', (named) => {
      confirmed.mode = named;
    }).catch(() => {});

    if (confirmed.mode !== 'default')
      throw new Error(
        'Claude did not confirm the default permission mode for this peer answer.',
      );
  }
}

const access: Record<PermissionMode, string[]> = {
  auto: [
    "Claude's reviewer decides which edits and commands run without asking.",
  ],
  acceptEdits: [
    'Edits in the working directories run without asking.',
    'Commands ask unless a rule allows them.',
  ],
  default: ['Edits and commands ask unless a rule allows them.'],
  plan: ['Claude plans without editing.'],
  dontAsk: ['Whatever no rule allows is denied without asking.'],
  bypassPermissions: ['Edits and commands run without asking.'],
};

/** the modes Witch moves to automatic review. the others are the user's own choice, stricter or looser, and stay. */
const replaced = (mode?: PermissionMode) =>
  mode === 'default' || mode === 'acceptEdits';

/**
 * asks Claude for `auto` once per connect and reports the mode Claude names from then on. nothing is restored: a
 * session that did not take it runs in the mode it has, with the reason.
 */
class AutoMode {
  private mode?: PermissionMode;
  private reason?: string;
  private opened = false;
  /** whether a mode Claude named has been considered, which happens once per connect. */
  private considered = false;

  constructor(
    private readonly set: (
      mode: PermissionMode,
      settle: (named?: PermissionMode) => void,
    ) => Promise<void>,
    private readonly publish: (
      mode: PermissionMode | undefined,
      state: PermissionState,
    ) => void,
  ) {}

  /** `mode` is the one the initialize response named; a status message that came since is newer. */
  async initialize(mode?: PermissionMode) {
    this.mode ??= mode;

    // with no mode to consider nothing is awaited, so the first one a status message names is not read unconsidered
    if (this.mode) await this.request();

    this.opened = true;
    this.report();
  }

  /** the mode from a status message or a turn's init frame. */
  status(mode: PermissionMode) {
    if (mode === this.mode) return;

    this.mode = mode;

    if (!this.opened) return;

    // a session that named no mode as it opened is considered when it first names one, which shows at once, ahead of
    // the request's outcome
    if (!this.considered) {
      this.report();
      void this.request().then(this.report);

      return;
    }

    // a reason describes the mode it was written for
    this.reason = undefined;
    this.report();
  }

  get state(): PermissionState {
    const { mode } = this;
    const inForce = mode === 'auto';

    return {
      inForce,
      access: mode ? access[mode] : ['Access is unknown.'],
      reviewer: inForce
        ? 'Claude reviews requests. Its rules and safety checks can still ask you.'
        : replaced(mode)
          ? 'You review requests.'
          : undefined,
      restrictions: inForce
        ? []
        : [
            this.reason ??
              (mode
                ? `Claude reported ${mode} mode.`
                : 'Claude did not report its permission mode.'),
          ],
    };
  }

  private readonly report = () => {
    if (this.mode === 'auto') this.reason = undefined;

    this.publish(this.mode, this.state);
  };

  private async request() {
    const { mode } = this;

    if (!mode) return;

    this.considered = true;

    if (!replaced(mode)) {
      if (mode !== 'auto')
        this.reason = `Witch leaves Claude's native ${mode} mode unchanged.`;

      return;
    }

    try {
      await this.set('auto', (confirmed) => {
        // silence leaves whatever a status message named in the meantime
        this.mode = confirmed ?? this.mode;

        if (!confirmed) this.reason = 'Claude did not confirm auto mode.';
        else if (confirmed !== 'auto')
          this.reason = `Claude answered the request for auto mode with ${confirmed}.`;
      });
    } catch (error) {
      this.reason = `Claude rejected auto mode (${errorMessage(error)}).`;
    }
  }
}

/** the session's permission mode: an owned session moves to automatic review, and a peer answer stays out of it. */
export class ClaudeModes {
  private readonly change = new ModeChange((mode) => this.status(mode));
  private readonly auto?: AutoMode;
  /** the mode the initialize response named. */
  private initial?: PermissionMode;

  /** `current` is the mode the session's info shows. */
  constructor(
    private readonly options: SessionOptions,
    private readonly query: () => Query,
    private readonly current: () => string,
    private readonly publish: (
      info: Partial<Pick<SessionInfo, 'permissionMode' | 'permissions'>>,
    ) => void,
  ) {
    if (options.autoReview && !options.answer)
      this.auto = new AutoMode(
        (mode, settle) => this.change.set(query(), mode, settle),
        (mode, permissions) =>
          publish({ ...(mode && { permissionMode: mode }), permissions }),
      );
  }

  /** `response` is the initialize response. */
  async initialize(response: unknown) {
    const mode = (this.initial = initialMode(response));
    await this.restoreAnswer();
    await this.auto?.initialize(mode);
  }

  /** returns a peer answer's fork to `default` when Claude last named `auto` or no mode, and throws when Claude does not confirm it. */
  async restoreAnswer() {
    if (this.options.answer)
      await this.change.restoreAnswer(this.query(), this.initial);
  }

  /**
   * `onWrite` for a send's input. a peer answer's is refused at the stdin write itself, since the SDK writes after
   * the input is queued and a status message can name `auto` in between.
   */
  guarded(onWrite: SendOptions['onWrite']): SendOptions['onWrite'] {
    if (!this.options.answer) return onWrite;

    return (written) => {
      if (this.refusal) throw new Refusal(this.refusal);

      onWrite?.(written);
    };
  }

  /** why a peer answer's input may not be written, if so: it goes only to a fork whose newest named mode is not `auto`. */
  get refusal() {
    return !this.options.answer || this.change.answerSafe(this.initial)
      ? undefined
      : 'Claude left the default permission mode before this peer answer was sent.';
  }

  /** the mode from a status message or a turn's init frame. */
  status(mode: PermissionMode) {
    this.change.status(mode);

    if (this.auto) this.auto.status(mode);
    else if (mode !== this.current()) this.publish({ permissionMode: mode });
  }
}
