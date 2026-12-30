import { lstat, realpath } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';
import type {
  HookCallback,
  HookCallbackMatcher,
  HookJSONOutput,
  Options,
} from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import { unlessGone } from '../../persistence/json.js';
import { launchesPlanReview, planReviewPrefix } from '../familiar-report.js';
import type { ReviewHold, SessionOptions } from '../types.js';
import { memoryWarnings, toolTarget } from './memory-warnings.js';
import { reviewIssues } from './review-issues.js';
import { pendingInput } from './turn.js';
import type { Turn } from './turn.js';

const background = z.object({ run_in_background: z.literal(true) });
const shell = z.object({ command: z.string() });

/** the one launch a review hold admits, named so a correction can retry a refused one in that form. */
export const planReviewForm = ({ names }: ReviewHold) =>
  `A /review is reading ${names.join(', ')}. A plan reviewer launches now only as the familiar prefix exactly as given followed only by plan-review options, from the current directory, with no cd, assignment, redirect, stdin or chaining.`;

/** stop at a dangling link so a new note can't inherit permission from the link's parent. */
async function destination(path: string): Promise<string | undefined> {
  try {
    let existing = path;

    while (existing !== sep && !(await unlessGone(lstat(existing))))
      existing = dirname(existing);

    return join(await realpath(existing), relative(existing, path));
  } catch {
    return undefined;
  }
}

/**
 * whether a turn makes the calls: from sending its input until its result, an interrupt, or Claude Code refusing,
 * discarding or cancelling that input. where Claude Code acknowledges input the span starts later, at the
 * acknowledgement, since a run it started on its own keeps making the calls until then. a context-only update taken
 * after the result reopens the turn without giving it the calls back.
 */
export const ownsCalls = (turn: Turn | undefined, acknowledges: boolean) =>
  !!turn?.initialInput &&
  !turn.result &&
  !turn.spent &&
  !turn.interrupted &&
  turn.inputError === undefined &&
  !(acknowledges && pendingInput(turn));

/** the lookups' results, or undefined once the hold is released or the call is cancelled: a lookup on a stalled filesystem can outlast both. */
const whileWanted = <T>(
  lookups: Promise<T>,
  released: () => boolean,
  signal: AbortSignal,
) =>
  new Promise<T | undefined>((resolve) => {
    const settle = (value?: T) => {
      clearInterval(poll);
      signal.removeEventListener('abort', cancel);
      resolve(value);
    };

    const cancel = () => settle();

    const poll = setInterval(() => {
      if (released()) settle();
    }, 50);

    signal.addEventListener('abort', cancel);
    void lookups.then(settle);

    if (signal.aborted) settle();
  });

/**
 * guard review targets even outside a turn because Claude Code can start a run on its own.
 * the hook can't catch a foreground command Claude Code moves to the background later.
 */
export function reviewHold(
  held: () => ReviewHold | undefined,
  turnOpen: () => boolean,
  /** runs only for a call the hold lets through, so a refusal here spends no memory warning. */
  otherwise: HookCallback | undefined,
  lookup = destination,
  checkoutReady?: SessionOptions['checkoutReady'],
  memorySettling?: SessionOptions['memorySettling'],
  memoryDirectories: readonly string[] = [],
  familiarPrefix?: string,
): { tool: HookCallback; skillShell: HookCallback } {
  const busy =
    'Witch is updating this checkout. Wait for it to finish before using tools.';

  const saving =
    'Witch is saving memory, which takes a moment. Retry this call.';

  const waiting = ({ names }: ReviewHold) =>
    `A /review is reading ${names.join(', ')}. Edits to those files and every shell command are refused until it ends. Leave the files and the checked-out commit as they are, and take this work up again on a later prompt.`;

  const reading =
    'While /review runs, this turn can read, answer, and edit memory. Edits outside memory and every shell command are refused until it ends. Use mcp__witch_review_issues__issue for its supported actions. Defer other commands and edits until the review ends.';

  const backgroundRefusal = (hold: ReviewHold) => {
    const launches = familiarPrefix
      ? `${planReviewForm(hold)} Defer other familiars until /review ends.`
      : 'Defer all familiars until /review ends.';

    return `${launches} Run ordinary commands in the foreground. The review reads ${hold.names.join(', ')} again when this turn ends, and a command still running then could change them.`;
  };

  const refusal = async (
    name: string,
    input: unknown,
    cwd: string,
    signal: AbortSignal,
  ): Promise<string | undefined> => {
    const target = held() && toolTarget(name, input);

    if (!target) return undefined;

    if ('paths' in target) {
      const requested = target.paths.map((path) => resolve(cwd, path));

      const paths = await whileWanted(
        Promise.all(requested.map(lookup)),
        () => !held(),
        signal,
      );

      // read after the lookups, so the call answers to the hold in force by then, and to none once it was released
      const hold = held();

      if (!hold) return undefined;

      if (turnOpen()) {
        if (!hold.prompt) return undefined;

        const memory = await whileWanted(
          Promise.all(memoryDirectories.map(lookup)),
          () => !held()?.prompt,
          signal,
        );

        if (!held()?.prompt) return undefined;

        return paths?.every((path) =>
          memory?.some(
            (directory) => directory && path?.startsWith(directory + sep),
          ),
        )
          ? undefined
          : reading;
      }

      // a cancelled call never ran its lookups to the end, so it stays refused
      return !paths ||
        paths.some((path, i) => hold.paths.includes(path ?? requested[i]!))
        ? waiting(hold)
        : undefined;
    }

    const hold = held()!;

    // a prompt turn's hold on a review with no live target holds nothing from a run of Claude Code's own
    if (!turnOpen()) return hold.names.length ? waiting(hold) : undefined;

    if (hold.prompt) return reading;

    if (name === 'Monitor') return backgroundRefusal(hold);

    if (!background.safeParse(input).success) return undefined;

    const command =
      (name === 'Bash' && shell.safeParse(input).data?.command) || '';

    if (launchesPlanReview(command, familiarPrefix)) return undefined;

    return backgroundRefusal(hold);
  };

  const deny = (
    hookEventName: 'PreToolUse' | 'PreSkillShellCommand',
    permissionDecisionReason: string,
  ): HookJSONOutput => ({
    hookSpecificOutput: {
      hookEventName,
      permissionDecision: 'deny',
      permissionDecisionReason,
    },
  });

  /** read after every wait a hook makes, since settlement can begin during one. */
  const settling = () => !turnOpen() && !!memorySettling?.();

  const refuses = (answer: HookJSONOutput) =>
    'hookSpecificOutput' in answer &&
    answer.hookSpecificOutput?.hookEventName === 'PreToolUse' &&
    answer.hookSpecificOutput.permissionDecision === 'deny';

  return {
    tool: async (input, id, options) => {
      if (input.hook_event_name !== 'PreToolUse') return {};

      if (checkoutReady && !turnOpen() && !(await checkoutReady()))
        return deny('PreToolUse', busy);

      const reason = await refusal(
        input.tool_name,
        input.tool_input,
        input.cwd,
        options.signal,
      );

      if (reason) return deny('PreToolUse', reason);

      // a cancelled call's answer is discarded, and a memory warning spent on it would be missing from the live retry
      if (options.signal.aborted) return {};

      if (settling()) return deny('PreToolUse', saving);

      const answer = (await otherwise?.(input, id, options)) ?? {};

      // settlement can begin while the warnings load. a refusal they spent a warning on stands
      return settling() && !refuses(answer)
        ? deny('PreToolUse', saving)
        : answer;
    },
    skillShell: async (input) => {
      if (input.hook_event_name !== 'PreSkillShellCommand') return {};

      if (turnOpen())
        return held()?.prompt ? deny('PreSkillShellCommand', reading) : {};

      if (checkoutReady && !(await checkoutReady()))
        return deny('PreSkillShellCommand', busy);

      if (settling()) return deny('PreSkillShellCommand', saving);

      const hold = held();

      return hold?.names.length
        ? deny('PreSkillShellCommand', waiting(hold))
        : {};
    },
  };
}

/**
 * refuses one call of the main agent for each preview of a pending memory recovery, with what to do meanwhile: a run
 * Claude Code starts on its own reads no prompt of Witch's, and a refusal is the answer it can't miss. a preview
 * rebuilt unchanged keeps its key and is not told again.
 */
function recoveryTold(
  guard: HookCallback | undefined,
  pending: NonNullable<SessionOptions['memoryRecovery']>,
): HookCallback {
  let told: object | undefined;

  return async (input, id, options) => {
    const answer = (await guard?.(input, id, options)) ?? {};
    const waiting = pending();

    if (
      input.agent_id !== undefined ||
      options.signal.aborted ||
      !waiting ||
      waiting.key === told
    )
      return answer;

    told = waiting.key;

    const inner =
      'hookSpecificOutput' in answer &&
      answer.hookSpecificOutput?.hookEventName === 'PreToolUse'
        ? answer.hookSpecificOutput
        : undefined;

    return {
      hookSpecificOutput: {
        ...inner,
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason:
          inner?.permissionDecision === 'deny'
            ? `${inner.permissionDecisionReason}\n\n${waiting.notice}`
            : `${waiting.notice} Witch refused this call once to tell you. Repeat it if it still applies.`,
      },
    };
  };
}

/** memory settlement, checkout access and the review hold are checked before spending a memory warning. */
export function toolGuards(
  options: Pick<
    SessionOptions,
    | 'reviewHold'
    | 'checkoutReady'
    | 'memorySettling'
    | 'memoryRecovery'
    | 'memoryDirectories'
    | 'commandPrefixes'
    | 'cwd'
  >,
  turnOpen: () => boolean,
  first: HookCallbackMatcher[],
) {
  const warnings = memoryWarnings(options);

  const hold =
    (options.reviewHold || options.checkoutReady || options.memorySettling) &&
    reviewHold(
      options.reviewHold ?? (() => undefined),
      turnOpen,
      warnings,
      destination,
      options.checkoutReady,
      options.memorySettling,
      options.memoryDirectories,
      planReviewPrefix(options.commandPrefixes?.familiar, options.cwd),
    );

  const inner = hold?.tool ?? warnings;

  const guard = options.memoryRecovery
    ? recoveryTold(inner, options.memoryRecovery)
    : inner;

  return {
    PreToolUse: [...first, ...(guard ? [{ hooks: [guard] }] : [])],
    ...(hold && { PreSkillShellCommand: [{ hooks: [hold.skillShell] }] }),
  };
}

export function interactiveTools(
  options: SessionOptions,
  owned: () => Turn | undefined,
  effort: (
    agent: string,
    level: NonNullable<Parameters<HookCallback>[0]['effort']>['level'],
  ) => void,
  signal: AbortSignal,
  contextHooks: Options['hooks'],
): Pick<Options, 'hooks' | 'mcpServers'> {
  if (options.answer) return {};

  // task hooks carry the task id and effort. a post-tool hook would keep tools from detaching.
  const report: HookCallbackMatcher[] = [
    {
      hooks: [
        async ({ agent_id, effort: reported }) => {
          if (agent_id && reported) effort(agent_id, reported.level);

          return {};
        },
      ],
    },
  ];

  const issueServer =
    options.reviewHold &&
    reviewIssues(() => {
      const turn = owned();

      return () =>
        !!turn && owned() === turn && !!options.reviewHold?.()?.prompt;
    }, signal);

  return {
    hooks: {
      ...(options.automaticCompaction && contextHooks),
      ...toolGuards(options, () => !!owned(), report),
      SubagentStop: report,
    },
    ...(issueServer && { mcpServers: { witch_review_issues: issueServer } }),
  };
}
