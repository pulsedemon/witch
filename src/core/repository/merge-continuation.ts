import { errorMessage } from '../../errors.js';
import type { TurnResult } from '../../agents/types.js';
import { claimReference } from '../coordination/coordination-state.js';
import type { SessionCoordination } from '../coordination/coordination.js';
import type { ConversationRecord } from '../state.js';
import { mergeEventId, type MergeEvent } from './merge-events.js';
import type { PullRequest } from './pull-requests.js';

export interface MergeFollowup {
  id: string;
  pullRequest: PullRequest;
  release?: { claim: string; references: string[]; only: boolean };
}

export function mergeInstruction({
  pullRequest,
  release,
}: MergeFollowup): string {
  const { url, branch, base, commit, state } = pullRequest;

  const event =
    state === 'CLOSED'
      ? 'closed'
      : `merged ${branch} into ${base}, its branch head at ${commit}`;

  const finish = release
    ? `When the finished work and its delegated work have ended, selectively release these exact references from claim ${release.claim}: ${JSON.stringify(release.references)}. Preserve all other references.`
    : 'Release the references that belonged solely to the merged work.';

  const merged = state === 'MERGED';

  const closes = merged
    ? ` Then, when its base is the repository's default branch and --ownership reports its repository as owned or member, read the pull request's title and description with gh pr view ${url} --json title,body,mergeCommit,mergedAt, all its commit messages with gh api graphql --paginate over the pull request's commits connection, and the merge commit's message with gh api repos/<owner>/<repo>/commits/<mergeCommit oid>. For each issue in its repository that they mention by number or URL, that is still open and that hasn't been reopened since this pull request merged, read the change this pull request landed on the default branch: the merge commit's change, or for a rebase merge every commit it landed, ending at the merge commit. Close the issue only when that change resolves it and the default branch still contains that change. Before commenting, read the issue's comments and skip the comment only when one already cites that merge commit and the change that resolves the issue; otherwise comment citing both. Either way, confirm the issue closed; if it is still open, recheck immediately before closing it that it hasn't been reopened since this pull request merged, and skip the close if it has. Leave every other mentioned issue unchanged. These closes need no further confirmation. When its base is another branch, read its title, description and commit messages the same way and name the still-open issues its change resolves; when you still claim and may maintain its parent pull request, and that parent is open with a published head that still contains the resolving change, carry them into the parent's description first, even in a turn that otherwise only releases. Otherwise report them as pending references that parent's description must carry.`
    : '';

  const work = release?.only
    ? `${merged ? 'Beyond those steps, this' : 'This'} turn only releases finished work.`
    : 'Continue only work the user already authorized that your claim still holds, such as the next step of an approved plan, including that work’s own commits, pushes and pull requests. When that work continues with an open pull request, read its mergeStateStatus with gh pr view <its URL> --json mergeStateStatus and, when it belongs to the repository of this checkout, put this checkout on its branch when safe; for a pull request in another repository, use its own checkout when authorized. Before reporting any pull request as ready, read its mergeStateStatus. Report it ready only when the read succeeds and shows CLEAN or HAS_HOOKS. Treat every other state, including BLOCKED, BEHIND, DIRTY and UNKNOWN, and a failed read as unready.';

  return `Witch started this turn because your claimed pull request ${url} ${event}. This is not a new user request. First check this turn's peer snapshot and stop if this session no longer claims ${url}. Then confirm the ${state === 'CLOSED' ? 'closure' : 'merge'} with gh pr view ${url} --json state.${closes} ${work} ${finish} Don't merge pull requests. Stop and report anything that needs new authorization, within native permissions. When no authorized work remains, report that and stop.`;
}

interface MergeHost {
  record(): ConversationRecord | undefined;

  coordination(): SessionCoordination | undefined;

  /** idle for an automatic turn, with nothing queued. */
  ready(): boolean;

  queued(): boolean;

  canRelease(): boolean;

  notice(text: string): void;

  changed(): void;

  run(event: MergeFollowup): Promise<TurnResult | undefined>;
}

/**
 * one Witch-started turn per merge of a claimed pull request whose claim holds other work than it and the issues it
 * closes; attempts are saved on the record, so that turn is never repeated. a failed read of those issues declines the
 * merge until the user's next prompt or another conversation. a merged or closed pull request this session opened gets
 * a turn that releases its finished references, retried after each status poll; only the first turn after a merge can
 * also continue other claimed work.
 */
export class MergeContinuation {
  private read?: (url: string) => Promise<string[]>;
  private status?: (url: string, signal: AbortSignal) => Promise<PullRequest>;
  private statusRead?: AbortController;
  private timer?: ReturnType<typeof setTimeout>;
  private readonly releaseAttempts = new Set<string>();
  private pending?: {
    conversation: string;
    claim: string;
    requests: PullRequest[];
  };
  /** each merge's closing issues, as claim references. */
  private readonly closes = new Map<string, readonly string[]>();
  private readonly reading = new Set<string>();
  private readonly declined = new Set<string>();

  constructor(private readonly host: MergeHost) {}

  setRead(read: ((url: string) => Promise<string[]>) | undefined): void {
    this.read = read;
  }

  setStatus(
    read: (url: string, signal: AbortSignal) => Promise<PullRequest>,
  ): void {
    this.status = read;
  }

  close(): void {
    clearTimeout(this.timer);
    this.statusRead?.abort();
  }

  /** each delivered merge of a claimed pull request not yet attempted or declined, with the claim's other references. */
  private claimed() {
    const record = this.host.record();
    const coordination = this.host.coordination();
    const claim = coordination?.snapshot.ownClaim;

    if (!record || !coordination || !claim || claim.suggestion) return [];

    const opened = new Set(
      coordination.work
        .opened(claim)
        .map((url) => claimReference(url, claim.owner.project)),
    );

    return coordination.events.mergeEvents(record.id).flatMap((event) => {
      const reference = claimReference(event.pullRequest.url, event.project);

      return claim.owner.project === event.project &&
        reference !== undefined &&
        claim.references.includes(reference) &&
        !opened.has(reference) &&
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

  private candidate(): MergeFollowup | undefined {
    const opened = this.openedCandidate();

    if (opened) return opened;

    return this.claimed().find(({ event, others }) => {
      const closes = this.closes.get(event.id);

      return closes && others.some((value) => !closes.includes(value));
    })?.event;
  }

  private openedCandidate(): MergeFollowup | undefined {
    const record = this.host.record();
    const coordination = this.host.coordination();
    const claim = coordination?.snapshot.ownClaim;

    if (
      !record ||
      !coordination ||
      !claim ||
      coordination.snapshot.error ||
      !this.host.canRelease()
    )
      return;

    const observed =
      this.pending?.conversation === record.id &&
      this.pending.claim === claim.id
        ? this.pending.requests
        : [];

    const events = coordination.events.mergeEvents(record.id);
    const current = coordination.observedPullRequest(claim.owner.project);

    for (const url of coordination.work.opened(claim)) {
      const reference = claimReference(url, claim.owner.project);

      const matches = (request: PullRequest) =>
        claimReference(request.url, claim.owner.project) === reference;

      const pullRequest =
        (current && matches(current) ? current : undefined) ??
        observed.find(matches) ??
        events.find((event) => matches(event.pullRequest))?.pullRequest;

      if (!pullRequest || pullRequest.state === 'OPEN') continue;

      const id = mergeEventId(claim.owner.project, pullRequest);

      const receipt =
        pullRequest.state === 'MERGED' ? id : `${id}/closed/${claim.id}`;

      if (this.releaseAttempts.has(receipt)) continue;

      const references = coordination.work.finishing(claim, url);

      if (!references?.length) continue;

      return {
        id: receipt,
        pullRequest,
        release: {
          claim: claim.id,
          references,
          only:
            pullRequest.state === 'CLOSED' ||
            !!record.mergeTurns?.includes(receipt) ||
            claim.references.length === references.length,
        },
      };
    }
  }

  private readStatus(): void {
    const read = this.status;
    const record = this.host.record();
    const coordination = this.host.coordination();
    const claim = coordination?.snapshot.ownClaim;

    if (
      !read ||
      !record ||
      !coordination ||
      !claim ||
      this.statusRead ||
      this.timer
    )
      return;

    const urls = coordination.work.opened(claim);

    if (!urls.length) return;

    const controller = new AbortController();
    this.statusRead = controller;

    const current = () =>
      !controller.signal.aborted &&
      this.host.record() === record &&
      coordination.snapshot.ownClaim?.id === claim.id;

    void (async () => {
      const requests: PullRequest[] = [];

      for (const url of urls) {
        if (!current()) return;

        const reference = claimReference(url, claim.owner.project);

        const held = () =>
          coordination.work
            .opened(coordination.snapshot.ownClaim)
            .includes(url);

        const observed = coordination.observedPullRequest(claim.owner.project);

        if (
          !held() ||
          (observed &&
            claimReference(observed.url, claim.owner.project) === reference)
        )
          continue;

        try {
          const request = await read(url, controller.signal);

          if (
            current() &&
            held() &&
            claimReference(request.url, claim.owner.project) === reference
          )
            requests.push(request);
        } catch (error) {
          if (current())
            this.host.notice(`Could not check ${url}: ${errorMessage(error)}`);
        }
      }

      if (current())
        this.pending = { conversation: record.id, claim: claim.id, requests };
    })().finally(() => {
      this.statusRead = undefined;

      if (controller.signal.aborted) return;

      this.timer = setTimeout(() => {
        this.timer = undefined;
        this.releaseAttempts.clear();
        this.observe();
      }, 60_000);

      this.timer.unref();

      if (current() && this.ready()) this.host.changed();
    });
  }

  ready(): boolean {
    return !!this.candidate();
  }

  /** starts the closing-issue reads, and wakes delivery for a ready merge. */
  observe(): void {
    this.readClosing();
    this.readStatus();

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

    if (event.release) this.releaseAttempts.add(event.id);

    if (!record.mergeTurns?.includes(event.id))
      (record.mergeTurns ??= []).push(event.id);

    await this.host.run(event);

    return true;
  }

  /** the user's next prompt or another conversation reads declined merges again; a ready one waits for that prompt's wake. */
  resume(): void {
    this.declined.clear();
    this.releaseAttempts.clear();
    this.readClosing();
  }
}
