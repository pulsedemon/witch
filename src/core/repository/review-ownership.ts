import {
  beforeDeadline,
  stopDeadline,
  stopOptions,
} from '../../agents/shutdown.js';
import { errorMessage } from '../../errors.js';
import { ownEntries } from '../../persistence/claim-ledger.js';
import { interruptibleRead } from '../review/review-files.js';
import { runCommand } from './command.js';
import { taskReference } from '../coordination/coordination-state.js';
import type {
  ClaimInput,
  ClaimOwner,
  CoordinationSnapshot,
  TaskClaim,
} from '../coordination/coordination-state.js';
import { recordTaskAssignment } from '../coordination/github-assignment.js';
import type { assignGitHubTask } from '../coordination/github-assignment.js';
import type { Verify } from '../../persistence/coordination.js';
import type { SessionCoordination } from '../coordination/coordination.js';
import { confirmed } from './repository.js';
import type { Repository } from './repository.js';
import type { PullRequest } from './pull-requests.js';

interface ReviewScope {
  owner: ClaimOwner;
  cwd: string;
  repository?: Repository;
}

interface ReviewOwnershipPort {
  observed(): boolean;

  context(project?: string): Promise<{ snapshot: CoordinationSnapshot }>;

  claims(): Promise<TaskClaim[]>;

  scope(
    cwd: string,
    signal: AbortSignal,
    track: (read: Promise<unknown>) => void,
  ): Promise<{ project: string }>;

  current(): ReviewScope;

  released?(reference: string): boolean;

  claim(
    owner: ClaimOwner,
    input: ClaimInput,
    deadline: number,
    verify: Verify,
  ): Promise<TaskClaim>;

  assign: typeof assignGitHubTask;
  record(
    id: string,
    references: string[],
    deadline: number,
  ): Promise<TaskClaim | undefined>;
}

/** what a Witch-started pull request turn was admitted for. */
export interface PullRequestBinding {
  owner: string;
  claim: string;
  pullRequest: PullRequest;
}

/** what a lost binding's notice says when no check named the condition. */
export const unbound =
  "its pull request no longer holds this checkout's branch or task";

const unclaimed =
  "this conversation has no active claim in this checkout's project";

const active = (
  claim: TaskClaim | undefined,
  { owner }: ReviewScope,
): claim is TaskClaim =>
  !!claim &&
  !claim.suggestion &&
  claim.owner.conversation === owner.conversation &&
  claim.owner.project === owner.project;

const reprojected =
  "this checkout's project differs from the one the check started with";

/**
 * whose already-bound review a check is for. such a check takes a read a moved commit dropped as confirming the pull
 * request, and a repair's also holds the pull request to its base, which the repair's own guard hears of a tick later.
 */
export type Bound = 'feedback' | 'repair';

/**
 * which condition of the current view fails a binding checked from `scope`, or nothing when it holds. the reasons reach
 * the agent as Witch's own text, so they quote no branch name, URL or `gh` output.
 */
function mismatch(
  { owner, repository }: ReviewScope,
  scope: ReviewScope,
  pr: PullRequest,
  bound?: Bound,
): string | undefined {
  if (pr.state !== 'OPEN') return 'its pull request is no longer open';

  if (owner.conversation !== scope.owner.conversation)
    return 'the conversation changed during the check';

  if (owner.project !== scope.owner.project)
    return "the conversation's project changed during the check";

  if (!repository) return "the checkout's status could not be read";

  // the checkout can be back on the bound branch by now, so this names what the status last read
  if (repository.branch !== pr.branch)
    return "the repository status shows another branch than its pull request's";

  const cached = confirmed(repository, !!bound);

  if (!cached) {
    // a failed checks or base tip read can sit beside a read a moved commit dropped, which a check that needs a kept one reaches
    if (repository.pullRequestFailure !== undefined)
      return 'this checkout has no confirmed pull request and its last refresh reported an error';

    if (repository.pullRequestAbsent)
      return 'the repository status shows no pull request for its branch';

    // in flight, discarded for a project or config change, failed while `gh` had no answer, or dropped for a moved commit when the check needs a kept read
    return 'the repository status has no confirmed pull request for its branch';
  }

  if (cached.url !== pr.url)
    return 'the repository status shows another pull request for its branch';

  if (repository.pullRequestProject !== scope.owner.project)
    return 'its pull request was read under another project';

  if (cached.state !== 'OPEN') return 'its pull request is no longer open';

  if (bound === 'repair' && cached.base !== pr.base)
    return "its pull request's base changed";
}

/**
 * a missing repository or pull request read, or a coordination error, leaves the binding in place. `bound` is whether
 * the binding's review waits or is followed, so a read a moved commit dropped counts as its pull request's.
 */
export function bindingChanged(
  binding: PullRequestBinding,
  conversation: string | undefined,
  repository: Repository | undefined,
  coordination: SessionCoordination | undefined,
  bound = false,
): boolean {
  const scope = coordination?.snapshot;
  const read = confirmed(repository, bound);

  return (
    conversation !== binding.owner ||
    (!!repository &&
      (repository.branch !== binding.pullRequest.branch ||
        (!!read &&
          (read.url !== binding.pullRequest.url || read.state !== 'OPEN')))) ||
    (!!scope &&
      coordination.reviews.observed &&
      !scope.error &&
      (scope.ownClaim?.id !== binding.claim ||
        (!!scope.ownClaim &&
          (scope.ownClaim.owner.project !==
            coordination.reviews.owner.project ||
            !scope.ownClaim.references.includes(
              taskReference(
                binding.pullRequest.url,
                scope.ownClaim.owner.project,
              ),
            )))))
  );
}

/**
 * posts why an automatic turn stopped and interrupts it, posting an interrupt failure too. runtimes word an interrupt
 * as the user declining the running tool call, so the owner's next user-started turn learns Witch stopped it.
 */
export function revoke(
  host: {
    notice(text: string): void;

    retain(id: string, context: readonly string[]): void;

    interrupt(): Promise<void>;
  },
  { owner, pullRequest }: Pick<PullRequestBinding, 'owner' | 'pullRequest'>,
  text: string,
): void {
  host.notice(text);

  host.retain(owner, [
    `Witch, not the user, ended an automatic run for pull request ${pullRequest.url}: ${text} A tool call a runtime reported as declined by the user at that point was stopped by Witch.`,
  ]);

  void host
    .interrupt()
    .catch((error: unknown) => host.notice(errorMessage(error)));
}

export class ReviewOwnership {
  constructor(private readonly port: ReviewOwnershipPort) {}

  get observed(): boolean {
    return this.port.observed();
  }

  get owner(): ClaimOwner {
    return this.port.current().owner;
  }

  private matches(scope: ReviewScope, pr: PullRequest): boolean {
    return !mismatch(this.port.current(), scope, pr);
  }

  /** preflight reads the current claim, or why the checkout has none to read, without leaving other turns or shutdown waiting for a shared refresh. */
  private async preflightClaim(scope: ReviewScope, signal: AbortSignal) {
    let git: Promise<unknown> | undefined;

    try {
      const { project } = await interruptibleRead(
        () =>
          this.port.scope(scope.cwd, signal, (read) => {
            git = read;
          }),
        signal,
      );

      signal.throwIfAborted();

      if (project !== scope.owner.project) return reprojected;

      return ownEntries(
        await interruptibleRead(() => this.port.claims(), signal),
        scope.owner.conversation,
      ).active;
    } catch (error) {
      if (signal.aborted && git)
        await beforeDeadline(git, stopDeadline(stopOptions(signal)?.deadline));

      throw error;
    }
  }

  /** the binding's scope and claim, or which condition failed. */
  private async inspect(
    pr: PullRequest,
    project?: string,
    signal?: AbortSignal,
    bound?: Bound,
  ) {
    let scope = this.port.current();
    let claim: TaskClaim | undefined;

    if (signal) {
      const read = await this.preflightClaim(scope, signal);

      if (read === reprojected) return reprojected;

      claim = read;
    } else {
      const { snapshot } = await this.port.context(project);

      if (snapshot.error) throw new Error(snapshot.error);

      scope = this.port.current();
      claim = snapshot.ownClaim;
    }

    if (!active(claim, scope)) return unclaimed;

    const changed = mismatch(this.port.current(), scope, pr, bound);

    if (changed) return changed;

    const { stdout } = await runCommand(
      'git',
      ['symbolic-ref', '--quiet', 'HEAD'],
      { cwd: scope.cwd, timeout: 10_000, signal },
    );

    if (stdout.trim() !== `refs/heads/${pr.branch}`)
      return "the checkout is on another branch than its pull request's";

    return mismatch(this.port.current(), scope, pr, bound) ?? { scope, claim };
  }

  /** which condition of the status as it stands fails a bound review's pull request, or nothing while it confirms it. reads nothing. */
  unconfirmed(pr: PullRequest, bound: Bound): string | undefined {
    const scope = this.port.current();

    return mismatch(scope, scope, pr, bound);
  }

  /** `project` is the one the caller's turn just read, which saves reading it again. `report` gets the condition that failed. */
  async owns(
    id: string,
    pr: PullRequest,
    project?: string,
    signal?: AbortSignal,
    report?: (reason: string) => void,
    bound?: Bound,
  ): Promise<boolean> {
    const found = await this.inspect(pr, project, signal, bound);
    let reason: string | undefined;

    if (typeof found === 'string') reason = found;
    else if (found.claim.id !== id)
      reason = "another claim replaced the review's own";
    else if (
      !found.claim.references.includes(
        taskReference(pr.url, found.scope.owner.project),
      )
    )
      reason = 'its claim no longer holds its pull request';

    if (reason) report?.(reason);

    return !reason;
  }

  /** why a review bound to a repair or feedback batch can't run or continue, a failed check included, or nothing while the binding holds. */
  async lost(
    binding: PullRequestBinding,
    bound: Bound,
    conversation: string,
    signal: AbortSignal,
  ): Promise<string | undefined> {
    if (binding.owner !== conversation)
      return 'it was requested in another conversation';

    let reason = unbound;

    try {
      const owned = await this.owns(
        binding.claim,
        binding.pullRequest,
        undefined,
        signal,
        (why) => (reason = why),
        bound,
      );

      return owned ? undefined : reason;
    } catch (error) {
      if (
        signal.aborted &&
        error !== signal.reason &&
        !(error instanceof Error && error.cause === signal.reason)
      )
        throw error;

      return `its ownership check failed: ${errorMessage(error)}`;
    }
  }

  async bind(
    pr: PullRequest,
    closingIssues: readonly string[],
  ): Promise<{ claim: TaskClaim; warning?: string } | undefined> {
    const found = await this.inspect(pr);

    if (typeof found === 'string') return;

    const { scope, claim } = found;
    const reference = taskReference(pr.url, scope.owner.project);

    if (claim.references.includes(reference)) return { claim };

    if (this.port.released?.(reference)) return;

    const alias = closingIssues.find((url) =>
      claim.references.includes(taskReference(url, scope.owner.project)),
    );

    if (!alias) return;

    const deadline = Date.now() + 30_000;

    const bound = await this.port.claim(
      scope.owner,
      {
        reference: pr.url,
        aliases: [alias],
        summary: claim.summary,
      },
      deadline,
      async (ledger) => {
        if (
          !this.matches(scope, pr) ||
          this.port.released?.(reference) ||
          !ledger.claims.some(
            (current) =>
              current.id === claim.id &&
              current.summary === claim.summary &&
              !current.suggestion &&
              current.owner.conversation === scope.owner.conversation &&
              current.owner.project === scope.owner.project,
          )
        )
          throw new Error(
            'Pull request ownership changed before review admission.',
          );
      },
    );

    await this.port.context(scope.owner.project);

    if (!this.matches(scope, pr)) return;

    return recordTaskAssignment(
      bound,
      scope.cwd,
      deadline,
      this.port.assign,
      this.port.record,
    );
  }
}
