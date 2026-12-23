import { realpath } from 'node:fs/promises';
import { resolve, sep } from 'node:path';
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
 * keeps a running /review's files as its reviewers read them. a call no turn owns, which only a run Claude Code
 * started on its own makes, is refused until the review ends when it edits one of them or runs a shell command. the
 * review's correction turn edits freely, but a shell command it launches in the background, and a Monitor command,
 * is refused. a foreground command Claude Code moves to the background later is not caught. a turn answering a
 * prompt sent while the reviewers run reads freely, and its shell commands and edits outside memory are refused.
 */
export function reviewHold(
  held: () => ReviewHold | undefined,
  turnOpen: () => boolean,
  /** runs only for a call the hold lets through, so a refusal here spends no memory warning. */
  otherwise: HookCallback | undefined,
  lookup = canonical,
  checkoutReady?: SessionOptions['checkoutReady'],
  memorySettling?: SessionOptions['memorySettling'],
  memoryDirectories: readonly string[] = [],
): { tool: HookCallback; skillShell: HookCallback } {
  const busy =
    'Witch is updating this checkout. Wait for it to finish before using tools.';

  const saving =
    'Witch is saving memory, which takes a moment. Retry this call.';

  const waiting = ({ names }: ReviewHold) =>
    `A /review is reading ${names.join(', ')}. Edits to those files and every shell command are refused until it ends. Leave the files and the checked-out commit as they are, and take this work up again on a later prompt.`;

  const reading =
    'A /review is still running, so this turn can read and answer but not write. Edits outside memory and every shell command are refused until it ends. Take this work up again on a later prompt.';

  const foreground = ({ names }: ReviewHold) =>
    `Run this command in the foreground. A /review reads ${names.join(', ')} again when this turn ends, and a command still running then could change them.`;

  const refusal = async (
    name: string,
    input: unknown,
    cwd: string,
    signal: AbortSignal,
  ): Promise<string | undefined> => {
    const target = held() && toolTarget(name, input);

    if (!target) return undefined;

    if ('paths' in target) {
      const paths = await whileWanted(
        Promise.all(target.paths.map((path) => lookup(resolve(cwd, path)))),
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

        // a file not created yet keeps its path as written, so it is matched against the directories as written too
        const directories = [...(memory ?? []), ...memoryDirectories];

        return paths?.every((path) =>
          directories.some((directory) => path.startsWith(directory + sep)),
        )
          ? undefined
          : reading;
      }

      // a cancelled call never ran its lookups to the end, so it stays refused
      return !paths || paths.some((path) => hold.paths.includes(path))
        ? waiting(hold)
        : undefined;
    }

    const hold = held()!;

    // a prompt turn's hold on a review with no live target holds nothing from a run of Claude Code's own
    if (!turnOpen()) return hold.names.length ? waiting(hold) : undefined;

    if (hold.prompt) return reading;

    return name === 'Monitor' || background.safeParse(input).success
      ? foreground(hold)
      : undefined;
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

/** memory settlement, checkout access and the review hold are checked before spending a memory warning. */
export function toolGuards(
  options: Pick<
    SessionOptions,
    | 'reviewHold'
    | 'checkoutReady'
    | 'memorySettling'
    | 'memoryDirectories'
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
      canonical,
      options.checkoutReady,
      options.memorySettling,
      options.memoryDirectories,
    );

  const guard = hold?.tool ?? warnings;

  return {
    PreToolUse: [...first, ...(guard ? [{ hooks: [guard] }] : [])],
    ...(hold && { PreSkillShellCommand: [{ hooks: [hold.skillShell] }] }),
  };
}
