import { agentLabel } from '../../core/snapshot.js';
import type { Snapshot } from '../../core/snapshot.js';

const indented = (lines: readonly string[]) => lines.map((line) => `  ${line}`);

/**
 * a row that holds a native value: a control character or line break shows as its escape, so it neither styles the page
 * nor starts a row of its own, and a backslash is doubled, so an escape on the page is never a name's own text.
 */
const literal = (row: string) =>
  row.replace(/[\\\p{Cc}\p{Zl}\p{Zp}]/gu, (character) =>
    character === '\\'
      ? '\\\\'
      : `\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`,
  );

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
        ].map(literal);

  return [
    ...session,
    '',
    "Witch asks every Codex and Claude Code session it opens for a conversation to let the runtime's own reviewer decide what would otherwise ask you. A runtime's rules, managed settings and safety checks still apply, and Witch shows you the requests the runtime sends it. Claude's default and acceptEdits modes move to auto, and another Claude mode stays. A Codex approval policy, sandbox or profile you configured otherwise stays. Witch doesn't ask reviewers, peer answers or familiars for automatic review.",
  ].join('\n');
}
