import type {
  CoordinationSnapshot,
  SelectionState,
  TaskClaim,
} from '../../core/coordination/coordination-state.js';
import {
  githubReference,
  presenceStatus,
  referenceInput,
  referenceLabel,
  selectionStatus,
} from '../../core/coordination/coordination-state.js';
import { hyperlink, oneLine, plain } from '../links.js';

export function peerTitle(peer: CoordinationSnapshot['peers'][number]): string {
  const title = oneLine(
    peer.claim?.summary ??
      `${peer.presence.title}${peer.selection ? '' : ' (unclaimed)'}`,
  );

  const claim = peer.claim;
  const issue = claim?.references.find((value) => githubReference(value));

  return claim && issue
    ? hyperlink(
        title,
        referenceInput(issue, claim.owner.project),
        peer.presence.cwd,
      )
    : title;
}

export function peerStatus(
  peer: CoordinationSnapshot['peers'][number],
): string {
  if (peer.selection) return selectionStatus(peer.selection);

  return peer.claim?.suggestion ? 'suggested' : presenceStatus(peer.presence);
}

function selectionText(selection: SelectionState): string {
  return `${selection.position === 1 ? 'Choosing next task' : `Queued #${selection.position} for task selection`}\nSelection: ${oneLine(selection.ticket.id)}`;
}

function claimText(claim: TaskClaim): string {
  return [
    ...(claim.suggestion ? ['Suggested task'] : []),
    plain(claim.summary),
    ...claim.references.map((reference) => {
      const issue = githubReference(reference);

      return issue
        ? hyperlink(
            `${issue.repository}#${issue.number}`,
            referenceInput(reference, claim.owner.project),
            '/',
          )
        : oneLine(referenceLabel(reference, claim.owner.project));
    }),
    `Claim: ${oneLine(claim.id)}`,
    `Conversation: ${oneLine(claim.owner.conversation)}`,
  ].join('\n');
}

export function coordinationText(
  snapshot: CoordinationSnapshot | undefined,
  mode: 'peers' | 'task',
): string {
  if (!snapshot) return 'Session coordination is unavailable.';

  const sections = snapshot.error
    ? [`Coordination unavailable: ${plain(snapshot.error)}`]
    : [];

  if (mode === 'task') {
    const own = [
      ...(snapshot.ownSelection ? [selectionText(snapshot.ownSelection)] : []),
      ...[snapshot.ownClaim, snapshot.ownSuggestion].flatMap((claim) =>
        claim ? [claimText(claim)] : [],
      ),
    ];

    sections.push(...(own.length ? own : ['No task claimed.']));

    return sections.join('\n\n');
  }

  for (const peer of snapshot.peers) {
    const { presence, claim, suggestion, selection } = peer;

    sections.push(
      [
        claim
          ? claimText(claim)
          : `${oneLine(presence.title)}\n${selection ? selectionText(selection) : 'Unclaimed'}\nConversation: ${oneLine(presence.id)}`,
        ...(suggestion ? [claimText(suggestion)] : []),
        `${oneLine(presence.agent)} | ${peerStatus(peer)}${selection || claim?.suggestion ? ` | ${presenceStatus(presence)}` : ''} | ${oneLine(presence.branch ?? 'No branch')}`,
        hyperlink(oneLine(presence.cwd), presence.cwd, presence.cwd),
      ].join('\n'),
    );
  }

  for (const { claim, status } of snapshot.reservations)
    sections.push(`${claimText(claim)}\n${status.replaceAll('-', ' ')}`);

  for (const presence of snapshot.unregistered)
    sections.push(
      [
        `${oneLine(presence.title)} | unregistered`,
        `Conversation: ${oneLine(presence.id)}`,
        hyperlink(oneLine(presence.cwd), presence.cwd, presence.cwd),
        'Restart or close this Witch before claiming new work.',
      ].join('\n'),
    );

  return sections.join('\n\n') || 'No other sessions in this repository.';
}
