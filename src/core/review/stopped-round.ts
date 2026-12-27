import type { ReviewHost } from './review-host.js';
import {
  describeDiscoveryBlockers,
  describeFinding,
  type DiscoveryBlockers,
  type FileReview,
  type Finding,
} from './review.js';

type Requester = Pick<ReviewHost, 'requested' | 'retain' | 'deferred'>;

/** the verdicts that leave a numbered blocker open, including a decline the correction never recorded. */
export const outstandingVerdicts = (
  discovery: DiscoveryBlockers,
  reviews: readonly FileReview[],
) =>
  reviews
    .flatMap((review) => review.verdicts)
    .filter(
      ({ blocker, verdict }) =>
        verdict === 'blocking' ||
        (verdict === 'declined' &&
          !discovery.declined.some(
            ({ finding }) => finding === discovery.blockers[blocker - 1],
          )),
    );

/** a round's reported blockers and the numbered discovery blockers its verdicts held open, once each however many reviewers held one. */
export function recordRound(
  host: Pick<ReviewHost, 'earlier'>,
  round: number,
  sentBlockers: readonly Finding[],
  discovery: DiscoveryBlockers | undefined,
  outstanding: ReturnType<typeof outstandingVerdicts>,
): void {
  const held = [...new Set(outstanding.map(({ blocker }) => blocker))].map(
    (blocker) => ({ blocker, finding: discovery!.blockers[blocker - 1]! }),
  );

  host.earlier?.blocked(round, sentBlockers, held);
}

/** a finding from a round a failed reviewer stopped never reached a correction, so it says whether it blocks. */
const describeUncorrected = (finding: Finding) =>
  finding.inherited
    ? describeFinding(finding)
    : `${finding.blocking ? 'Blocking' : 'Non-blocking'} finding from a completed reviewer: ${describeFinding(finding)}`;

/** an `incomplete` round also keeps the verdicts that settled a blocker, since the requester repeats the round without them, and labels each verdict and finding. */
export function retainVerification(
  host: Requester,
  discovery: DiscoveryBlockers,
  findings: readonly Finding[],
  reviews: readonly FileReview[],
  incomplete: boolean,
) {
  if (!host.requested) return;

  const outstanding = outstandingVerdicts(discovery, reviews);

  for (const finding of findings)
    host.retain(
      incomplete ? describeUncorrected(finding) : describeFinding(finding),
    );

  if (incomplete || outstanding.length) {
    host.retain(describeDiscoveryBlockers(discovery));

    if (host.deferred) host.deferred.reportedBlockers = true;
  }

  const verdicts = incomplete
    ? reviews.flatMap((review) => review.verdicts)
    : outstanding;

  for (const entry of verdicts) {
    const reading =
      entry.verdict === 'declined' && outstanding.includes(entry)
        ? 'no decline was recorded'
        : entry.evidence;

    host.retain(
      `Verification for blocker ${entry.blocker}: ${incomplete ? `${entry.verdict}: ` : ''}${reading}`,
    );
  }
}

export function retainDiscovery(host: Requester, findings: readonly Finding[]) {
  if (!host.requested) return;

  for (const finding of findings) host.retain(describeUncorrected(finding));
}
