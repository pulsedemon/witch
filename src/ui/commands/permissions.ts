import { agentLabel } from '../../core/snapshot.js';
import type { Snapshot } from '../../core/snapshot.js';

const indented = (lines: readonly string[]) => lines.map((line) => `  ${line}`);

/** the page `/permissions` opens: what the live session's runtime confirmed, and what stands in the way. */
export function permissionsPage({
  native,
  agents,
  conversation,
}: Pick<Snapshot, 'native' | 'agents' | 'conversation'>): string {
  const state = native?.permissions;

  const label = conversation
    ? agentLabel(agents, conversation.agent)
    : 'The agent';

  const session = !native
    ? [
        'No session is connected. Witch asks for automatic review when one connects.',
      ]
    : !state
      ? [`${label} is connected without automatic review.`]
      : [
          state.inForce
            ? `${label} runs under automatic review.`
            : `${label} runs without automatic review and keeps its native settings.`,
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
    "Witch asks every Codex and Claude Code session it opens for a conversation to let the runtime's own reviewer decide what would otherwise ask you. A runtime's rules, managed settings and safety checks still apply, and the requests they raise reach you. A session you configured for another mode, sandbox or profile keeps it. Reviewers, peer answers and familiars are unchanged.",
  ].join('\n');
}
