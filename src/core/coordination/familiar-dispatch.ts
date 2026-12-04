import { isFamiliarAction } from '../../agents/familiar-report.js';
import type { AgentSession } from '../../agents/types.js';
import type { ControlRequest } from '../../persistence/control.js';
import {
  beforeDeadline,
  checkDeadline,
} from '../../persistence/coordination.js';
import { reviewDirectory } from '../review/review-files.js';
import type { Reviewers } from '../review/reviewers.js';
import type { Activation } from './coordination.js';

export async function dispatchFamiliar(
  request: ControlRequest,
  conversation: string | undefined,
  ownedReviewers: Pick<Reviewers, 'report' | 'update'> | undefined,
  admit: () => Activation,
  live: () => AgentSession | undefined,
  scratch: string,
) {
  const { action } = request;

  if (
    action.kind === 'familiar-update' &&
    conversation === request.conversation
  ) {
    checkDeadline(request.deadline);
    const update = ownedReviewers?.update(action, request);

    if (update) return update;
  }

  const active = admit();

  if (!isFamiliarAction(action))
    throw new Error('Use the task control mailbox for this action.');

  const owned = ownedReviewers?.report(action, request);

  if (owned) return owned;

  const familiar = live()?.familiar;

  if (!familiar)
    throw new Error('This runtime cannot report delegated familiars.');

  if (action.kind === 'familiar-register' && action.planReview) {
    // the mailbox answers one request at a time, so a stalled lookup would hold every later one
    const { path, identity } = await beforeDeadline(
      reviewDirectory(active.conversation.cwd),
      request.deadline,
    );

    admit();

    return familiar.report(action, request.deadline, {
      cwd: path,
      identity,
      scratch: scratch,
    });
  }

  return familiar.report(action, request.deadline);
}
