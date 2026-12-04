import type { AgentSession } from '../../agents/types.js';
import { sessionWorking } from '../coordination/coordination-state.js';
import type { Snapshot } from '../snapshot.js';
import type { ModelSelection } from './models.js';

export function modelReady(
  snapshot: Snapshot,
  session: AgentSession | undefined,
  selection: ModelSelection,
  ownedReviewer: (id: string) => boolean,
): boolean {
  if (selection.agent !== snapshot.conversation?.agent)
    return (
      (!session || session.closed || !session.backgroundActive) &&
      !sessionWorking({
        ...snapshot,
        subagents: snapshot.subagents.filter(({ id }) => !ownedReviewer(id)),
      })
    );

  return (
    !snapshot.sourceReserved &&
    (!session ||
      session.closed ||
      session.canSelectModel(selection.id, selection.contextWindow))
  );
}
