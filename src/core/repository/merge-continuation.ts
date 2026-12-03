import { errorMessage } from '../../errors.js';
import type { TurnResult } from '../../agents/types.js';
import { claimReference } from '../coordination/coordination-state.js';
import type { SessionCoordination } from '../coordination/coordination.js';
import type { ConversationRecord } from '../state.js';
import type { MergeEvent } from './merge-events.js';

export function mergeInstruction({ pullRequest }: MergeEvent): string {
  const { url, branch, base, commit } = pullRequest;

  return `Witch started this turn because your claimed pull request ${url} merged ${branch} into ${base} at ${commit}. This is not a new user request. First check this turn's peer snapshot and stop if this session no longer claims ${url}. Then confirm the merge with gh pr view. Continue only work the user already authorized that your claim still holds, such as the next step of an approved plan, including that work's own commits, pushes and pull requests. Release the references that belonged solely to the merged work. Don't merge pull requests. Stop and report anything that needs new authorization, within native permissions. When no authorized work remains, report that and stop.`;
}

interface MergeHost {
  record(): ConversationRecord | undefined;

  coordination(): SessionCoordination | undefined;

  /** idle for an automatic turn, with nothing queued. */
  ready(): boolean;

  queued(): boolean;

  notice(text: string): void;

  changed(): void;

  run(event: MergeEvent): Promise<TurnResult | undefined>;
}

/**
 * one Witch-started turn per merge of a pull request this session claims, once its claim is known to hold other work
 * than that pull request and the issues it closes. those issues come from one read per merge, kept for the process;
 * a failed read declines the merge until the user's next prompt or another conversation. attempted merges are saved on
 * the record, so a turn is never repeated.
 */
export class MergeContinuation {
  private read?: (url: string) => Promise<string[]>;
  /** each merge's closing issues, as claim references. */
  private readonly closes = new Map<string, readonly string[]>();
  private readonly reading = new Set<string>();
  private readonly declined = new Set<string>();

  constructor(private readonly host: MergeHost) {}

  setRead(read: ((url: string) => Promise<string[]>) | undefined): void {
    this.read = read;
  }

  /** each delivered merge of a claimed pull request not yet attempted or declined, with the claim's other references. */
  private claimed() {
    const record = this.host.record();
    const coordination = this.host.coordination();
    const claim = coordination?.snapshot.ownClaim;

    if (!record || !coordination || !claim || claim.suggestion) return [];

    return coordination.events.mergeEvents(record.id).flatMap((event) => {
      const reference = claimReference(event.pullRequest.url, event.project);

      return claim.owner.project === event.project &&
        reference !== undefined &&
        claim.references.includes(reference) &&
        !record.mergeTurns?.includes(event.id) &&
        !this.declined.has(event.id)
        ? [
            {
              event,
              others: claim.references.filter((value) => value !== reference),
            },
          ]
        : [];
    });
  }

  private candidate(): MergeEvent | undefined {
    return this.claimed().find(({ event, others }) => {
      const closes = this.closes.get(event.id);

      return closes && others.some((value) => !closes.includes(value));
    })?.event;
  }

  ready(): boolean {
    return !!this.candidate();
  }

  /** starts the closing-issue reads, and wakes delivery for a ready merge. */
  observe(): void {
    this.readClosing();

    if (!this.host.queued() && this.ready()) this.host.changed();
  }

  /** reads the issues each merge with other claimed work closes, unless already read or being read. */
  private readClosing(): void {
    for (const { event, others } of this.claimed())
      if (
        others.length &&
        !this.closes.has(event.id) &&
        !this.reading.has(event.id)
      )
        this.start(event);
  }

  private start(event: MergeEvent): void {
    const read = this.read;

    if (!read) return;

    const { id, project, pullRequest } = event;
    const record = this.host.record();
    this.reading.add(id);

    void read(pullRequest.url)
      .then(
        (urls) => {
          this.closes.set(
            id,
            urls.flatMap((url) => claimReference(url, project) ?? []),
          );
        },
        (error: unknown) => {
          // a conversation opened since then reads the merge itself
          if (this.host.record() !== record) return;

          this.declined.add(id);

          this.host.notice(
            `Witch didn't continue the work after #${pullRequest.number} merged, since it couldn't read the issues #${pullRequest.number} closes: ${errorMessage(error)}`,
          );
        },
      )
      .finally(() => {
        this.reading.delete(id);
        this.observe();
      });
  }

  /** true once its turn was entered. */
  async run(): Promise<boolean> {
    const record = this.host.record();
    const event = this.candidate();

    // a listener of the automatic flag's publish can stop work or queue a prompt
    if (!record || !event || !this.host.ready()) return false;

    (record.mergeTurns ??= []).push(event.id);
    await this.host.run(event);

    return true;
  }

  /** the user's next prompt or another conversation reads declined merges again; a ready one waits for that prompt's wake. */
  resume(): void {
    this.declined.clear();
    this.readClosing();
  }
}
