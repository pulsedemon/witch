import { agentLabel } from '../../core/snapshot.js';
import type { Snapshot } from '../../core/snapshot.js';

const indented = (lines: readonly string[]) => lines.map((line) => `  ${line}`);

/** the page `/permissions` opens: what the live session's runtime confirmed, and what stands in the way. */
export function permissionsPage({
  native,
  agents,
}: Pick<Snapshot, 'native' | 'agents'>): string {
  const state = native?.permissions;
  // the session's own runtime: during a handoff the conversation still names the one it is leaving
  const label = native && agentLabel(agents, native.agent);

  const session = !native
    ? [
        'No session is connected. Witch asks for automatic review when one connects.',
      ]
    : !state
      ? [`${label} is connected without automatic review.`]
      : [
          // who reviews is the reviewer line's to say: a session can differ from what Witch asks and still have the runtime's reviewer
          state.inForce
            ? `${label} runs under automatic review.`
            : `${label} does not run with the settings Witch asks for automatic review.`,
          ...state.access,
          ...(state.reviewer ? [state.reviewer] : []),
          `Approval mode: ${native.permissionMode || 'unknown'}${native.permissionProfile ? `, profile ${native.permissionProfile}` : ''}`,
          ...(state.roots?.length
            ? ['Writable without review:', ...indented(state.roots)]
            : []),
          ...(state.restrictions.length
            ? ['Notes:', ...indented(state.restrictions)]
            : []),
        ];

  return [
    ...session,
    '',
    "Witch asks every Codex and Claude Code session it opens for a conversation to let the runtime's own reviewer decide what would otherwise ask you. A runtime's rules, managed settings and safety checks still apply, and the requests they raise reach you. Claude's default and acceptEdits modes move to auto, and another Claude mode stays. A Codex approval policy, sandbox or profile you configured otherwise stays. Reviewers, peer answers and familiars are unchanged.",
  ].join('\n');
}
