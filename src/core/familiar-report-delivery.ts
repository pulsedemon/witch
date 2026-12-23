import type { ReportDelivery } from '../agents/types.js';
import type { DeliveryHost } from './prompt-delivery.js';
import type { RetainedReview } from './review/retained-review.js';
import type { RuntimeSwitch } from './runtime-switch.js';
import type { SessionLink } from './session-link.js';
import type { ConversationRecord } from './state.js';
import type { TurnRunner } from './turn-runner.js';

interface ReportDeliveryContext {
  host: Pick<
    DeliveryHost,
    'closed' | 'record' | 'opening' | 'cancelled' | 'snapshot'
  >;
  turns: Pick<
    TurnRunner,
    | 'beginReport'
    | 'endReport'
    | 'freshReports'
    | 'reportNotice'
    | 'reportSignal'
    | 'turnOpen'
  >;
  link: Pick<SessionLink, 'session'>;
  runtimes: Pick<RuntimeSwitch, 'reviewSwitchPending' | 'continuing'>;
  /** whether the open turn answers a prompt during a /review, which takes no report. */
  prompting(): boolean;

  /** wakes delivery for a report the open turn didn't take. */
  wake(): void;
}

/** steers a finished familiar's or retained reviewer's report into the open turn, or leaves it in the inbox for the next one. */
export async function deliverFamiliarReport(
  { host, turns, link, runtimes, prompting, wake }: ReportDeliveryContext,
  record: ConversationRecord,
  name: string,
  report: string,
  signal: AbortSignal,
  source: 'Familiar report' | RetainedReview,
): Promise<void> {
  if (signal.aborted || host.closed() || host.record() !== record) return;

  const review = source === 'Familiar report' ? undefined : source;
  const label = review ? 'File review' : 'Familiar report';
  const text = `${label} from ${name}:\n${report}`;
  const entry = { text, name, review };
  const inbox = turns.beginReport(record.id);

  try {
    const session = link.session;
    const activity = record.activity;

    const eligible = () =>
      !host.closed() &&
      !host.opening() &&
      !signal.aborted &&
      host.record() === record &&
      link.session === session &&
      record.activity === activity &&
      !runtimes.reviewSwitchPending &&
      !turns.reportSignal.aborted &&
      !host.cancelled() &&
      turns.turnOpen &&
      !prompting() &&
      host.snapshot().phase === 'running' &&
      (runtimes.continuing || !host.snapshot().pendingModel);

    let consumed = false;

    if (session?.steerReport && eligible()) {
      const checking = AbortSignal.any([signal, turns.reportSignal]);

      if (
        review &&
        !(await turns.freshReports(inbox, [entry], checking)).length
      )
        return;

      if (!checking.aborted && eligible()) {
        let outcome: ReportDelivery;

        try {
          outcome = await session.steerReport(text);
        } catch {
          outcome = 'unconfirmed';
        }

        if (outcome === 'unconfirmed') {
          turns.reportNotice(
            inbox,
            `Could not confirm delivery of the ${label.toLowerCase()} from ${name}.\n${report}`,
          );

          return;
        }

        consumed = outcome === 'consumed';
      }
    }

    if (!consumed) inbox.pending.push(entry);

    turns.reportNotice(inbox, `${label} received from ${name}`);

    if (!consumed && host.record()?.id === record.id) wake();
  } finally {
    turns.endReport(inbox);
  }
}
