import { isDeepStrictEqual } from 'node:util';
import type { SDKRateLimitInfo } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import { findingsAcknowledgement } from '../../core/review/findings-tool.js';
import { mergeCasts } from '../familiar-report.js';
import type { FamiliarProgress } from '../familiar-report.js';
import { errorMessage } from '../../errors.js';
import { claudeTitle } from './tool-title.js';
import { skillCasts } from './spells.js';
import { fallbackModel, reportedModel } from './models.js';
import { RateLimit } from './limits.js';
import type { Cast, ExhaustedLimit } from '../types.js';

const frame = z.object({
  type: z.string(),
  subtype: z.string().optional(),
  session_id: z.string().optional(),
  parent_tool_use_id: z.string().nullable().optional(),
  agent_id: z.string().optional(),
});

const init = z.object({
  session_id: z.string().min(1),
  model: z.string().min(1),
});

const modelChange = z.object({
  direction: z.enum(['retry', 'revert', 'sticky']),
  scope: z.enum(['session', 'local']).optional(),
  original_model: z.string().min(1),
  fallback_model: z.string().min(1),
});

const sessionState = z.object({
  state: z.enum(['idle', 'running', 'requires_action']),
});

const assistant = z.object({
  session_id: z.string(),
  message: z.object({
    model: z.string().min(1),
    content: z.array(z.object({ type: z.string() }).passthrough()),
  }),
});

// RateLimit uses the native status to identify a rejection.
const rateLimitEvent = z.object({
  rate_limit_info: z.object({ status: z.string() }).passthrough(),
});

const tool = z.object({ id: z.string(), name: z.string(), input: z.unknown() });

/** a user frame's content, whose tool results name the tool call they answer. */
const userFrame = z.object({
  message: z.object({ content: z.array(z.unknown()) }),
});

const toolResult = z.object({
  type: z.literal('tool_result'),
  tool_use_id: z.string(),
  is_error: z.boolean().optional(),
  content: z.unknown(),
});

/** whether a tool result's content, a string or text blocks, holds Witch's acknowledgement. */
function acknowledgement(content: unknown): boolean {
  return Array.isArray(content)
    ? content.some(
        (block) =>
          typeof block === 'object' &&
          block !== null &&
          'text' in block &&
          block.text === findingsAcknowledgement,
      )
    : content === findingsAcknowledgement;
}

const castContent = z.object({
  message: z.object({ content: z.array(z.unknown()) }),
});

const result = z.object({
  session_id: z.string(),
  subtype: z.string(),
  is_error: z.boolean(),
  result: z.string().optional(),
  errors: z.array(z.string()).optional(),
  permission_denials: z.array(
    z.object({
      tool_name: z.string(),
      tool_use_id: z.string(),
      tool_input: z.record(z.string(), z.unknown()),
    }),
  ),
});

/** Claude names an MCP tool `mcp__<server>__<tool>`; Witch's findings tool is the `witch` server's. */
export const findingsToolClaudeName = 'mcp__witch__report_findings';
const settingsRequest = 'witch-settings';
/** settings name a 1M-context model with its `[1m]` suffix, while the API names the model it ran without one. */
const contextless = (model: string) => model.replace(/\[1m\]$/, '');

/** get_settings reports the effort Claude resolves for that model, after env overrides, caps and model-support downgrades. */
const appliedSettings = z.object({
  response: z.object({
    subtype: z.literal('success'),
    request_id: z.literal(settingsRequest),
    response: z.object({
      applied: z.object({
        model: z.string().min(1),
        effort: z.string().min(1).nullable(),
      }),
    }),
  }),
});

/** the wrapper's effort hook writes its marker and the current turn's effort to stdout. */
const hookResponse = z.object({ outcome: z.string(), stdout: z.string() });

const settingsReply = z.object({
  response: z.object({
    request_id: z.literal(settingsRequest),
    error: z.unknown().optional(),
  }),
});

/** the stream-json input for a task: its prompt, then for a lean task, which has no effort hook, a request for the settings Claude resolves at launch. */
export function taskInput(prompt: string, lean: boolean): string {
  return [
    {
      type: 'user',
      message: { role: 'user', content: prompt },
      parent_tool_use_id: null,
      session_id: '',
    },
    ...(lean
      ? [
          {
            type: 'control_request',
            request_id: settingsRequest,
            request: { subtype: 'get_settings' },
          },
        ]
      : []),
  ]
    .map((frame) => `${JSON.stringify(frame)}\n`)
    .join('');
}

interface Effort {
  readonly model: string;
  readonly effort: string | null;
}

interface Answer {
  readonly text: string;
  readonly model?: string;
}

/**
 * every native result adds to the report. ordinary familiars save the latest successful nonempty answer because
 * a background task can start a turn after it. only the child's exit can finish the task.
 */
export class ClaudeTask {
  private identity?: z.infer<typeof init>;
  private readonly tools = new Set<string>();
  private spells?: Cast[];
  private activity?: string;
  private readonly reports: string[] = [];
  private final?: Answer;
  private latest?: Answer;
  private readonly denials: string[] = [];
  private draftModel?: string;
  /** each findings tool call of the latest turn, with the model of the message that made it and whether Witch's tool acknowledged it. */
  private reportCalls: {
    id: string;
    input: unknown;
    model?: string;
    acknowledged: boolean;
  }[] = [];
  /** the latest turn has ended, so its calls stay for the wrapper's lookup until the next turn opens. */
  private reportsClosed = false;
  private resultCount = 0;
  /** the current turn's latest text, its report if the turn ends without a result. */
  private draft = '';
  private success = false;
  private receivedResult = false;
  private failure?: string;
  private readonly rateLimit = new RateLimit<object>();
  /** stands for the current native turn, so a rejection without a reset time or window speaks only for the turn it arrived in. */
  private turn: object = {};
  /** the current turn has activity and no result yet. */
  private open = false;
  private rejected?: ExhaustedLimit;
  /** the effort Claude resolved at launch, which describes a lean task's turns. */
  private applied?: Effort;
  /** the open turn's latest hook report, which alone describes a hooked task's turn. */
  private report?: Effort;
  private unreportedEffort?: string;

  /** `marker` prefixes the effort hook's output; a task without one is lean and has no hook. */
  constructor(
    private readonly cwd: string,
    private readonly emit: (progress: FamiliarProgress) => void,
    private readonly strictReview = false,
    private readonly marker?: string,
  ) {}

  /** returns true when the task accepts its own initialization frame. */
  message(value: unknown): true | undefined {
    try {
      const message = frame.parse(value);

      // a control reply carries no session, so it is read before the session filter
      if (message.type === 'control_response') {
        const settings = appliedSettings.safeParse(value);

        if (settings.success) {
          const shown = this.effortFor(this.identity?.model);
          this.applied = settings.data.response.response.applied;

          if (this.effortFor(this.identity?.model) !== shown)
            this.emit(this.progress());
        } else {
          const reply = settingsReply.safeParse(value).data;

          if (reply) {
            const { error } = reply.response;
            this.unreportedEffort = `Claude did not report its effort: ${typeof error === 'string' ? error : 'its settings reply had no applied settings'}`;
            this.reports.push(this.unreportedEffort);
          }
        }

        return;
      }

      const nested =
        message.parent_tool_use_id != null || message.agent_id !== undefined;

      // a nested frame's tool calls aren't this task's, but the spells its own familiars cast are
      if (message.type === 'assistant' && this.addCasts(value) && nested)
        this.emit(this.progress());

      if (nested) return;

      if (
        this.strictReview &&
        (message.type === 'assistant' ||
          message.type === 'result' ||
          (message.type === 'system' &&
            message.subtype === 'session_state_changed')) &&
        !message.session_id
      )
        throw new Error(
          `Claude did not identify the session for ${message.subtype === 'session_state_changed' ? 'a state event' : `its ${message.type} event`}.`,
        );

      if (this.identity && message.session_id !== this.identity.session_id)
        return;

      if (message.type === 'system' && message.subtype === 'init') {
        const identity = init.parse(value);
        const changed = identity.model !== this.identity?.model;
        this.identity = identity;

        if (changed) this.emit(this.progress());

        return true;
      } else if (
        message.type === 'system' &&
        message.subtype === 'model_refusal_fallback'
      ) {
        const change = modelChange.parse(value);
        const model = fallbackModel(change);

        if (!this.identity || model === undefined) return;

        if (model !== this.identity.model) {
          this.identity = { ...this.identity, model };
          this.emit(this.progress());
        }
      } else if (
        message.type === 'system' &&
        message.subtype === 'session_state_changed'
      ) {
        const state = sessionState.safeParse(value);

        if (!state.success && this.strictReview) throw state.error;

        if (this.strictReview && state.data?.state === 'requires_action')
          this.failed('Claude requested input during a read-only review.');

        if (state.data && state.data.state !== 'idle') this.open = true;
      } else if (
        message.type === 'system' &&
        message.subtype === 'hook_response'
      ) {
        const hook = hookResponse.safeParse(value).data;

        if (
          !this.marker ||
          !this.identity ||
          !this.open ||
          hook?.outcome !== 'success' ||
          !hook.stdout.startsWith(this.marker)
        )
          return;

        const shown = this.effortFor(this.identity.model);

        this.report = {
          model: this.identity.model,
          effort: hook.stdout.slice(this.marker.length).trim() || null,
        };

        if (this.effortFor(this.identity.model) !== shown)
          this.emit(this.progress());
      } else if (message.type === 'rate_limit_event') {
        // only advisory: a frame of another shape is skipped rather than failing the task
        const event = rateLimitEvent.safeParse(value).data;

        if (event)
          this.rateLimit.report(
            event.rate_limit_info as SDKRateLimitInfo,
            this.turn,
          );

        if (event?.rate_limit_info.status === 'rejected') this.open = true;
      } else if (message.type === 'assistant') {
        this.open = true;

        if (!this.identity)
          throw new Error('Claude activity arrived before initialization.');

        const {
          message: { model, content },
        } = assistant.parse(value);

        if (this.reportsClosed) {
          this.reportCalls = [];
          this.reportsClosed = false;
        }

        const observed = reportedModel(model);

        const changed =
          observed !== undefined && observed !== this.identity.model;

        if (changed) this.identity = { ...this.identity, model: observed };

        const previousTools = this.tools.size;

        for (const block of content) {
          if (block.type === 'tool_use') {
            const use = tool.parse(block);

            if (this.tools.has(use.id)) continue;

            this.tools.add(use.id);

            if (use.name === findingsToolClaudeName)
              this.reportCalls.push({
                id: use.id,
                input: use.input,
                model: reportedModel(model),
                acknowledged: false,
              });

            this.activity = claudeTitle(use.name, use.input, this.cwd).title;
            this.emit(this.progress());
          }
        }

        if (changed && this.tools.size === previousTools)
          this.emit(this.progress());

        const text = content
          .filter((block) => block.type === 'text')
          .map((block) => z.string().parse(block.text))
          .join('\n');

        if (text) {
          this.draft = text;
          this.draftModel = observed;
        }
      } else if (message.type === 'user') {
        for (const block of userFrame.safeParse(value).data?.message.content ??
          []) {
          const found = toolResult.safeParse(block).data;

          const call = this.reportCalls.find(
            ({ id }) => id === found?.tool_use_id,
          );

          if (call && !found?.is_error && acknowledgement(found?.content))
            call.acknowledged = true;
        }
      } else if (message.type === 'result') {
        const finished = result.parse(value);

        if (finished.subtype === 'success' && finished.result === undefined)
          throw new Error('Claude returned a success result without a report.');

        this.receivedResult = true;
        this.resultCount++;
        this.reportsClosed = true;
        this.success = finished.subtype === 'success' && !finished.is_error;

        const denials = finished.permission_denials.map(
          (denial) =>
            `Permission denied: ${claudeTitle(denial.tool_name, denial.tool_input, this.cwd).title}`,
        );

        this.denials.push(...denials);

        this.reports.push(
          finished.result ?? finished.errors?.join('\n') ?? this.draft,
          ...denials,
        );

        if (this.success) {
          const text = finished.result!;

          this.latest = {
            text,
            model: this.strictReview
              ? text === this.draft
                ? this.draftModel
                : undefined
              : (this.draftModel ?? this.identity?.model),
          };

          if (text) this.final = this.latest;

          this.rateLimit.clear();
          this.rejected = undefined;
        } else {
          this.rejected = this.rejection();

          // a later successful result cannot replace a failed review result
          if (this.strictReview)
            this.failed('Claude returned a failed result during the review.');
        }

        this.turn = {};
        this.open = false;
        this.draft = '';
        this.draftModel = undefined;

        // the next turn's effort is unknown until its hook reports
        if (this.report) {
          const shown = this.effortFor(this.identity?.model);
          this.report = undefined;

          if (shown) this.emit(this.progress());
        }
      }
    } catch (error) {
      this.failed(`Invalid Claude task stream: ${errorMessage(error)}`);
    }
  }

  get answer(): string {
    return this.final?.text ?? '';
  }

  /** review uses the latest successful result once its turn closes, even if it is empty. */
  get latestAnswer() {
    return this.open ? undefined : this.latest;
  }

  /** how many results this task's session has returned. */
  get results(): number {
    return this.resultCount;
  }

  /** the model of the message whose findings tool call Witch's tool acknowledged with these arguments, from the latest turn. */
  reportModel(input: unknown): string | undefined {
    return this.reportCalls.findLast(
      (call) => call.acknowledged && isDeepStrictEqual(call.input, input),
    )?.model;
  }

  /** whether this task's session has returned a result. */
  get hasResult(): boolean {
    return this.receivedResult;
  }

  get pendingExhaustion() {
    return this.open ? this.rejection() : undefined;
  }

  get permissionDenials(): readonly string[] {
    return this.denials;
  }

  /** why a failed settings reply left the effort unreported. */
  get effortFailure(): string | undefined {
    return this.unreportedEffort;
  }

  get hasFailure(): boolean {
    return this.failure !== undefined;
  }

  get failureReason(): string | undefined {
    return this.failure;
  }

  failed(message: string): void {
    this.failure ??= message;
  }

  /** a stop or exit code after a failure reports both, since the failure alone would hide what ended the child. */
  closed(code: number | null, signal: NodeJS.Signals | null): FamiliarProgress {
    const stop = signal ? `Claude task stopped (${signal}).` : undefined;
    const exited = `Claude exited with code ${code}.`;

    const reason =
      this.failure ??
      stop ??
      (code !== 0
        ? exited
        : !this.identity
          ? 'Claude did not report its native model.'
          : !this.receivedResult
            ? 'Claude exited without a final result.'
            : !this.success
              ? 'Claude task failed.'
              : undefined);

    // a CLI that dies after a rejection confirms it as a failed result would
    const exhausted =
      !signal && reason
        ? this.open
          ? this.rejection()
          : this.rejected
        : undefined;

    const model =
      !signal && !reason && this.final
        ? this.final.model
        : this.identity?.model;

    return {
      // a hook report describes only a running turn
      ...this.snapshot(model, this.marker ? undefined : this.effortFor(model)),
      status: signal ? 'stopped' : reason ? 'failed' : 'completed',
      report: [
        ...this.reports,
        this.draft,
        reason,
        this.failure && (stop ?? (code ? exited : undefined)),
      ]
        .filter(Boolean)
        .join('\n\n'),
      ...(exhausted && { exhausted }),
    };
  }

  private rejection(): ExhaustedLimit | undefined {
    return (
      this.identity && this.rateLimit.rejection(this.turn, this.identity.model)
    );
  }

  /** the hook's report for a hooked task, or the launch effort for a lean one, while `model` is the one it was reported for. */
  effortFor(model: string | undefined): string | undefined {
    const source = this.marker ? this.report : this.applied;

    return model !== undefined &&
      source &&
      contextless(model) === contextless(source.model)
      ? (source.effort ?? undefined)
      : undefined;
  }

  private progress(): FamiliarProgress {
    const model = this.identity?.model;

    return this.snapshot(model, this.effortFor(model));
  }

  /** the answer's model can differ from the one Claude reported its effort for, or be unreported. */
  private snapshot(
    model: string | undefined,
    effort: string | undefined,
  ): FamiliarProgress {
    return {
      status: 'running',
      model,
      ...(effort && { effort }),
      tools: this.tools.size,
      activity: this.activity,
      ...(this.spells ? { spells: this.spells } : {}),
    };
  }

  /** returns whether the frame cast a spell not seen before. */
  private addCasts(value: unknown): boolean {
    const content = castContent.safeParse(value).data?.message.content ?? [];
    const spells = mergeCasts(this.spells, skillCasts(content));

    if (spells) this.spells = spells;

    return !!spells;
  }
}
