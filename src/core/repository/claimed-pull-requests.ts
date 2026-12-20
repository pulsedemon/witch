import { errorMessage } from '../../errors.js';
import { githubReference } from '../coordination/coordination-state.js';
import type { TaskClaim } from '../coordination/coordination-state.js';
import { observeReviews, open } from '../review/feedback-receipts.js';
import type { FeedbackState } from '../review/feedback-receipts.js';
import { readGitHubReviews } from '../review/github-reviews.js';
import type { GitHubReviews } from '../review/github-reviews.js';
import type { Coordinator } from '../coordinator.js';
import { runCommand } from './command.js';
import { checkLabel } from './pr-repair.js';
import type { PullRequest } from './pull-requests.js';
import type { RepositoryWatch } from './repository.js';

export interface ClaimedHost {
  claim(): TaskClaim | undefined;

  /** the checked-out branch and the pull request the repository watch confirmed for it. */
  checkout(): { branch?: string; url?: string };

  saved(url: string): FeedbackState | undefined;

  notice(text: string): void;
}

export interface ClaimedReaders {
  pullRequest(url: string, signal: AbortSignal): Promise<PullRequest>;

  reviews(pr: PullRequest, signal: AbortSignal): Promise<GitHubReviews>;

  /** the checkout's base repository as gh names it, `owner/name`. */
  repository(signal: AbortSignal): Promise<string>;
}

interface Event {
  id: string;
  text: string;
}

interface Watched {
  pullRequest: PullRequest;
  repairs: Event[];
  feedback: Event[];
  /** each reported event's notice key, kept while reads still show the event. */
  noticed: Map<string, string>;
}

/** how long a pull request read stands before the next, as for the repository watch's followed pull requests. */
const reread = 90_000;

/** gh's answer for a number that is an issue or nothing at all. */
const notPullRequest = (error: unknown) =>
  /Could not resolve to a PullRequest|no pull requests found/.test(
    `${String((error as { stderr?: unknown }).stderr ?? '')}\n${errorMessage(error)}`,
  );

const short = (commit: string) => commit.slice(0, 7);
const describe = (events: Event[]) => events.map(({ text }) => text).join('; ');

function feedbackEvents(
  saved: FeedbackState | undefined,
  source: GitHubReviews,
): Event[] {
  const state = observeReviews(saved, source);

  const unhandled = state.items.filter(
    (item) =>
      open(item) && (item.status === 'pending' || item.status === 'blocked'),
  );

  if (!unhandled.length) return [];

  // a batch that isn't verifying waits for the user's next prompt on that branch to retry it
  const retry = state.batch && !state.batch.verifying;

  return [
    {
      id: JSON.stringify([
        'feedback',
        ...unhandled.map(({ id, version }) => `${id}@${version}`).sort(),
      ]),
      text: `${unhandled.length} unhandled review ${unhandled.length === 1 ? 'finding' : 'findings'}${retry ? ', waiting for a retry on its branch' : ''}`,
    },
  ];
}

function repairEvents(pr: PullRequest): Event[] {
  return [
    ...(pr.mergeable === 'CONFLICTING'
      ? [{ id: 'conflict', text: `a conflict with ${pr.base}` }]
      : []),
    ...(pr.failed ?? []).map((check) => ({
      id: JSON.stringify(['check', check.name, !!check.status, check.workflow]),
      text: `failed check ${checkLabel(check)}`,
    })),
  ];
}

/**
 * reports review feedback, failed checks and conflicts on the claim's open pull requests in this checkout's repository
 * whose branch isn't checked out. their handlers act only on the checked-out branch, so this only tells the user and
 * the agent; nothing it reads is saved.
 */
export class ClaimedPullRequests {
  private readonly watched = new Map<string, Watched>();
  /** references whose number is an issue, read once per claim membership. */
  private readonly issues = new Set<string>();
  private readonly failures = new Map<string, string>();
  private membership = '';
  private generation = 0;
  private abort = new AbortController();
  private timer?: NodeJS.Timeout;
  private running = false;
  private requested = false;
  private closed = false;

  constructor(
    private readonly host: ClaimedHost,
    private readonly readers: ClaimedReaders,
  ) {}

  /** reads again for a new claim membership, dropping everything read for the old one, or when `checkout` changed. */
  update(checkout = false): void {
    if (this.closed) return;

    const claim = this.host.claim();

    const membership = JSON.stringify(
      claim && !claim.suggestion
        ? [claim.id, [...claim.references].sort()]
        : [],
    );

    if (membership !== this.membership) {
      this.membership = membership;
      this.generation++;
      this.abort.abort();
      this.abort = new AbortController();
      this.issues.clear();
      this.failures.clear();

      for (const url of [...this.watched.keys()])
        if (!this.urls().includes(url)) this.watched.delete(url);
    } else if (!checkout) return;

    this.refresh();
  }

  private refresh(): void {
    if (this.closed) return;

    this.requested = true;
    clearTimeout(this.timer);
    this.timer = undefined;

    if (!this.running) void this.poll();
  }

  /** one line per watched pull request with events, for turn context. */
  context(): string[] {
    return [...this.visible()].map(
      ({ pullRequest: { number, url, commit, branch }, repairs, feedback }) =>
        `Your claimed pull request #${number} (${url}) at ${short(commit)} has ${describe([...repairs, ...feedback])}. Its branch ${branch} isn't checked out here, so Witch's feedback and repair handling doesn't act on it until it is.`,
    );
  }

  close(): void {
    this.closed = true;
    this.generation++;
    this.abort.abort();
    clearTimeout(this.timer);
  }

  private *visible() {
    const { branch, url } = this.host.checkout();
    const urls = this.urls();

    for (const watched of this.watched.values())
      if (
        (watched.repairs.length || watched.feedback.length) &&
        urls.includes(watched.pullRequest.url) &&
        watched.pullRequest.url !== url &&
        // the existing watches own the checked-out branch's pull request, even before their read confirms it
        watched.pullRequest.branch !== branch
      )
        yield watched;
  }

  /** the claim's GitHub references as pull request URLs, before the repository filter. */
  private urls(): string[] {
    const claim = this.host.claim();

    if (!claim || claim.suggestion) return [];

    return claim.references.flatMap((reference) => {
      const github = githubReference(reference);

      return github
        ? [`https://github.com/${github.repository}/pull/${github.number}`]
        : [];
    });
  }

  private async poll(): Promise<void> {
    this.running = true;
    this.requested = false;
    const generation = this.generation;
    const { signal } = this.abort;
    const current = () => !this.closed && this.generation === generation;

    try {
      const urls = this.urls();

      if (!urls.length) return;

      const repository = (await this.readers.repository(signal)).toLowerCase();
      const { branch, url: checkedOut } = this.host.checkout();

      for (const url of urls) {
        if (!current()) return;

        if (
          url === checkedOut ||
          this.issues.has(url) ||
          !url.toLowerCase().startsWith(`https://github.com/${repository}/`)
        )
          continue;

        await this.read(url, branch, signal, current);
      }
    } catch (error) {
      if (current())
        this.fail(
          '',
          `Witch couldn't read this checkout's repository to report your claimed pull requests: ${errorMessage(error)}`,
        );
    } finally {
      this.running = false;

      if (!this.closed) {
        if (this.requested) void this.poll();
        else {
          this.timer = setTimeout(() => this.refresh(), reread);
          this.timer.unref();
        }
      }
    }
  }

  private async read(
    url: string,
    branch: string | undefined,
    signal: AbortSignal,
    current: () => boolean,
  ): Promise<void> {
    let pullRequest: PullRequest;

    try {
      pullRequest = await this.readers.pullRequest(url, signal);
    } catch (error) {
      if (!current()) return;

      if (notPullRequest(error)) {
        this.issues.add(url);
        this.watched.delete(url);
      } else
        this.fail(url, `Witch couldn't read ${url}: ${errorMessage(error)}`);

      return;
    }

    if (!current()) return;

    this.failures.delete(url);

    if (pullRequest.state !== 'OPEN' || pullRequest.branch === branch) {
      this.watched.delete(url);

      return;
    }

    const previous = this.watched.get(url);
    let feedback: Event[] | undefined;

    try {
      const source = await this.readers.reviews(pullRequest, signal);

      if (!current()) return;

      if (
        source.pullRequest.url === url &&
        source.pullRequest.state === 'OPEN' &&
        source.pullRequest.commit === pullRequest.commit
      )
        feedback = feedbackEvents(this.host.saved(url), source);
    } catch {
      if (!current()) return;
    }

    // reviews that didn't match this read keep the last feedback at the same head, and keep its notices
    feedback ??=
      previous?.pullRequest.commit === pullRequest.commit
        ? previous.feedback
        : [];

    const repairs = repairEvents(pullRequest);
    const events = [...repairs, ...feedback];
    const noticed = previous?.noticed ?? new Map<string, string>();
    const ids = new Set(events.map(({ id }) => id));

    for (const id of [...noticed.keys()]) if (!ids.has(id)) noticed.delete(id);

    const key = (id: string) =>
      JSON.stringify([url, pullRequest.commit, pullRequest.base, id]);

    const fresh = events.some(({ id }) => noticed.get(id) !== key(id));

    for (const { id } of events) noticed.set(id, key(id));

    this.watched.set(url, { pullRequest, repairs, feedback, noticed });

    if (fresh)
      this.host.notice(
        `Claimed pull request #${pullRequest.number} at ${short(pullRequest.commit)} has ${describe(events)}. Its branch ${pullRequest.branch} isn't checked out, so Witch handles it only once it is.`,
      );
  }

  private fail(url: string, text: string): void {
    if (this.failures.get(url) === text) return;

    this.failures.set(url, text);
    this.host.notice(text);
  }
}

/** the base repository gh resolves for `cwd`, which a bare pull request number refers to. */
export const readBaseRepository = async (cwd: string, signal: AbortSignal) =>
  (
    await runCommand(
      'gh',
      ['repo', 'view', '--json', 'nameWithOwner', '--jq', '.nameWithOwner'],
      { cwd, timeout: 30_000, signal },
    )
  ).stdout.trim();

export function watchClaimed(
  repository: Pick<
    RepositoryWatch,
    'snapshot' | 'subscribe' | 'readPullRequestByUrl'
  >,
  coordinator: Pick<
    Coordinator,
    'snapshot' | 'subscribe' | 'coordination' | 'feedback' | 'notice'
  >,
  cwd: string,
  readers: Partial<ClaimedReaders> = {},
): () => void {
  const checkout = () => {
    const status = repository.snapshot;

    return {
      branch: status?.branch,
      url:
        status?.branch === status?.pullRequest?.branch
          ? status?.pullRequest?.url
          : undefined,
    };
  };

  const watch = new ClaimedPullRequests(
    {
      claim: () => coordinator.coordination?.snapshot.ownClaim,
      checkout,
      saved: (url) => coordinator.feedback.saved(url),
      notice: (text) => {
        if (
          coordinator.snapshot.conversation &&
          coordinator.snapshot.phase !== 'closing'
        )
          coordinator.notice(text);
      },
    },
    {
      pullRequest: (url, signal) =>
        repository.readPullRequestByUrl(url, signal),
      reviews: (pr, signal) => readGitHubReviews(pr, cwd, signal),
      repository: (signal) => readBaseRepository(cwd, signal),
      ...readers,
    },
  );

  let seen = '';
  let conversation: string | undefined;

  const changed = () => {
    const key = JSON.stringify(checkout());
    const next = coordinator.snapshot.conversation?.id;
    const moved = key !== seen || next !== conversation;
    seen = key;
    conversation = next;
    watch.update(moved);
  };

  coordinator.feedback.claimed = watch;

  const stops = [
    repository.subscribe(changed),
    coordinator.subscribe(changed),
    ...(coordinator.coordination
      ? [coordinator.coordination.subscribe(changed)]
      : []),
  ];

  changed();

  return () => {
    for (const stop of stops) stop();

    if (coordinator.feedback.claimed === watch)
      coordinator.feedback.claimed = undefined;

    watch.close();
  };
}
