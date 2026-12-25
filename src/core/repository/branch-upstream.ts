import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile, realpath } from 'node:fs/promises';
import { promisify } from 'node:util';
import { errorMessage } from '../../errors.js';
import { lockedFiles } from '../../persistence/lock.js';
import type { Coordinator } from '../coordinator.js';
import { gitIn, lockCheckout, topLevel, unlessExit1 } from './checkout-git.js';
import type { Git } from './checkout-git.js';
import { runCommand } from './command.js';
import { baseTracking, matchesGitHub } from './head-retention.js';
import { busy } from './merge-watch.js';
import type { PullRequest } from './pull-requests.js';
import { configEnv } from './repository.js';
import type { Repository, RepositoryWatch, Run } from './repository.js';

type Candidate = Repository & { pullRequest: PullRequest };

interface Outcome {
  ref?: string;
  failure?: string;
}

/** a test on the snapshot alone, so a branch that can't qualify starts no Git command. */
const candidate = (status: Repository): status is Candidate => {
  const { branch, commit, upstream, pullRequest } = status;

  return (
    pullRequest?.state === 'OPEN' &&
    !pullRequest.fork &&
    pullRequest.branch === branch &&
    pullRequest.commit === commit &&
    // the short name base tracking has under the default fetch mapping
    (upstream === undefined || upstream.endsWith(`/${pullRequest.base}`))
  );
};

/** an empty value is still someone's setting, so the exit status answers, not the text. */
const configured = (git: Git, key: string) =>
  unlessExit1(
    git('config', '--get-all', key).then(() => true),
    false,
  );

/**
 * the remote-tracking ref `status`'s branch should take as its upstream: its open pull request's branch at the
 * checked-out commit, on the checkout's only remote. nothing when the branch tracks anything but that pull request's base.
 */
export async function publishedRef(
  git: Git,
  status: Repository,
): Promise<string | undefined> {
  if (!candidate(status)) return;

  const { branch, commit, upstream, pullRequest } = status;
  // with several remotes, which one the branch follows and pushes to is the user's call
  const [remote, ...others] = (await git('remote')).split('\n').filter(Boolean);

  if (!remote || others.length) return;

  if (upstream === undefined) {
    if (
      (await configured(git, `branch.${branch}.remote`)) ||
      (await configured(git, `branch.${branch}.merge`)) ||
      !matchesGitHub(await git('remote', 'get-url', '--', remote), pullRequest)
    )
      return;
  } else if (
    (await baseTracking(git, pullRequest))?.name !== remote ||
    (await unlessExit1(
      git(
        'config',
        '--local',
        '--no-includes',
        '--get-all',
        `branch.${branch}.merge`,
      ),
      '',
    )) !== `refs/heads/${pullRequest.base}`
  )
    return;

  // a matching upstream can enable a plain push to every push URL on the remote
  const destinations = await git(
    'remote',
    'get-url',
    '--push',
    '--all',
    '--',
    remote,
  );

  if (!destinations.split('\n').every((url) => matchesGitHub(url, pullRequest)))
    return;

  const ref = `refs/remotes/${remote}/${branch}`;

  // any other mapping can put a different remote branch at this ref
  const mapped =
    (await unlessExit1(
      git('config', '--get-all', `remote.${remote}.fetch`),
      '',
    )) === `+refs/heads/*:refs/remotes/${remote}/*`;

  const at = (name: string) =>
    unlessExit1(
      git('rev-parse', '--verify', '--quiet', `${name}^{commit}`),
      '',
    );

  // the snapshot can trail a commit a turn just made, so the branch itself is read too
  if (
    mapped &&
    (await at(`refs/heads/${branch}`)) === commit &&
    (await unlessExit1(git('symbolic-ref', '-q', ref), '')) === '' &&
    (await at(ref)) === commit
  )
    return ref;
}

/** the guard can outlive Witch. only its child owns config.lock, including on first setup. */
const writeTracking = String.raw`
const fs = require('node:fs');
const { createHash } = require('node:crypto');
const exec = require('node:util').promisify(require('node:child_process').execFile);
const [logical, target, digest, branch, remote, base, settings, commit] = process.argv.slice(1);
const lock = target + '.lock';
const remoteKey = 'branch.' + branch + '.remote';
const mergeKey = 'branch.' + branch + '.merge';
let stopped = false;
for (const signal of ['SIGTERM', 'SIGHUP', 'SIGINT'])
  process.on(signal, () => { stopped = true; });
process.stderr.on('error', () => {});

async function config(...args) {
  if (stopped) throw new Error('stopped');
  const { stdout } = await exec('git', ['config', ...args], { encoding: 'buffer' });
  return stdout.toString('latin1');
}

const bytes = value => Buffer.from(value).toString('latin1');
const entries = async file => (await config(
  ...(file ? ['--file', file, '--no-includes'] : ['--includes']), '--null', '--list',
)).split('\0');
const other = (list, key, expected) => {
  const prefix = bytes(key) + '\n';
  const matches = list.filter(item => item === bytes(key) || item.startsWith(prefix));
  if (expected === undefined ? matches.length !== 0 :
      matches.length !== 1 || matches[0] !== prefix + bytes(expected)) return;
  return list.filter(item => !matches.includes(item));
};
function unchanged(list) {
  return other(list, remoteKey, base ? remote : undefined) &&
    other(list, mergeKey, base || undefined);
}

async function stillPublished() {
  const local = 'refs/heads/' + branch;
  const tracking = 'refs/remotes/' + remote + '/' + branch;
  const { stdout } = await exec('git', [
    'for-each-ref', '--sort=refname', '--format=%(HEAD)%(refname)%00%(objectname)%00%(symref)', local, tracking,
  ]);
  const direct = '\0' + commit + '\0\n';
  return stdout === '*' + local + direct + ' ' + tracking + direct;
}

async function update() {
  const fd = fs.openSync(lock, 'wx', 0o600);
  let published = false;
  try {
    fs.closeSync(fd);
    if (fs.realpathSync(logical) !== target) return;
    const original = fs.readFileSync(target);
    const effective = await entries();
    if (createHash('sha256').update(original).digest('hex') !== digest ||
        createHash('sha256').update(effective.join('\0'), 'latin1').digest('hex') !== settings ||
        !unchanged(effective)) return;

    const next = 'refs/heads/' + branch;
    const before = await entries(target);
    fs.writeFileSync(lock, original);
    // a final backslash can consume the first newline.
    fs.appendFileSync(lock, '\n\n');
    if (!base) await config('--file', lock, remoteKey, remote);
    await config('--file', lock, mergeKey, next);
    const after = await entries(lock);
    const preserved = (list, merge, origin) => {
      const rest = other(list, mergeKey, merge);
      return rest && (base ? rest : other(rest, remoteKey, origin));
    };
    const expected = preserved(before, base || undefined);
    const actual = preserved(after, next, remote);
    if (!expected || !actual || expected.join('\0') !== actual.join('\0'))
      throw new Error('Git changed unrelated settings');
    if (!(await stillPublished()) || (await entries()).join('\0') !== effective.join('\0') ||
        stopped || fs.realpathSync(logical) !== target ||
        !fs.readFileSync(target).equals(original)) return;
    fs.chmodSync(lock, fs.statSync(target).mode & 0o777);
    fs.renameSync(lock, target);
    published = true;
  } finally {
    if (!published) fs.unlinkSync(lock);
  }
}
update().catch(error => {
  process.stderr.write(error.code === 'EEXIST' ? 'Git config is locked' : 'Could not update Git config');
  process.exitCode = 1;
});
`;

/**
 * makes the checked-out branch of an open pull request track its own remote branch, since a push by commit ID records
 * no upstream. the write is a cleaning operation, so no turn, merge cleanup or rebuild runs beside it and the guard retains both locks past the close deadline.
 */
export function watchUpstream(
  repository: Pick<
    RepositoryWatch,
    'snapshot' | 'subscribe' | 'readPullRequestByUrl'
  >,
  coordinator: Pick<
    Coordinator,
    | 'snapshot'
    | 'subscribe'
    | 'coordination'
    | 'peerPaused'
    | 'cleaning'
    | 'notice'
  >,
  cwd: string,
  { open = gitIn, run = runCommand }: { open?: typeof gitIn; run?: Run } = {},
): () => void {
  const probes = new AbortController();
  const env = configEnv();
  const git = open(cwd, probes.signal, undefined, env);
  let retry: NodeJS.Timeout | undefined;
  let checked: Repository | undefined;
  let pending: NodeJS.Immediate | undefined;
  let running = false;
  let warned: string | undefined;
  /** stops the pull request read of the attempt in flight. */
  let reading: AbortController | undefined;

  const waiting = () =>
    !coordinator.snapshot.conversation ||
    coordinator.snapshot.pendingCompaction ||
    !!busy(coordinator);

  const said = (text: string, warning?: true) => {
    const { conversation, phase } = coordinator.snapshot;

    if (!conversation || phase === 'closing') return false;

    coordinator.notice(text, { save: false, ...(warning && { warning }) });

    return true;
  };

  const setUpstream = async (
    status: Candidate,
    ref: string,
    current: PullRequest,
    lock: NonNullable<Awaited<ReturnType<typeof lockCheckout>>>,
    signal: AbortSignal,
    closing: AbortSignal,
  ): Promise<Outcome> => {
    try {
      const checking = AbortSignal.any([signal, probes.signal]);
      const live = open(cwd, checking, undefined, env);
      const { base, branch } = status.pullRequest;

      // first: a native run that starts in this phase has no clean memory baseline, so the writer lock has to refuse its tools
      if (!(await lock.write())) return {};

      const config = await live(
        'rev-parse',
        '--path-format=absolute',
        '--git-path',
        'config',
      );

      const target = await realpath(config);

      const digest = createHash('sha256')
        .update(await readFile(target))
        .digest('hex');

      // config.lock covers only the local file. include the settings Git reads from elsewhere in the worker's check.
      const { stdout } = await promisify(execFile)(
        'git',
        ['config', '--includes', '--null', '--list'],
        { cwd, env, signal: checking, timeout: 60_000, encoding: 'buffer' },
      );

      const settings = createHash('sha256').update(stdout).digest('hex');

      if ((await publishedRef(live, status)) !== ref) return {};

      // one read checks the current branch, its tip and its effective upstream even before the watch catches up
      const head = await live(
        'for-each-ref',
        '--format=%(HEAD) %(objectname) %(upstream:short)',
        `refs/heads/${status.branch}`,
      );

      if (
        head !== `* ${status.commit} ${status.upstream ?? ''}` ||
        checking.aborted ||
        repository.snapshot !== status
      )
        return {};

      const remote = ref.slice('refs/remotes/'.length, -branch.length - 1);

      const workerEnv = {
        ...env,
        GIT_TERMINAL_PROMPT: '0',
      } as NodeJS.ProcessEnv;

      delete workerEnv.NODE_OPTIONS;

      await run(
        process.execPath,
        [
          '-e',
          writeTracking,
          '--',
          config,
          target,
          digest,
          branch,
          remote,
          status.upstream ? `refs/heads/${base}` : '',
          settings,
          current.commit,
        ],
        {
          cwd,
          env: workerEnv,
          timeout: 60_000,
          killSignal: 'SIGTERM',
          locks: lock.handles(),
          release: closing,
        },
      ).catch((error: unknown) => {
        // runCommand includes the inline program in its error.
        if (
          error instanceof Error &&
          'stderr' in error &&
          typeof error.stderr === 'string' &&
          error.stderr
        )
          throw new Error(error.stderr, { cause: error });

        throw error;
      });

      const effective = await open(
        cwd,
        closing,
        undefined,
        env,
      )('for-each-ref', '--format=%(upstream)', `refs/heads/${branch}`);

      return effective === ref ? { ref } : {};
    } finally {
      // inside the phase, since its memory settlement can wait on a native run whose tools the writer lock refuses
      await lock.close();
    }
  };

  /**
   * whether a turn, native run or update in any Witch holds the work tree. the query takes no lock, so it refuses no tool call.
   * it only spares a busy checkout the pull request read, so one that fails or stalls counts as free: `lock.write()` decides.
   */
  const held = async () =>
    lockedFiles([await topLevel(git)], { timeout: 5000 }).then(
      (locked) => locked.size > 0,
      () => false,
    );

  /** nothing when the snapshot was replaced or the conversation got busy during the reads, so the check runs again. */
  const attempt = async (status: Candidate): Promise<Outcome | undefined> => {
    let ref: string | undefined;
    let current: PullRequest | undefined;
    let lock: Awaited<ReturnType<typeof lockCheckout>>;
    let failure: string | undefined;
    let entered = false;
    const overtaken = (reading = new AbortController());

    // a turn or native run can change what the reads saw, so no result outlives one that began meanwhile
    const stale = () =>
      probes.signal.aborted ||
      repository.snapshot !== status ||
      checked !== status ||
      waiting();

    try {
      // read before the operation, so a branch that doesn't qualify leaves the phase alone
      ref = await publishedRef(git, status);
      // a busy work tree defers before the slow read. the query runs before the Git directory lock, since no signal stops it
      const free = ref && !stale() && !(await held());

      // any Witch's merge cleanup can release this lock between attempts with the base tracking already recorded
      if (free && !stale()) lock = await lockCheckout(git);

      if (lock && !stale())
        current = await repository.readPullRequestByUrl(
          status.pullRequest.url,
          AbortSignal.any([overtaken.signal, probes.signal]),
        );
    } catch (error) {
      failure = errorMessage(error).trim();
    } finally {
      reading = undefined;
    }

    try {
      if (stale()) return;

      if (failure) return { failure };

      const { url, number, base } = status.pullRequest;

      if (
        !ref ||
        !lock ||
        current?.url !== url ||
        current.number !== number ||
        current.base !== base ||
        !candidate({ ...status, pullRequest: current })
      )
        return {};

      // a rejection would hold every later check as a conversation error
      return await coordinator.cleaning((signal, _store, closing) => {
        entered = true;

        return setUpstream(status, ref, current, lock, signal, closing).catch(
          (error: unknown) => {
            if (
              [signal, probes.signal].some(
                (stop) =>
                  stop.aborted &&
                  (error === stop.reason ||
                    (error instanceof Error && error.cause === stop.reason)),
              )
            )
              return {};

            return { failure: errorMessage(error).trim() };
          },
        );
      }, 'setting upstream');
    } finally {
      // setUpstream closes it once the phase starts
      if (!entered) await lock?.close();
    }
  };

  const check = async () => {
    pending = undefined;
    const status = repository.snapshot;

    if (
      running ||
      !status ||
      status === checked ||
      !candidate(status) ||
      waiting()
    )
      return;

    clearTimeout(retry);
    running = true;
    checked = status;
    // the coordinator reports an operation it couldn't settle
    const outcome = await attempt(status).catch((): Outcome => ({}));
    running = false;

    if (outcome) {
      const { branch, pullRequest } = status;
      const { ref, failure } = outcome;
      checked = status;

      if (ref)
        said(
          `#${pullRequest.number}'s branch ${branch} now tracks ${ref.slice('refs/remotes/'.length)}.`,
        );

      // a fetch or the removal of config.lock need not change the repository snapshot
      else if (!probes.signal.aborted)
        retry = setTimeout(() => {
          checked = undefined;
          schedule();
        }, 30_000).unref();

      const warning =
        failure &&
        `Couldn't set ${branch}'s upstream for #${pullRequest.number}: ${failure}`;

      if (warning && warning !== warned && said(warning, true))
        warned = warning;
    }

    // a snapshot published during the check had none of its own
    schedule();
  };

  // a turn settles its queue after publishing idle
  const schedule = () => {
    if (!probes.signal.aborted) pending ??= setImmediate(() => void check());
  };

  /** a publication that voids the attempt in flight stops its read, so the attempt gives the Git directory lock back without waiting for GitHub. */
  const overtake = () => {
    if (repository.snapshot !== checked) reading?.abort();
  };

  const woken = () => {
    // a fetch can publish the branch's ref without changing the snapshot, so each return to idle checks again
    if (waiting()) checked = undefined;

    overtake();
    schedule();
  };

  const stops = [
    repository.subscribe(() => {
      overtake();
      schedule();
    }),
    coordinator.subscribe(woken),
    // a pause read or a resume can end the wait without a coordinator publication
    ...(coordinator.coordination
      ? [coordinator.coordination.subscribe(woken)]
      : []),
  ];

  schedule();

  return () => {
    probes.abort();
    clearTimeout(retry);
    clearImmediate(pending);
    stops.forEach((stop) => stop());
  };
}
