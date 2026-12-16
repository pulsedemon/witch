import { realpath } from 'node:fs/promises';
import { resolve } from 'node:path';
import type {
  HookCallback,
  HookCallbackMatcher,
  HookJSONOutput,
} from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import type { ReviewHold, SessionOptions } from '../types.js';
import { memoryWarnings, toolTarget } from './memory-warnings.js';
import { pendingInput } from './turn.js';
import type { Turn } from './turn.js';

const background = z.object({ run_in_background: z.literal(true) });
/** the file a path names once links resolve, or the path itself for one that doesn't exist yet. */
const canonical = (path: string) => realpath(path).catch(() => path);

/**
 * whether a turn makes the calls. where Claude Code acknowledges input, a run it started on its own keeps making
 * them until it takes the turn's input, and the turn stops once its result is in. elsewhere sending the input is
 * all there is to go on.
 */
export const ownsCalls = (turn: Turn | undefined, acknowledges: boolean) =>
  !!turn?.initialInput &&
  (!acknowledges || (!turn.result && !pendingInput(turn)));

/** the action, unless it registers a familiar under a hold: Witch moves that command to the background, where it could outlive the turn. */
export function launchable<T extends { kind: string }>(
  action: T,
  { reviewHold }: Pick<SessionOptions, 'reviewHold'>,
): T {
  const hold = action.kind === 'familiar-register' && reviewHold?.();

  if (hold)
    throw new Error(
      `A /review is reading ${hold.names.join(', ')}. Launch this familiar once it ends, since its command could change those files after the review reads them again.`,
    );

  return action;
}

/**
 * keeps a running /review's files as its reviewers read them. a call no turn owns, which only a run Claude Code
 * started on its own makes, is refused until the review ends when it edits one of them or runs a shell command. the
 * review's correction turn edits freely, but its shell commands stay in the foreground so none outlives the turn.
 */
export function reviewHold(
  held: () => ReviewHold | undefined,
  turnOpen: () => boolean,
  /** runs only for a call the hold lets through, so a refusal here spends no memory warning. */
  otherwise: HookCallback | undefined,
): { tool: HookCallback; skillShell: HookCallback } {
  const waiting = ({ names }: ReviewHold) =>
    `A /review is reading ${names.join(', ')}. Edits to those files and every shell command are refused until it ends. Leave the files and the checked-out commit as they are, and take this work up again on a later prompt.`;

  const foreground = ({ names }: ReviewHold) =>
    `Run this command in the foreground. A /review reads ${names.join(', ')} again when this turn ends, and a command still running then could change them.`;

  const refusal = async (
    name: string,
    input: unknown,
    cwd: string,
  ): Promise<string | undefined> => {
    const hold = held();
    const target = hold && toolTarget(name, input);

    if (!target) return undefined;

    if ('command' in target) {
      if (!turnOpen()) return waiting(hold);

      return name === 'Monitor' || background.safeParse(input).success
        ? foreground(hold)
        : undefined;
    }

    if (turnOpen()) return undefined;

    for (const path of target.paths)
      if (hold.paths.includes(await canonical(resolve(cwd, path))))
        return waiting(hold);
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

  return {
    tool: async (input, ...rest) => {
      if (input.hook_event_name !== 'PreToolUse') return {};

      const reason = await refusal(
        input.tool_name,
        input.tool_input,
        input.cwd,
      );

      if (reason) return deny('PreToolUse', reason);

      return (await otherwise?.(input, ...rest)) ?? {};
    },
    skillShell: async (input) => {
      const hold = held();

      return input.hook_event_name === 'PreSkillShellCommand' &&
        hold &&
        !turnOpen()
        ? deny('PreSkillShellCommand', waiting(hold))
        : {};
    },
  };
}

/** the tool-call hooks of a session: `first`, then the review hold and the memory warnings where the session has them. */
export function toolGuards(
  options: Pick<SessionOptions, 'reviewHold' | 'memoryDirectories' | 'cwd'>,
  turnOpen: () => boolean,
  first: HookCallbackMatcher[],
) {
  const warnings = memoryWarnings(options);

  const hold =
    options.reviewHold && reviewHold(options.reviewHold, turnOpen, warnings);

  const guard = hold?.tool ?? warnings;

  return {
    PreToolUse: [...first, ...(guard ? [{ hooks: [guard] }] : [])],
    ...(hold && { PreSkillShellCommand: [{ hooks: [hold.skillShell] }] }),
  };
}
