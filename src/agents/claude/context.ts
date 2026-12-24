import type { Query, Options } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import { compactionThreshold } from '../../core/compaction-policy.js';
import type { Usage } from '../types.js';

export interface ClaudeCompactionControl extends Pick<
  Query,
  'getContextUsage' | 'applyFlagSettings'
> {
  getSettings(): Promise<unknown>;
}

const context = z.object({
  maxTokens: z.number().positive(),
  autoCompactThreshold: z.number().positive(),
  isAutoCompactEnabled: z.boolean(),
});

const settings = z.object({
  sources: z.array(
    z.object({
      source: z.string(),
      settings: z.object({ env: z.record(z.string(), z.string()).optional() }),
    }),
  ),
});

export class ClaudeContext {
  private context?: z.infer<typeof context>;
  private applied?: string;
  /** the newest binding answers the hook, so a turn's binding covers the idle one until its remover runs. */
  private readonly restores: { read: () => Promise<string | undefined> }[] = [];

  constructor(
    private readonly getQuery: () => Query | ClaudeCompactionControl,
  ) {}

  /** the SDK implements getSettings but omits it from Query. */
  private get query(): ClaudeCompactionControl {
    return this.getQuery() as ClaudeCompactionControl;
  }

  readonly bind = (read: () => Promise<string | undefined>): (() => void) => {
    // each registration is its own entry, so a callback bound twice is removed only where its remover's binding sits
    const entry = { read };
    this.restores.push(entry);

    return () => {
      const index = this.restores.indexOf(entry);

      if (index >= 0) this.restores.splice(index, 1);
    };
  };

  readonly hooks: Options['hooks'] = {
    SessionStart: [
      {
        matcher: 'compact',
        hooks: [
          async () => {
            const text = await this.restores.at(-1)?.read();

            return text
              ? {
                  hookSpecificOutput: {
                    hookEventName: 'SessionStart',
                    additionalContext: text,
                  },
                }
              : {};
          },
        ],
      },
    ],
  };

  async read(
    current: () => string | undefined,
    publish: (usage: Usage) => void,
  ): Promise<number | undefined> {
    const model = current();
    let usage: Usage;

    try {
      const value = await this.query.getContextUsage({ detail: 'summary' });

      if (model === undefined || current() !== model) return;

      this.observe(value);
      const percentage = z.number().safeParse(value.percentage);
      const capacity = z.number().safeParse(value.maxTokens);

      usage = {
        ...(percentage.success ? { context: percentage.data } : {}),
        ...(capacity.success
          ? {
              contextWindow: capacity.data,
              // Claude Code lists no `[1m]` ids, so the 1M form of a model that runs below 1M is spelled from its id
              longContext:
                model && capacity.data < 1_000_000 && !model.endsWith('[1m]')
                  ? `${model}[1m]`
                  : undefined,
            }
          : {}),
      };
    } catch {
      // a failed native read skips this turn's compaction check instead of failing the turn
      return undefined;
    }

    if (Object.keys(usage).length) publish(usage);

    return usage.context;
  }

  private observe(value: unknown): void {
    this.context = context.safeParse(value).data;
  }

  /** returns the usage the dropped sample vouched for, cleared. */
  invalidate(): Usage {
    this.context = undefined;

    return {
      context: undefined,
      contextWindow: undefined,
      longContext: undefined,
    };
  }

  async configure(): Promise<void> {
    if (!this.context) {
      try {
        this.observe(await this.query.getContextUsage({ detail: 'summary' }));
      } catch {
        // an unread window must not fail the model or effort write that cleared the sample
        return;
      }
    }

    const sample = this.context;

    if (!sample?.isAutoCompactEnabled) return;

    const { tokens } = compactionThreshold(sample.maxTokens);
    // the native percentage uses capacity before its 13k compaction buffer, not maxTokens.
    const capacity = sample.autoCompactThreshold + 13_000;
    // native rounding must keep the target token rather than lose one to floating point.
    const percentage = String(Math.min(100, ((tokens + 0.5) * 100) / capacity));

    if (percentage === this.applied) return;

    const flags = settings
      .parse(await this.query.getSettings())
      .sources.find((entry) => entry.source === 'flagSettings');

    await this.query.applyFlagSettings({
      env: {
        ...flags?.settings.env,
        CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: percentage,
      },
    });

    this.applied = percentage;
  }
}
