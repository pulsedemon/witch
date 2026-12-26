import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { z } from 'zod';
import type { Query, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { errorMessage } from '../../errors.js';
import { promptlessQuery } from './side.js';
import type { ClaudeLaunch } from './side.js';
import { InputQueue } from '../input-queue.js';
import { watchChild } from '../stderr.js';
import type { ChildExit } from '../stderr.js';
import {
  beforeDeadline,
  NativeStopTimeout,
  stopDeadline,
  terminateChild,
  terminationReserveMs,
} from '../shutdown.js';
import type {
  AccountReading,
  ModelLimit,
  AgentStopOptions,
  SessionOptions,
  Usage,
} from '../types.js';

type UsageSource = 'main' | 'usage';

const sessionUsage = z.object({
  session: z.object({
    total_lines_added: z.number(),
    total_lines_removed: z.number(),
  }),
});

const limitWindow = z
  .object({
    utilization: z.number().nullable(),
    resets_at: z.string().nullable(),
  })
  .nullish();

const accountUsage = z.object({
  rate_limits_available: z.boolean(),
  rate_limits: z
    .object({
      five_hour: limitWindow,
      seven_day: limitWindow,
      seven_day_sonnet: limitWindow,
      seven_day_opus: limitWindow,
      limits: z.array(z.unknown()).nullish(),
      model_scoped: z
        .array(
          z.object({
            display_name: z.string(),
            utilization: z.number().nullable(),
            resets_at: z.string().nullable(),
          }),
        )
        .nullish()
        .catch(undefined),
      extra_usage: z
        .object({
          is_enabled: z.boolean(),
          monthly_limit: z.number().nullable(),
          used_credits: z.number().nullable(),
          decimal_places: z.number().int().min(0).nullish(),
          currency: z
            .string()
            .regex(/^[A-Za-z]{3}$/)
            .nullish(),
        })
        .nullish()
        .catch(undefined),
    })
    .nullable(),
});

function resetTime(value: string | null): { resetsAt?: number } {
  const timestamp = Date.parse(value ?? '');

  return Number.isFinite(timestamp) ? { resetsAt: timestamp / 1000 } : {};
}

/** undefined for a report that doesn't parse; a window the report leaves null keeps its previous entry, time included. */
export function accountReading(
  report: unknown,
  previous: AccountReading,
): AccountReading | undefined {
  const account = accountUsage.safeParse(report);

  if (!account.success) return;

  const { rate_limits: limits, rate_limits_available: available } =
    account.data;

  const receivedAt = Date.now();
  const observedAt = receivedAt - 60_000;

  if (!available) {
    return {
      limits: [],
      limitsClearedAt: receivedAt,
      modelLimits: [],
      modelLimitsObservedAt: receivedAt,
      funding: { kind: 'unavailable', observedAt: receivedAt },
      creditAccess: { state: 'unknown', observedAt: receivedAt },
    };
  }

  // seeded failures omit native rows, so neither windows nor funding can acquire a new observation.
  if (!Array.isArray(limits?.limits)) return previous;

  const windows = (
    [
      ['5H', limits?.five_hour],
      ['7D', limits?.seven_day],
    ] as const
  ).flatMap(([name, limit]) =>
    limit?.utilization == null
      ? previous.limits.filter((entry) => entry.window === name)
      : [
          {
            window: name,
            percent: limit.utilization,
            ...resetTime(limit.resets_at),
            observedAt,
          },
        ],
  );

  const families = [
    ['Sonnet', limits.seven_day_sonnet],
    ['Opus', limits.seven_day_opus],
  ] as const;

  const scoped = limits.model_scoped;
  let modelLimits = previous.modelLimits;

  if (scoped || families.some(([, row]) => row)) {
    const rows = new Map<string, ModelLimit>();

    for (const entry of previous.modelLimits ?? []) {
      const key = entry.model.toLowerCase();

      if (!scoped || families.some(([name]) => name.toLowerCase() === key))
        rows.set(key, entry);
    }

    const samples = [
      ...(scoped ?? []),
      ...families.flatMap(([name, row]) =>
        row ? [{ ...row, display_name: name }] : [],
      ),
    ];

    for (const sample of samples) {
      const key = sample.display_name.toLowerCase();

      const prior =
        rows.get(key) ??
        previous.modelLimits?.find(
          (entry) => entry.model.toLowerCase() === key,
        );

      rows.set(
        key,
        sample.utilization === null && prior
          ? prior
          : {
              window: '7D',
              model: sample.display_name,
              percent: sample.utilization,
              ...resetTime(sample.resets_at),
              observedAt,
            },
      );
    }

    modelLimits = [...rows.values()];
  }

  const reading = {
    ...previous,
    limits: windows,
    ...(modelLimits !== previous.modelLimits && {
      modelLimits,
      modelLimitsObservedAt: receivedAt,
    }),
  };

  const extra = limits?.extra_usage;

  if (extra === undefined) return reading;

  return {
    ...reading,
    funding: extra
      ? {
          kind: 'extra-usage',
          enabled: extra.is_enabled,
          used: extra.used_credits,
          limit: extra.monthly_limit,
          currency: extra.currency ?? null,
          decimalPlaces: extra.decimal_places ?? null,
          observedAt,
        }
      : { kind: 'unavailable', observedAt },
    // enabled spending does not establish funding or selected-model permission.
    creditAccess: {
      state: extra?.is_enabled === false ? 'unavailable' : 'unknown',
      observedAt,
    },
  };
}

export function usageUpdate(
  report: unknown,
  source: UsageSource,
  previous?: AccountReading,
): Usage | undefined {
  const update: Usage = {};

  const session =
    source === 'main' ? sessionUsage.safeParse(report) : undefined;

  if (session?.success) {
    update.lines = {
      added: session.data.session.total_lines_added,
      removed: session.data.session.total_lines_removed,
    };
  }

  const unread: AccountReading = { limits: [] };
  const account = accountReading(report, previous ?? unread);

  // publishing the placeholder for a reply without native rows would clear the account's windows.
  if (account && account !== unread) update.account = account;

  return Object.keys(update).length ? update : undefined;
}

function usageReport(query: Query) {
  return query.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({
    skipBehaviors: true,
  });
}

export async function readAccount(
  query: Query,
  previous: AccountReading,
): Promise<AccountReading> {
  const account = accountReading(await usageReport(query), previous);

  if (!account) throw new Error('Claude Code sent an unreadable usage report.');

  return account;
}

interface Helper {
  input: InputQueue<SDKUserMessage>;
  abort: AbortController;
  query?: Query;
  child?: ChildExit;
  process?: ChildProcessWithoutNullStreams;
  reading?: Promise<void>;
  registered?: Promise<void>;
  ended: boolean;
  closing?: Promise<void>;
}

/** periodic account reads use a separate stdin queue so they cannot hold up conversation controls. */
export class ClaudeUsage {
  private timer?: ReturnType<typeof setTimeout>;
  /** settles when the read in flight ends. */
  private reading?: PromiseWithResolvers<void>;
  /** the read the last `poll()` stopped waiting for. */
  private expired?: PromiseWithResolvers<void>;
  private requested = false;
  private closed = false;
  private helper?: Helper;
  private closing?: Promise<void>;

  constructor(
    private readonly options: Pick<
      SessionOptions,
      'cwd' | 'executable' | 'onEvent' | 'onUsageProcess'
    >,
    private readonly start: ClaudeLaunch,
    private readonly main: Query,
    private readonly onReport: (report: unknown, source: UsageSource) => void,
  ) {}

  refresh(): Promise<void> | undefined {
    if (this.closed) return;

    clearTimeout(this.timer);
    this.timer = undefined;

    if (this.reading) this.requested = true;
    else return this.read('main');
  }

  /** joins the read in flight or brings the next poll forward. a read still unanswered after 30 s is left to finish on its own. */
  poll(): Promise<void> {
    if (!this.reading) {
      clearTimeout(this.timer);
      this.timer = undefined;
      void this.read('usage');
    }

    const { reading } = this;

    return reading
      ? beforeDeadline(reading.promise, performance.now() + 30_000).catch(
          () => {
            this.expired = reading;
          },
        )
      : Promise.resolve();
  }

  /** waits up to `wait` ms for the read `poll()` gave up on, if it is still the one in flight. it starts no read, and a later one isn't joined. */
  join(wait: number): Promise<void> | undefined {
    const { reading } = this;

    return reading && reading === this.expired
      ? beforeDeadline(reading.promise, performance.now() + wait).catch(
          () => {},
        )
      : undefined;
  }

  close(options: AgentStopOptions = {}): Promise<void> {
    this.closed = true;
    clearTimeout(this.timer);
    this.timer = undefined;
    this.requested = false;

    return (this.closing ??= this.helper
      ? this.stop(this.helper, stopDeadline(options.deadline))
      : Promise.resolve());
  }

  private async read(source: UsageSource): Promise<void> {
    if (this.closed || this.reading) return;

    const reading = (this.reading = Promise.withResolvers<void>());

    try {
      const stream = source === 'main' ? this.main : await this.connect();

      if (!stream || this.closed) return;

      const report = await usageReport(stream);

      if (!this.closed) this.onReport(report, source);
    } catch {
      // a failed optional read leaves the last valid snapshot visible until another refresh
    } finally {
      this.reading = undefined;
      reading.resolve();

      if (this.requested) {
        this.requested = false;
        // the connection only waits for its own read, even if a turn queued another.
        void this.read('main');
      } else if (!this.closed) {
        this.timer = setTimeout(() => {
          this.timer = undefined;
          void this.read('usage');
        }, 60_000);

        this.timer.unref();
      }
    }
  }

  private async connect(): Promise<Query | undefined> {
    if (this.helper?.ended) await this.stop(this.helper);

    if (this.closed) return;

    if (!this.helper) {
      const helper: Helper = {
        input: new InputQueue<SDKUserMessage>(),
        abort: new AbortController(),
        ended: false,
      };

      this.helper = helper;

      try {
        helper.query = promptlessQuery(
          this.start,
          this.options,
          helper.input,
          helper.abort,
          (child) => {
            helper.process = child;
            helper.child = watchChild(child);

            if (child.pid !== undefined) {
              helper.registered = (async () =>
                this.options.onUsageProcess?.(child.pid))();

              void helper.registered.catch(() => {});
            }
          },
        );

        const stream = helper.query;

        helper.reading = (async () => {
          try {
            for await (const message of stream) void message;
          } catch {
            // helper failure leaves the conversation and its last usage snapshot intact.
          } finally {
            helper.ended = true;
            void this.stop(helper).catch(() => {});
          }
        })();

        await Promise.all([stream.initializationResult(), helper.registered]);
      } catch (error) {
        await this.stop(helper);

        throw error;
      }
    }

    return !this.closed && !this.helper?.ended ? this.helper?.query : undefined;
  }

  private stop(helper: Helper, deadline = stopDeadline()): Promise<void> {
    return (helper.closing ??= (async () => {
      helper.ended = true;
      helper.input.close();
      helper.query?.close();
      helper.abort.abort();
      const stopped = Promise.all([helper.reading, helper.child?.closed]);
      const pid = helper.process?.pid;
      const label = `Claude usage helper${pid === undefined ? '' : ` (PID ${pid})`}`;

      // keep the saved process identity until close, even after the stop deadline expires.
      const released = stopped.then(async () => {
        try {
          if (!helper.registered) return;

          try {
            await helper.registered;
          } catch {
            return;
          }

          try {
            await this.options.onUsageProcess?.(undefined);
          } catch (error) {
            this.options.onEvent({
              type: 'notice',
              text: `Could not clear the saved identity for ${label}. ${errorMessage(error)}`,
              transient: true,
            });

            throw error;
          }
        } finally {
          if (this.helper === helper) this.helper = undefined;
        }
      });

      void released.catch(() => {});

      try {
        try {
          await beforeDeadline(stopped, deadline - terminationReserveMs);
        } catch (error) {
          if (!(error instanceof NativeStopTimeout)) throw error;

          if (helper.process && helper.child)
            await terminateChild(helper.process, helper.child.closed, deadline);

          await beforeDeadline(stopped, deadline);
        }
      } catch (error) {
        this.options.onEvent({
          type: 'notice',
          text: `Could not stop ${label}. ${errorMessage(error)}`,
          transient: true,
        });

        throw error;
      }

      await released;
    })());
  }
}
