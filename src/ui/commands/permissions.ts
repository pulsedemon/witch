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
