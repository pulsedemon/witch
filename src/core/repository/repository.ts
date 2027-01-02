import { execFile } from 'node:child_process';
import { realpathSync, watch, type FSWatcher } from 'node:fs';
import { stat, type FileHandle } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import type { Writable } from 'node:stream';
import { promisify } from 'node:util';
import { z } from 'zod';
import { errorMessage, failureText } from '../../errors.js';
import { within } from '../../paths.js';
import {
  checksExpected,
  parsePullRequest,
  pullRequestIdentity,
  readBaseTip,
  readOnBase,
  type PullRequest,
} from './pull-requests.js';
import { UpstreamObservations } from './upstream-observation.js';

const execute = promisify(execFile);

export interface Repository {
  /** `HEAD` when detached. */
  branch: string;
  commit?: string;
  upstream?: string;
  ahead: number;
  behind: number;
  staged: number;
  modified: number;
  conflicts: number;
  /** entries, so a wholly untracked directory counts once. */
  untracked: number;
  pullRequest?: PullRequest;
  /** the branch's last read answered that it has no pull request, or `HEAD` is detached. unset while a read is pending or failed. */
  pullRequestAbsent?: true;
  pullRequestProject?: string;
  /**
   * what the branch's last read answered when a commit that moved during it took the answer out of `pullRequest`. it
   * still names the pull request, its state, base and the head GitHub reported; its checks and mergeability admit nothing.
   */
  pullRequestDropped?: PullRequest;
  /** why the branch's last pull request read, or its checks or base tip read, failed unexpectedly; unset once they work or while `gh` has no answer. */
  pullRequestFailure?: string;
  upstreamObservationFailure?: string;
  /** the branch's pull request as last read conflicting, with its base's tip when that read looked it up. */
  conflict?: Conflict;
  /** open pull requests of branches this checkout left, newest first, and a merged one until its cleanup settles. */
  followed?: PullRequest[];
  /** the project `followed` was read in. */
  followedProject?: string;
  /**
   * why the last read for a pull request this checkout left failed unexpectedly: its number or branch with the reason,
   * `previous branch` for the branch checked out before startup, or a failed project read's own reason.
   */
  followedFailure?: string;
}

export interface Conflict {
  pullRequest: PullRequest;
  baseTip?: string;
}

/** a read dropped after the commit moved can still identify a pull request already being tracked. */
export const confirmed = (
  repository: Repository | undefined,
  bound: boolean,
): PullRequest | undefined =>
  repository?.pullRequest ??
  (bound ? repository?.pullRequestDropped : undefined);

/** a cached conflict or an inconclusive branch read keeps the followed PR out of view. */
export function pullRequestForStatus(
  repository?: Repository,
  project?: string,
  bound = false,
): PullRequest | undefined {
  if (!repository) return;

  const read = confirmed(repository, bound);

  if (read)
    return project === undefined || repository.pullRequestProject === project
      ? read
      : undefined;

  if (
    repository.pullRequestAbsent &&
    !repository.conflict &&
    (project === undefined || repository.followedProject === project)
  )
    return repository.followed?.[0];
}

/**
 * avoid optional locks that contend with the user's Git commands. fsmonitor stays off: a repository's
 * configured command would run, and the builtin daemon's cookie files would wake the watch on every read.
 */
export const statusArgs = [
  '-c',
  'core.fsmonitor=false',
  '--no-optional-locks',
  'status',
  '--porcelain=v2',
  '--branch',
] as const;

/** a status read's environment: the repository's own filters blanked, and no lazy fetch or transport. */
export async function statusEnv(
  run: Run,
  cwd: string,
): Promise<NodeJS.ProcessEnv> {
  return (await statusSettings(run, cwd)).env;
}

export function configEnv(from = process.env): NodeJS.ProcessEnv {
  const env = { ...from };
  // GIT_CONFIG redirects git config alone, hiding settings other Git commands use.
  delete env.GIT_CONFIG;

  return env;
}

/** Git's own options that can take their value as the next argument, so that value isn't the subcommand. */
const valueOptions = new Set([
  '-C',
  '-c',
  '--attr-source',
  '--config-env',
  '--git-dir',
  '--namespace',
  '--shallow-file',
  '--work-tree',
]);

/** `env` for running Git with `args`: a git config run loses GIT_CONFIG, and the hooks other commands run keep it. */
export function gitEnv(args: string[], env: NodeJS.ProcessEnv) {
  let i = 0;

  while (args[i]?.startsWith('-')) i += valueOptions.has(args[i]!) ? 2 : 1;

  return args[i] === 'config' ? configEnv(env) : env;
}

/** without a local clean filter, a working copy that matches the index after filtering can look modified. */
export async function statusSettings(run: Run, cwd: string) {
  const env = configEnv();
  const filtersDisabled = await disableLocalFilters(run, cwd, env);
  env.GIT_NO_LAZY_FETCH = '1';
  // older Git ignores GIT_NO_LAZY_FETCH, so transports stay disabled too
  env.GIT_ALLOW_PROTOCOL = '';

  return { filtersDisabled, env };
}

/**
 * status runs a clean filter on a file whose stat data changed. keep user filters and blank repository drivers.
 * an empty `process` stops `clean` too, and `required` would fail the read.
 * set through the environment, since `-c` splits a name at its `=`. a name Node decoded lossily can't be set, so it throws.
 */
async function disableLocalFilters(
  run: Run,
  cwd: string,
  env: NodeJS.ProcessEnv,
): Promise<boolean> {
  const { stdout } = await run(
    'git',
    ['config', '-z', '--name-only', '--show-scope', '--list'],
    { cwd, timeout: 10_000, env },
  );

  const entries = stdout.split('\0');
  const drivers = new Set<string>();

  for (let index = 0; index + 1 < entries.length; index += 2) {
    const name = /^filter\.(.*)\.(?:clean|process)$/s.exec(
      entries[index + 1]!,
    )?.[1];

    if (name === undefined || !['local', 'worktree'].includes(entries[index]!))
      continue;

    if (name.includes('\uFFFD'))
      throw new Error("a filter driver's name isn't valid UTF-8");

    drivers.add(name);
  }

  if (!drivers.size) return false;

  let count = Number(env.GIT_CONFIG_COUNT) || 0;

  const set = (key: string, value: string) => {
    env[`GIT_CONFIG_KEY_${count}`] = key;
    env[`GIT_CONFIG_VALUE_${count++}`] = value;
  };

  for (const name of drivers) {
    set(`filter.${name}.process`, '');
    set(`filter.${name}.required`, 'false');
  }

  env.GIT_CONFIG_COUNT = String(count);

  return true;
}

/** reads `git status --porcelain=v2 --branch`. */
export function parseStatus(text: string): Repository {
  const repository: Repository = {
    branch: 'HEAD',
    ahead: 0,
    behind: 0,
    staged: 0,
    modified: 0,
    conflicts: 0,
    untracked: 0,
  };

  for (const line of text.split('\n')) {
    const [kind, field, value, other] = line.split(' ');

    if (kind === '#' && field === 'branch.head' && value !== '(detached)')
      repository.branch = value!;
    else if (kind === '#' && field === 'branch.oid' && value !== '(initial)')
      repository.commit = value;
    else if (kind === '#' && field === 'branch.upstream')
      repository.upstream = value;
    else if (kind === '#' && field === 'branch.ab') {
      repository.ahead = Number(value);
      repository.behind = -Number(other);
    } else if (kind === '1' || kind === '2') {
      if (field![0] !== '.') repository.staged++;

      if (field![1] !== '.') repository.modified++;
    } else if (kind === 'u') repository.conflicts++;
    else if (kind === '?') repository.untracked++;
  }

  return repository;
}

export type Run = (
  command: string,
  args: string[],
  options: {
    cwd: string;
    timeout: number;
    env?: NodeJS.ProcessEnv;
    signal?: AbortSignal;
    maxBuffer?: number;
    stdoutEncoding?: BufferEncoding;
    /** let an unguarded command clean up before stopping its process group with SIGKILL. */
    killGraceMs?: number;
    /** what stops the command on abort, timeout or overflow; SIGKILL unless given. */
    killSignal?: NodeJS.Signals;
    /**
     * held by a guard in the command's group, outside Witch's children, until no member lives, even after Witch exits; buffered commands only.
     * the guard is in the group it stops, so `killSignal` must be one it can catch.
     */
    locks?: FileHandle[];
    /** the build guard keeps Git's ref and index locks by holding this pipe open through shutdown. */
    checkout?: {
      input: Writable;
      released?: boolean;
    };
    /** a `NativeStop` here releases the caller at its deadline, even after an earlier stop without one. */
    release?: AbortSignal;
  },
) => Promise<{ stdout: string; stderr?: string }>;

/**
 * `gh` ran and said no, as without a pull request, a network or a login, ran out of time, or isn't installed. execFile
 * rejects with an exit status or no code for those, and with another errno when the spawn itself failed. an answer that
 * can't be parsed has no code either, and isn't one of them.
 */
function unavailable(error: unknown): boolean {
  if (error instanceof SyntaxError || error instanceof z.ZodError) return false;

  const { code } = error as { code?: unknown };

  return typeof code !== 'string' || code === 'ENOENT';
}

/** `gh pr view` found no pull request, which answers a read where any other failure leaves it open. */
const missing = (error: unknown) =>
  /no pull requests found/.test(
    `${String((error as { stderr?: unknown }).stderr ?? '')}\n${errorMessage(error)}`,
  );

/** how long a pull request read stands before the next. */
const reread = 90_000;

/** a pull request as a read found it. */
interface Reading {
  value: PullRequest;
  /** when that read began, which orders it against other reads of the same pull request */
  started: number;
  /** when it was read or its next read was last attempted, which the interval counts from */
  at: number;
  /** why its last read by URL, or the read that found it, failed in a way nobody expects */
  failure?: string;
}

/** a branch waiting for a read by name. */
interface Queued {
  /** when its read last ran */
  at: number;
  /** why that read failed in a way nobody expects */
  failure?: string;
}

/** a reading taken now, with what its read failed at. */
function reading(
  value: PullRequest,
  started: number,
  failures: string[],
): Reading {
  const result: Reading = { value, started, at: Date.now() };

  if (failures.length) result.failure = failures.join('; ');

  return result;
}

/** how soon a change is read, so one save's several writes take one read. */
const debounce = 100;
/**
 * how long a watch goes without a read before it reads anyway, since FSEvents can drop an event under load and a fix
 * for a read Git failed with exit 128, such as `git init` in a parent or a global config edit, sends none.
 */
const fallback = 60_000;

/**
 * the Git status of `cwd` for the status line, with its branch's pull request read in the background every 90
 * seconds, after 10 while GitHub hasn't computed its mergeability, and whenever the head or upstream status changes or
 * `refreshPullRequest` asks. on macOS a change in the work tree or its Git dirs starts a read, at most
 * one per `interval`, and a minute without a read starts one, so a change whose event is lost shows within a minute
 * and one `interval`. elsewhere, or once a watch fails, status is read every `interval`, since Linux's recursive watch
 * loses a file once it is replaced by rename. each read shows until the next; a failed one leaves its field out, and a
 * pull request read that failed for a reason nobody expects says why in `pullRequestFailure`. with a project reader, a
 * read by branch during which the project or the Git config changed is discarded, since `gh` finds the repository
 * through the remotes as they are while it runs. the pull request of a branch the checkout left stays in `followed`, an
 * open one read by its URL every 90 seconds, until it closes, the checkout returns to its branch, `unfollow` drops it or
 * both project reads of one pull request read or round agree on another project. while `gh` has no answer for one, it
 * keeps its last reading.
 */
export class RepositoryWatch {
  snapshot?: Repository;
  private readonly upstream: UpstreamObservations;
  private readonly listeners = new Set<() => void>();
  private readonly timer: ReturnType<typeof setInterval>;
  private readonly interval: number;
  private pullRequest?: {
    branch: string;
    at: number;
    /** when the read began, so a merge recorded while it ran counts as after it */
    started: number;
    /** which of the watcher's reads this was, so a caller can tell one begun after it asked. */
    read: number;
    value?: PullRequest;
    /** the answer a commit that moved during the read took out of `value`. */
    dropped?: PullRequest;
    absent: boolean;
    project?: string;
    failure?: string;
  };
  /** a failed read confirms nothing, so it leaves this. */
  private conflict?: { branch: string; conflict: Conflict };
  /** the branch of the last status read that worked, so a failed read between two branches still counts as leaving. */
  private branch?: string;
  /** the checked-out branch's own pull request as last read, which a later failed or empty read leaves. */
  private kept?: Reading;
  private readonly followed: Reading[] = [];
  /** the order each branch was last left in, which `followed` keeps, newest first. */
  private readonly left = new Map<string, number>();
  private departures = 0;
  /** branches left with no pull request read, or with one that merged or closed. */
  private readonly names = new Map<string, Queued>();
  /** when a status read first showed each branch checked out, which a merge found by name mustn't predate. */
  private readonly seen = new Map<string, number>();
  /** when each URL last left `followed` for good, so a read begun before that can't bring it back. */
  private readonly departed = new Map<string, number>();
  /** the project the last agreeing pair of project reads answered, which everything followed belongs to. */
  private current?: { project?: string };
  /** why the last round's project read failed. */
  private projectFailure?: string;
  /** whether Git answered for the branch checked out before this one. until it does, each status read asks again. */
  private recalled = false;
  private recalling = false;
  private recallFailure?: string;
  private following?: Promise<void>;
  private requested = false;
  private reads = 0;
  private fetching?: Promise<void>;
  private refreshing?: Promise<void>;
  private closed = false;
  /** unset while polling. */
  private watchers?: FSWatcher[];
  private located = false;
  private scheduled?: ReturnType<typeof setTimeout>;
  /** a change arrived during the read in progress. */
  private stale = false;
  private startedAt = -Infinity;

  constructor(
    private readonly cwd: string,
    private readonly run: Run = execute,
    private readonly project?: () => Promise<string>,
    options: { interval?: number } = {},
  ) {
    this.interval = options.interval ?? 5000;
    this.upstream = new UpstreamObservations(cwd, run);

    if (process.platform === 'darwin')
      try {
        // the top level only until Git answers, so a plain directory such as home gets no events from below it
        this.watchers = [this.open(realpathSync(cwd), false)];
      } catch {
        // a missing directory polls
      }

    this.timer = setInterval(() => this.tick(), this.interval);
    this.timer.unref();
    void this.refresh();
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);

    return () => this.listeners.delete(listener);
  };

  upstreamObserved(identity: string): boolean {
    return this.upstream.observed(identity);
  }

  finishUpstreamObservations(): Promise<string[]> {
    return this.upstream.finish();
  }

  close(): void {
    this.closed = true;
    this.upstream.close();
    clearInterval(this.timer);
    clearTimeout(this.scheduled);
    this.unwatch();
  }

  private open(directory: string, recursive: boolean): FSWatcher {
    const watcher = watch(directory, { recursive, persistent: false }, () =>
      this.changed(),
    );

    watcher.on('error', () => this.unwatch());

    return watcher;
  }

  /** leaves the timer polling. */
  private unwatch(): void {
    for (const watcher of this.watchers ?? []) watcher.close();

    this.watchers = undefined;
  }

  private tick(): void {
    this.readFollowed();

    if (!this.watchers || performance.now() - this.startedAt >= fallback) {
      void this.refresh();

      return;
    }

    const branch = this.snapshot?.branch;

    if (branch && this.due(branch)) void this.fetchPullRequest(branch);
  }

  /** when the read behind the pull request last read began. */
  get pullRequestReadAt(): number | undefined {
    return this.pullRequest?.started;
  }

  /** reads the branch's pull request on the next tick, or on the first after a read in progress. */
  refreshPullRequest(): void {
    this.requested = true;
  }

  /** an admission needs a read started after its request, including when an older read is still running. */
  async readPullRequest(): Promise<void> {
    const asked = this.reads;
    await this.refreshing;
    await this.refresh();
    await this.fetching;
    const branch = this.snapshot?.branch;

    if (this.closed || !branch || branch === 'HEAD') return;

    const known = this.pullRequest;

    // the status read above already started one, and a second could fail over its answer. a refresh asked for during
    // the query is still owed
    const settled =
      known &&
      !this.requested &&
      known.read > asked &&
      known.branch === branch &&
      (known.value || known.absent);

    if (!settled) await this.fetchPullRequest(branch);

    await this.refreshing;
    await this.refresh();
  }

  private due(branch: string): boolean {
    const known = this.pullRequest;

    if (this.closed || branch === 'HEAD' || this.fetching) return false;

    if (this.requested || known?.branch !== branch) return true;

    const wait = known.value?.mergeable === 'UNKNOWN' ? 10_000 : reread;

    return Date.now() - known.at >= wait;
  }

  /** reads soon after a change, but no sooner than `interval` after the previous read started. */
  private changed(): void {
    if (this.refreshing) {
      this.stale = true;

      return;
    }

    if (this.scheduled) return;

    this.scheduled = setTimeout(
      () => {
        this.scheduled = undefined;
        void this.refresh();
      },
      Math.max(debounce, this.startedAt + this.interval - performance.now()),
    );

    this.scheduled.unref();
  }

  /** widens the watch to the work tree and the Git dirs outside it, all of which `git status` reads. */
  private async locate(): Promise<void> {
    this.located = true;
    let paths: string[];

    try {
      const { stdout } = await this.run(
        'git',
        [
          'rev-parse',
          '--path-format=absolute',
          '--show-toplevel',
          '--git-dir',
          '--git-common-dir',
        ],
        { cwd: this.cwd, timeout: 10_000 },
      );

      paths = stdout.split('\n').filter(Boolean);
    } catch {
      // the top-level watch would miss changes below it, so poll instead
      this.unwatch();

      return;
    }

    const previous = this.watchers;

    if (!previous) return;

    const roots: string[] = [];

    for (const path of paths.toSorted((a, b) => a.length - b.length))
      if (!roots.some((root) => within(path, root))) roots.push(path);

    const opened: FSWatcher[] = [];

    try {
      for (const root of roots) opened.push(this.open(root, true));
    } catch {
      for (const watcher of opened) watcher.close();

      this.unwatch();

      return;
    }

    // the new watches open before the old one closes, and a read covers anything between them
    this.watchers = opened;

    for (const watcher of previous) watcher.close();

    this.changed();
  }

  private refresh(confirmingAbsence = false): Promise<void> {
    // a status read can outlast the interval, and a slower, older read would publish over a newer one
    if (this.closed) return Promise.resolve();

    return (this.refreshing ??= this.readStatus(confirmingAbsence));
  }

  private async readStatus(confirmingAbsence: boolean): Promise<void> {
    this.stale = false;
    // this read covers a change still waiting for its own, such as when the minute timer starts it first
    clearTimeout(this.scheduled);
    this.scheduled = undefined;
    this.startedAt = performance.now();
    let repository: Repository | undefined;
    let failure: unknown;

    try {
      const { stdout } = await this.run(
        'git',
        // a submodule's own config could run a filter; merge cleanup's own read still counts dirty submodules
        [...statusArgs, '--ignore-submodules=dirty'],
        {
          cwd: this.cwd,
          timeout: 10_000,
          env: await statusEnv(this.run, this.cwd),
        },
      );

      repository = parseStatus(stdout);
    } catch (error) {
      // unavailable status leaves Git out, including when a partial clone lacks an object
      failure = error;
    }

    try {
      const knownPr = this.pullRequest?.value;

      if (await this.upstream.sample(repository, this.reads + 1, knownPr))
        this.refreshPullRequest();

      await this.upstream.flush();
    } finally {
      this.refreshing = undefined;
    }

    if (this.closed) return;

    const previous = this.snapshot;

    if (
      repository &&
      (!previous ||
        previous.branch !== repository.branch ||
        previous.commit !== repository.commit ||
        previous.upstream !== repository.upstream ||
        previous.ahead !== repository.ahead ||
        previous.behind !== repository.behind)
    )
      this.refreshPullRequest();

    // confirming the same checkout must not retry a failed lookup of the previous branch before the next tick.
    if (repository && (!confirmingAbsence || repository.branch !== this.branch))
      this.arrive(repository.branch);

    const known = this.pullRequest;

    if (repository?.branch === 'HEAD') repository.pullRequestAbsent = true;

    if (repository && known?.branch === repository.branch) {
      repository.pullRequest = known.value;

      if (known.dropped) repository.pullRequestDropped = known.dropped;

      if (known.absent) repository.pullRequestAbsent = true;

      if (known.project !== undefined)
        repository.pullRequestProject = known.project;

      if (known.failure !== undefined)
        repository.pullRequestFailure = known.failure;
    }

    this.publish(repository);

    if (this.watchers) {
      if (repository && !this.located) void this.locate();

      // exit 128 is any Git fatal error, such as outside a repository, and waits for tick's minute read; a timeout or a failed spawn may pass sooner
      if (
        this.stale ||
        (failure !== undefined && (failure as { code?: unknown }).code !== 128)
      )
        this.changed();
    }

    if (repository && this.due(repository.branch))
      void this.fetchPullRequest(repository.branch);

    this.readFollowed();
  }

  private fetchPullRequest(branch: string): Promise<void> {
    return (this.fetching ??= this.fetch(branch));
  }

  private async fetch(branch: string): Promise<void> {
    this.requested = false;
    const started = Date.now();
    const ordinal = ++this.reads;
    const commit = this.snapshot?.commit;
    let value: PullRequest | undefined;
    let dropped: PullRequest | undefined;
    /** the value before a checkout that moved meanwhile drops it */
    let read: PullRequest | undefined;
    let absent = false;
    let project: string | undefined;
    const failures = new Set<string>();

    // the answer's repository comes from the config as it was while gh ran, which can change and change back
    const discard = () => {
      value = undefined;
      absent = false;
      project = undefined;
      failures.clear();
      this.refreshPullRequest();
    };

    // the checks and base tip reads keep their fallbacks when they fail, and say why when nobody expects the failure
    const report = (error: unknown) => {
      if (!unavailable(error)) failures.add(failureText(error));
    };

    try {
      const config = this.project ? await this.configStamp() : '';
      project = await this.project?.();

      // a lone transient project answer at either end discards the read rather than emptying what's followed
      const settle = async () => {
        if (
          (this.project &&
            (project !== (await this.project()) ||
              config !== (await this.configStamp()))) ||
          (absent && this.snapshot?.branch !== branch)
        )
          discard();
        else this.adopt(project);
      };

      const view = await this.view().catch((error: unknown) => {
        if (!unavailable(error)) throw error;

        absent = missing(error);
      });

      if (absent) {
        // gh looked up the current branch, which could have changed before the first config stamp.
        await this.refreshing;
        await this.refresh(true);
        await settle();
      } else if (view) {
        value = await this.withChecks(view, report);
        const conflict = await this.conflicted(branch, value, report);

        const moved = () =>
          this.closed ||
          this.snapshot?.branch !== branch ||
          this.snapshot.commit !== commit;

        await settle();

        if (value && !moved())
          await this.upstream
            .record(value, ordinal, this.snapshot)
            ?.then(settle);

        read = value;

        if (moved()) {
          if (!this.closed && this.snapshot?.branch === branch) dropped = value;

          value = undefined;
          this.refreshPullRequest();
        }

        if (value) this.conflict = conflict;
      }
    } catch (error) {
      value = undefined;
      // the project check after a no-pull-request answer threw, so the absence isn't confirmed
      absent = false;
      failures.add(failureText(error));
    } finally {
      this.fetching = undefined;
    }

    let failure = [...failures].join('; ') || undefined;

    // a read that wasn't discarded adopted its project above with no await since, so it belongs to what's followed
    if (read?.branch === branch) {
      const found = reading(read, started, []);

      // a read by URL taken back on a return to the branch can be newer than this one
      if (this.branch === branch) {
        if (this.kept?.value.url !== read.url || this.kept.started <= started)
          this.kept = found;
      }
      // the checkout left during the read, so this is the read its leaving had none of
      else if (
        read.state !== 'CLOSED' &&
        started > (this.departed.get(read.url) ?? -Infinity)
      ) {
        if (failure !== undefined)
          found.failure = `#${read.number}: ${failure}`;

        this.follow(found);
        this.names.delete(branch);
        failure = undefined;
        this.publish(this.snapshot);
      }
    }

    if (absent && this.conflict?.branch === branch) this.conflict = undefined;

    this.pullRequest = {
      branch,
      at: Date.now(),
      started,
      read: ordinal,
      value,
      dropped,
      absent,
      project,
      failure,
    };

    if (this.snapshot?.branch !== branch) return;

    const repository: Repository = { ...this.snapshot, pullRequest: value };

    if (project === undefined) delete repository.pullRequestProject;
    else repository.pullRequestProject = project;

    if (dropped) repository.pullRequestDropped = dropped;
    else delete repository.pullRequestDropped;

    if (absent) repository.pullRequestAbsent = true;
    else delete repository.pullRequestAbsent;

    if (failure === undefined) delete repository.pullRequestFailure;
    else repository.pullRequestFailure = failure;

    this.publish(repository);
  }

  /** `gh`'s answer for the checked-out branch's pull request, or for a branch name or URL. rejects with `gh`'s own error, or a parse error for an answer that isn't a pull request. */
  private async view(
    selector?: string,
    signal?: AbortSignal,
  ): Promise<PullRequest> {
    const { stdout } = await this.run(
      'gh',
      [
        'pr',
        'view',
        ...(selector === undefined ? [] : [selector]),
        '--json',
        'id,createdAt,headRepository,number,state,statusCheckRollup,url,isCrossRepository,headRefName,headRefOid,baseRefName,mergeable,mergeStateStatus,reviewDecision,isDraft,mergedAt,mergeCommit',
      ],
      { cwd: this.cwd, timeout: 30_000, signal },
    );

    return parsePullRequest(stdout);
  }

  /**
   * the branch `name` pushes to, and the selector that finds its pull request: `owner:branch` when it pushes to a
   * repository other than gh's base, since gh matches a bare name only against branches in the base repository.
   * `repository` names a repository as gh does, the base when given no URL.
   */
  private async head(
    name: string,
    repository: (url?: string) => Promise<string>,
  ): Promise<{ branch: string; selector: string }> {
    const git = async (args: string[]) =>
      (
        await this.run('git', args, { cwd: this.cwd, timeout: 10_000 })
      ).stdout.trim();

    const ref = `refs/heads/${name}`;

    // the pattern also matches the branches below it, as `fix` matches `fix/x`
    const [, remote, push] =
      (
        await git([
          'for-each-ref',
          '--format=%(refname)%00%(push:remotename)%00%(push)',
          ref,
        ])
      )
        .split('\n')
        .map((line) => line.split('\0'))
        .find(([refname]) => refname === ref) ?? [];

    if (!remote) return { branch: name, selector: name };

    // `@{push}` names the remote branch, which differs from `name` under push.default=upstream
    const tracking = `refs/remotes/${remote}/`;

    const branch = push?.startsWith(tracking)
      ? push.slice(tracking.length)
      : name;

    if (remote === '.') return { branch, selector: branch };

    const url = await git(['remote', 'get-url', '--push', '--', remote]);

    // a local path names no repository gh can read
    if (!/^(?!file:)[^/:]+:/.test(url)) return { branch, selector: branch };

    // gh's names are canonical, so a renamed repository or a differently cased owner in the URL still matches
    const pushed = await repository(url);

    return {
      branch,
      selector:
        pushed === (await repository())
          ? branch
          : `${pushed.slice(0, pushed.indexOf('/'))}:${branch}`,
    };
  }

  async readOpenedPullRequest(
    url: string,
    signal: AbortSignal,
  ): Promise<PullRequest> {
    const request = await this.readPullRequestByUrl(url, signal);
    signal.throwIfAborted();

    if (this.upstream.invalidate(request, this.reads + 1))
      this.refreshPullRequest();

    return request;
  }

  readPullRequestByUrl(url: string, signal: AbortSignal): Promise<PullRequest> {
    return this.view(url, signal);
  }

  /** whether `commit` was a tip of `pullRequest`'s base branch on GitHub. */
  onBase(
    pullRequest: Pick<PullRequest, 'url' | 'base'>,
    commit: string,
    signal: AbortSignal,
  ): Promise<boolean> {
    return readOnBase(this.run, this.cwd, pullRequest, commit, signal);
  }

  /** the URLs of the issues the pull request at `url` closes. */
  async closingIssues(url: string): Promise<string[]> {
    const { stdout } = await this.run(
      'gh',
      ['pr', 'view', url, '--json', 'closingIssuesReferences'],
      { cwd: this.cwd, timeout: 30_000 },
    );

    return z
      .object({
        closingIssuesReferences: z.array(z.object({ url: z.string() })),
      })
      .parse(JSON.parse(stdout))
      .closingIssuesReferences.map(({ url }) => url);
  }

  /** an empty rollup reads as pending while the head's workflows will report checks. */
  private async withChecks(
    value: PullRequest,
    report: (error: unknown) => void,
  ): Promise<PullRequest> {
    if (
      value.checks === 'none' &&
      (await checksExpected(this.run, this.cwd, value, report))
    )
      value.checks = 'pending';

    return value;
  }

  /**
   * where `gh` finds the remotes: every config file Git reads, with included ones as Git expands their paths, and `HEAD`
   * for `includeIf.onbranch`. Git replaces a file to change it, so a change undone since still shows. '' when Git fails.
   */
  private async configStamp(): Promise<string> {
    const env = configEnv();

    const git = async (args: string[]) =>
      (await this.run('git', args, { cwd: this.cwd, timeout: 10_000, env }))
        .stdout;

    try {
      const [[top, gitDir, common], includes, ...implicit] = await Promise.all([
        git([
          'rev-parse',
          '--show-toplevel',
          '--absolute-git-dir',
          '--path-format=absolute',
          '--git-common-dir',
        ]).then((stdout) => stdout.split('\n')),
        git([
          'config',
          '--show-origin',
          '-z',
          '--type=path',
          '--get-regexp',
          '^include(if\\..*)?\\.path$',
        ]).catch((error: unknown) => {
          // no includes
          if ((error as { code?: unknown }).code === 1) return '';

          throw error;
        }),
        // Git before 2.42 can't name them, which leaves the repository's own files
        git(['var', 'GIT_CONFIG_SYSTEM']).catch(() => ''),
        git(['var', 'GIT_CONFIG_GLOBAL']).catch(() => ''),
      ]);

      if (!top || !gitDir || !common) return '';

      const files = new Set([
        ...implicit.flatMap((stdout) => stdout.split('\n').filter(Boolean)),
        join(common, 'config'),
        join(gitDir, 'config.worktree'),
        join(gitDir, 'HEAD'),
      ]);

      const entries = includes.split('\0');

      // an origin, then a key and its value on two lines. Git names the repository's own file from the top level
      for (let index = 0; index + 1 < entries.length; index += 2) {
        const origin = /^file:(.+)$/s.exec(entries[index]!)?.[1];
        const target = entries[index + 1]!.split('\n')[1];

        if (origin && target)
          files.add(resolve(dirname(resolve(top, origin)), target));
      }

      const stamps = await Promise.all(
        [...files].map(async (file) => {
          const found = await stat(file, { bigint: true }).catch(() => {});

          return found?.isFile()
            ? `${file}:${found.ino}:${found.size}:${found.mtimeNs}:${found.ctimeNs}`
            : `${file}:-`;
        }),
      );

      return stamps.sort().join('\n');
    } catch {
      return '';
    }
  }

  /**
   * takes the project both reads of one pull request read or round answered. another project empties everything followed
   * first, so nothing read under one project is used under the next, and a lone transient answer empties nothing.
   */
  private adopt(project: string | undefined): void {
    if (this.current && this.current.project !== project) {
      this.followed.length = 0;
      this.names.clear();
      this.left.clear();
      this.departed.clear();
      this.seen.clear();
      this.kept = undefined;

      // status can show the branch before a round notices the change, so its sighting starts now
      if (this.branch && this.branch !== 'HEAD')
        this.seen.set(this.branch, Date.now());
    }

    this.current = { project };
  }

  /** drops a followed pull request, as once its merge is cleaned up. */
  unfollow(url: string, identity?: string): void {
    if (
      identity &&
      this.followed.some(
        ({ value }) =>
          value.url === url && pullRequestIdentity(value) !== identity,
      )
    )
      return;

    this.departed.set(url, Date.now());

    if (this.drop(url)) this.publish(this.snapshot);
  }

  private drop(url: string): boolean {
    const index = this.followed.findIndex(({ value }) => value.url === url);

    if (index >= 0) this.followed.splice(index, 1);

    return index >= 0;
  }

  /**
   * a newer read of a pull request already followed replaces it in place, and an older one is dropped. a new one sorts
   * by when its branch was left, however late its read found it.
   */
  private follow(reading: Reading): void {
    const index = this.followed.findIndex(
      ({ value }) => value.url === reading.value.url,
    );

    if (index < 0) {
      const order = ({ value }: Reading) => this.left.get(value.branch) ?? 0;

      const later = this.followed.filter(
        (entry) => order(entry) > order(reading),
      );

      this.followed.splice(later.length, 0, reading);
    } else if (this.followed[index]!.started <= reading.started)
      this.followed[index] = reading;
  }

  /** follows the pull request of the branch a status read shows the checkout left, and takes back the one it returned to. */
  private arrive(branch: string): void {
    const left = this.branch;
    this.branch = branch;

    if (branch !== 'HEAD' && !this.seen.has(branch))
      this.seen.set(branch, Date.now());

    if (!this.recalled && !this.recalling) void this.recall();

    if (left === undefined || left === branch) return;

    const kept = this.kept;

    const index = this.followed.findIndex(
      ({ value }) => value.branch === branch,
    );

    const [returned] = index < 0 ? [] : this.followed.splice(index, 1);

    // a failure of its read by URL is not the branch's own
    this.kept = returned && {
      value: returned.value,
      started: returned.started,
      at: returned.at,
    };

    this.names.delete(branch);

    if (left === 'HEAD') return;

    this.left.set(left, ++this.departures);

    if (kept && kept.value.state !== 'CLOSED') this.follow(kept);

    // a branch whose pull request closed or merged can have a newer one
    if (kept?.value.state !== 'OPEN') this.queue(left);
  }

  /** `mergedAt` has whole seconds, so the sighting is compared at that precision. */
  private mergedSince(branch: string, { mergedAt }: PullRequest): boolean {
    const seen = this.seen.get(branch);

    return (
      seen !== undefined &&
      mergedAt !== undefined &&
      Date.parse(mergedAt) >= Math.floor(seen / 1000) * 1000
    );
  }

  /** queues a read by name, unless `gh` would take the name for a flag, which Git's own commands refuse to create. */
  private queue(name: string): void {
    if (!name.startsWith('-')) this.names.set(name, { at: -Infinity });
  }

  /** the branch checked out before this one, which a restart on the base would otherwise forget. */
  private async recall(): Promise<void> {
    this.recalling = true;
    let name: string | undefined;
    let failure: string | undefined;

    try {
      const { stdout } = await this.run(
        'git',
        ['rev-parse', '--verify', '--quiet', '--symbolic-full-name', '@{-1}'],
        { cwd: this.cwd, timeout: 10_000 },
      );

      name = /^refs\/heads\/(.+)$/.exec(stdout.trim())?.[1];
      this.recalled = true;
    } catch (error) {
      // with --verify --quiet, Git exits 1 when there is no previous branch. any other failure is asked again
      this.recalled = (error as { code?: unknown }).code === 1;

      if (!this.recalled) failure = `previous branch: ${failureText(error)}`;
    } finally {
      this.recalling = false;
    }

    if (this.closed) return;

    if (failure !== this.recallFailure) {
      this.recallFailure = failure;
      this.publish(this.snapshot);
    }

    // a departure already queued it with a read that may be running
    if (!name || name === this.branch || this.names.has(name)) return;

    this.queue(name);
    this.readFollowed();
  }

  private readFollowed(): void {
    const now = Date.now();

    if (
      this.closed ||
      this.following ||
      ![...this.names.values(), ...this.followed].some(
        ({ at }) => now - at >= reread,
      )
    )
      return;

    this.following = this.round(now).finally(() => {
      this.following = undefined;
    });
  }

  /**
   * reads the pull requests that were due at `now`: a queued branch by name, which follows an open one or one merged
   * since the branch was first seen checked out, and a followed one by URL. the project is read before and after; a round
   * whose reads agree adopts that project before accepting, and one that saw it change accepts nothing. the Git config
   * is read around the names too, and one that changed leaves them queued. a failure stays with the name or pull request
   * whose read it was, so a round changes only those it read.
   */
  private async round(now: number): Promise<void> {
    const named: (() => void)[] = [];
    const accepted: (() => void)[] = [];
    let failure: string | undefined;

    try {
      const due = (at: number) => now - at >= reread;
      // a name queued after the config is read waits for a round that reads it before and after
      const names = [...this.names].filter(([, { at }]) => due(at));
      const fenced = this.project !== undefined && names.length > 0;
      const config = fenced ? await this.configStamp() : '';
      const project = await this.project?.();
      const asked = new Set<string>();
      const repositories = new Map<string, Promise<string>>();

      const repository = (url = '') => {
        let read = repositories.get(url);

        if (!read) {
          read = this.run(
            'gh',
            [
              'repo',
              'view',
              ...(url ? [url] : []),
              '--json',
              'nameWithOwner',
              '--jq',
              '.nameWithOwner',
            ],
            { cwd: this.cwd, timeout: 30_000 },
          ).then(({ stdout }) => stdout.trim());

          repositories.set(url, read);
        }

        return read;
      };

      for (const [name] of names) {
        const last = this.names.get(name);

        // the checkout can return to a branch, or the project change, while an earlier read runs
        if (!last) continue;

        const started = Date.now();
        // its last failure shows until this read answers
        const queued: Queued = { ...last, at: started };
        this.names.set(name, queued);
        asked.add(name);
        // a return to the branch drops the name, and leaving again queues it anew for a later read to answer
        const current = () => this.names.get(name) === queued;
        const failures: string[] = [];

        try {
          const { branch, selector } = await this.head(name, repository);
          const value = await this.view(selector);

          const found =
            value.branch === branch &&
            this.branch !== name &&
            (value.state === 'OPEN'
              ? await this.withChecks(value, (error) => {
                  if (!unavailable(error))
                    failures.push(`${name}: ${failureText(error)}`);
                })
              : value.state === 'MERGED' &&
                this.mergedSince(name, value) &&
                value);

          named.push(() => {
            if (!current()) return;

            this.names.delete(name);

            if (
              found &&
              this.branch !== name &&
              started > (this.departed.get(found.url) ?? -Infinity)
            )
              this.follow(reading(found, started, failures));
          });
        } catch (error) {
          if (missing(error))
            named.push(() => {
              if (current()) this.names.delete(name);
            });
          else if (!unavailable(error))
            queued.failure = `${name}: ${failureText(error)}`;
          else {
            // gh has no answer for any name right now, so those not read yet wait out the interval with this one
            for (const [other, waiting] of this.names)
              if (!asked.has(other)) waiting.at = started;

            break;
          }
        }
      }

      for (const entry of [...this.followed]) {
        if (!due(entry.at) || !this.followed.includes(entry)) continue;

        const started = Date.now();
        entry.at = started;

        // a merged one waits for its cleanup, and only its project is checked
        if (entry.value.state === 'MERGED') continue;

        const { url, number } = entry.value;
        const failures: string[] = [];

        try {
          const value = await this.withChecks(await this.view(url), (error) => {
            if (!unavailable(error))
              failures.push(`#${number}: ${failureText(error)}`);
          });

          accepted.push(() => {
            const current = this.followed.find(
              (entry) => entry.value.url === url,
            );

            // one removed while its read ran stays removed, and one read again since keeps that newer answer
            if (!current || current.started > started) return;

            // a closed one goes, and an answer under another URL, as after a rename, is the same pull request taking its place
            if (
              (value.state === 'CLOSED' || value.url !== url) &&
              this.drop(url)
            )
              this.departed.set(url, Date.now());

            if (value.state !== 'CLOSED')
              this.follow(reading(value, started, failures));
          });
        } catch (error) {
          if (unavailable(error)) {
            // as for the names: gh has no answer right now, so the rest wait out the interval too
            for (const other of this.followed) other.at = started;

            break;
          }

          accepted.push(() => {
            const current = this.followed.find(
              (entry) => entry.value.url === url,
            );

            if (!current || current.started > started) return;

            this.follow({
              ...current,
              started,
              at: started,
              failure: `#${number}: ${failureText(error)}`,
            });
          });
        }
      }

      if ((await this.project?.()) === project) {
        const configured = !fenced || config === (await this.configStamp());
        this.adopt(project);

        if (configured) for (const accept of named) accept();

        for (const accept of accepted) accept();
      }
    } catch (error) {
      // the project read failed, so everything due waits out another interval
      for (const waiting of [...this.names.values(), ...this.followed])
        if (now - waiting.at >= reread) waiting.at = Date.now();

      failure = failureText(error);
    }

    this.projectFailure = failure;
    this.publish(this.snapshot);
  }

  /** an `UNKNOWN` read of the same pull request keeps the conflict, even at a pushed head or a new base. */
  private async conflicted(
    branch: string,
    value: PullRequest,
    report: (error: unknown) => void,
  ): Promise<{ branch: string; conflict: Conflict } | undefined> {
    if (value.mergeable === 'CONFLICTING') {
      const baseTip = await readBaseTip(this.run, this.cwd, value, report);

      return {
        branch,
        conflict: { pullRequest: value, ...(baseTip ? { baseTip } : {}) },
      };
    }

    const known = this.conflict;

    return value.mergeable === 'UNKNOWN' &&
      known?.branch === branch &&
      value.url === known.conflict.pullRequest.url
      ? known
      : undefined;
  }

  /** an unchanged status publishes nothing, so a quiet repository costs no redraws. */
  private publish(repository: Repository | undefined): void {
    if (this.closed) return;

    if (repository) {
      repository = { ...repository };
      const unrecorded = this.upstream.failure(repository.pullRequest);

      if (unrecorded) repository.upstreamObservationFailure = unrecorded;
      else delete repository.upstreamObservationFailure;

      if (this.conflict?.branch === repository.branch)
        repository.conflict = this.conflict.conflict;
      else delete repository.conflict;

      delete repository.followed;
      delete repository.followedProject;
      delete repository.followedFailure;

      if (this.followed.length) {
        repository.followed = this.followed.map(({ value }) => value);

        if (this.current?.project !== undefined)
          repository.followedProject = this.current.project;
      }

      const failure = [
        this.recallFailure,
        ...[...this.names.values(), ...this.followed].map(
          ({ failure }) => failure,
        ),
        this.projectFailure,
      ]
        .filter((text) => text !== undefined)
        .join('; ');

      if (failure) repository.followedFailure = failure;
    }

    if (JSON.stringify(repository) === JSON.stringify(this.snapshot)) return;

    this.snapshot = repository;

    for (const listener of this.listeners) listener();
  }
}
