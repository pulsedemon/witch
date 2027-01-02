import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { join } from 'node:path';
import {
  branchExists,
  branchLogArgs,
  branchLogDigest,
  branchTip,
  headGit,
} from './branch-refs.js';
import { commonDirectory, unlessExit1 } from './checkout-git.js';
import type { Git } from './checkout-git.js';
import { RetryHeadLookup } from './head-retention.js';
import type { BaseTracking, HeadBinding } from './head-retention.js';
import { runCommand } from './command.js';
import { gitHubRepository, newestPullRequestSecond } from './pull-requests.js';
import type { PullRequest } from './pull-requests.js';
import { observationKey, observationPath } from './upstream-observation.js';

export interface RegisteredHead extends BaseTracking {
  /** a different URL can resolve to the same endpoint. */
  configured: string;
  reflog: string;
  observations: string[];
}

/** a copy, rename or forced creation can inherit reflog entries from the previous branch. */
export async function registeredLog(
  git: Git,
  branch: string,
  openedAt: number,
) {
  const log = await git(...branchLogArgs(branch));
  const suffix = ` to refs/heads/${branch}`;

  const established = log.split('\n').find((row) => {
    const message = row.slice(row.indexOf('\0') + 1);

    return (
      message.startsWith('branch: Created from ') ||
      message.startsWith('branch: Reset to ') ||
      ((message.startsWith('Branch: copied ') ||
        message.startsWith('Branch: renamed ')) &&
        message.endsWith(suffix))
    );
  });

  const second = established?.split('\0', 1)[0]?.match(/@\{(\d+)\}$/)?.[1];

  if (second !== undefined && Number(second) < Math.floor(openedAt / 1000))
    return branchLogDigest(log);
}

/** the first URL after the last empty entry, which Git reads as a reset. */
export async function registeredRemote(git: Git, name: string) {
  const url = await git('remote', 'get-url', '--', name);

  const entries = (
    await unlessExit1(
      git('config', '--get-all', '--null', `remote.${name}.url`),
      '',
    )
  ).split('\0');

  entries.pop();

  return { name, url, configured: entries[entries.lastIndexOf('') + 1] ?? '' };
}

const currentRemote = (git: Git, name: string) =>
  registeredRemote(git, name).catch((error: unknown) => {
    if (git.signal?.aborted || (error as { code?: unknown }).code !== 2)
      throw error;
  });

export async function matchesRegisteredHead(
  git: Git,
  branch: string,
  binding: RegisteredHead,
) {
  const remote = await currentRemote(git, binding.name);

  return (
    !!remote &&
    remote.url === binding.url &&
    remote.configured === binding.configured &&
    branchLogDigest(await git(...branchLogArgs(branch))) === binding.reflog
  );
}

export function registeredTracking(
  branch: string,
  { name, url }: BaseTracking,
): HeadBinding {
  return {
    name,
    url,
    merge: `refs/heads/${branch}`,
    upstream: `refs/remotes/${name}/${branch}`,
  };
}

const digest = (fields: (string | number)[]) =>
  createHash('sha256').update(JSON.stringify(fields)).digest('hex');

export const proofKey = 'witch.mergeproof';

function repositoryKey(request: PullRequest, id: string) {
  const repo = gitHubRepository(request.url);

  if (repo && id) return digest([repo.host.toLowerCase(), id]);
}

interface ObservedPullRequests {
  repository: string;
  second: number;
}

function proofText(
  head: string,
  pr: string,
  openedAt: number,
  { name, url, configured, reflog }: RegisteredHead,
  observed?: ObservedPullRequests,
) {
  const fields = [head, pr, openedAt];

  if (observed) fields.push(observed.repository, observed.second);

  const hash = digest([...fields, name, url, configured, reflog]);

  return [...fields, hash].join(' ');
}

function parseProof(text: string) {
  const match =
    /^([0-9a-f]{64}) ([0-9a-f]{64}) (\d{1,16})(?: ([0-9a-f]{64}) ([1-9]\d{0,11}))? [0-9a-f]{64}$/.exec(
      text,
    );

  const openedAt = Number(match?.[3]);

  if (
    !match ||
    !Number.isSafeInteger(openedAt) ||
    String(openedAt) !== match[3]
  )
    throw new Error('Invalid merged branch identity');

  const observed = match[4]
    ? { repository: match[4], second: Number(match[5]) }
    : undefined;

  return { text, head: match[1]!, pr: match[2]!, openedAt, observed };
}

type Proof = ReturnType<typeof parseProof>;

async function currentProof(git: Git) {
  const local = await unlessExit1(
    git('config', '--local', '--no-includes', '--null', '--get-all', proofKey),
    undefined,
  );

  if (local === undefined) return;

  if (!local.endsWith('\0'))
    throw new Error('Incomplete merged branch identity');

  return parseProof(local.slice(0, -1));
}

/** a linked writer can change the setting during either a history or a tracking read. */
async function withCurrentProof<T>(
  git: Git,
  read: (current: Proof | undefined) => Promise<T>,
): Promise<T> {
  const current = await currentProof(git);

  const result = await read(current).then(
    (value) => ({ value }),
    (error: unknown) => ({ error }),
  );

  git.signal?.throwIfAborted();

  if ((await currentProof(git))?.text !== current?.text)
    throw new RetryHeadLookup('the merged branch proof changed during cleanup');

  if ('error' in result) throw result.error;

  return result.value;
}

async function readHistory(file: string) {
  const handle = await open(
    file,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  ).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
  });

  if (!handle) return '';

  try {
    if (!(await handle.stat()).isFile())
      throw new Error('Invalid merged branch history');

    const text = await handle.readFile('utf8');

    if (!text.endsWith('\n'))
      throw new Error('Incomplete merged branch history');

    return text;
  } finally {
    await handle.close();
  }
}

async function proofsFor(git: Git, head: string, current: Proof | undefined) {
  const directory = await commonDirectory(git);
  const file = join(directory, 'witch-merge-proof.' + head);
  const text = await readHistory(file);
  const records = new Map<string, Proof>();
  let latest: Proof | undefined;

  for (const line of text ? text.slice(0, -1).split('\n') : []) {
    const entry = parseProof(line);

    if (entry.head !== head || records.has(entry.pr))
      throw new Error('Conflicting merged branch history');

    records.set(entry.pr, entry);
    latest = entry;
  }

  // a failed config rename can leave the current proof at the end of the archive.
  const archived = latest !== undefined && latest.text === current?.text;

  if (current?.head === head && !archived) {
    if (records.has(current.pr))
      throw new Error('Conflicting merged branch identity');

    records.set(current.pr, current);
    latest = current;
  }

  return {
    directory,
    latest,
    records,
    archive: {
      file,
      archived,
      digest: text
        ? createHash('sha256').update(text).digest('hex')
        : undefined,
    },
  };
}

export async function registrationProof(
  git: Git,
  request: PullRequest,
  openedAt: number,
  binding: RegisteredHead,
  closing?: AbortSignal,
) {
  const pr = observationKey(request);

  if (!pr) return;

  const head = digest([request.branch, request.commit]);

  return withCurrentProof(git, async (previous) => {
    const history = await proofsFor(git, head, previous);

    if (history.records.has(pr)) return;

    const prior =
      previous && previous.head !== head
        ? await proofsFor(git, previous.head, previous)
        : history;

    let observed: ObservedPullRequests | undefined;

    if (history.latest && request.creation) {
      const signal = AbortSignal.any(
        [git.signal, closing].filter((value) => value !== undefined),
      );

      const second = await newestPullRequestSecond(
        runCommand,
        git.cwd,
        request,
        signal,
      );

      if (second !== undefined)
        observed = {
          repository: repositoryKey(request, request.creation.repositoryId)!,
          second,
        };
    }

    return {
      key: proofKey,
      previous: previous?.text,
      archive: previous && prior.archive,
      text: proofText(head, pr, openedAt, binding, observed),
      reflog: binding.reflog,
    };
  });
}

export interface RestoredUpstream {
  key?: string;
  earlier?: string[];
  ref?: string;
  current?: string;
  changed?: boolean;
  branch: string;
  commit: string;
  upstream?: string;
}

/** the worker publishes both upstream keys and the proof in one config rename. */
export async function samePublication(git: Git, before: RestoredUpstream) {
  return (await currentProof(git))?.text === before.current;
}

/** a proof read after status could hide tracking that the user removed between the two reads. */
export async function restoredUpstream(
  git: Git,
): Promise<RestoredUpstream | undefined> {
  const ref = await git('symbolic-ref', '--quiet', 'HEAD');

  if (!ref.startsWith('refs/heads/')) return;

  const branch = ref.slice('refs/heads/'.length);
  const commit = await branchTip(git, branch);

  if (!commit) return;

  return restoredUpstreamAt(git, branch, commit);
}

/** a restore in another worktree can move this tip's proof into its archive. */
export function restoredUpstreamAt(
  git: Git,
  branch: string,
  commit: string,
): Promise<RestoredUpstream> {
  return withCurrentProof(git, async (current) => {
    const history = await proofsFor(git, digest([branch, commit]), current);
    const head = { branch, commit, current: current?.text };

    if (!history.latest) return head;

    const binding = await checkTracking(
      git,
      branch,
      history,
      undefined,
      'watch',
    );

    return {
      ...head,
      key: history.latest.pr,
      earlier: [...history.records.keys()].slice(0, -1),
      ref: binding ? registeredTracking(branch, binding).upstream : undefined,
      upstream: binding ? binding.short : undefined,
    };
  });
}

type CleanupPhase = 'fresh' | 'registered' | 'prepared';

/** undefined leaves the ordinary tracking checks in charge. false rules out deleting a present branch. */
export async function readRegisteredHead(
  git: Git,
  branch: string,
  commit: string,
  request: PullRequest | undefined,
  phase: CleanupPhase,
): Promise<RegisteredHead | false | undefined> {
  const key = digest([branch, commit]);

  const read = async (current: Proof | undefined) =>
    checkTracking(
      git,
      branch,
      await proofsFor(git, key, current),
      request,
      phase,
    );

  // prepared deletion already holds this ref and checks config around the lookup.
  return phase === 'prepared'
    ? read(await currentProof(git))
    : withCurrentProof(git, read);
}

async function checkTracking(
  git: Git,
  branch: string,
  { directory, latest, records }: Awaited<ReturnType<typeof proofsFor>>,
  request: PullRequest | undefined,
  phase: CleanupPhase | 'watch',
): Promise<(RegisteredHead & { short: string }) | false | undefined> {
  if (!latest || !(await branchExists(git, branch))) return;

  const pr = request && observationKey(request);

  if (request && !pr) return false;

  const own = pr && records.get(pr);
  const head = headGit(git, branch);

  const setting = (key: string) =>
    unlessExit1(
      head('config', '--null', '--get-all', `branch.${branch}.${key}`),
      '',
    );

  const [remote, merge, refs] = await Promise.all([
    setting('remote'),
    setting('merge'),
    head(
      // porcelain shortens the upstream without checking lower-priority ref names.
      ...(phase === 'watch' ? ['-c', 'core.warnAmbiguousRefs=false'] : []),
      'for-each-ref',
      '--format=%(upstream)%00%(upstream:short)',
      `refs/heads/${branch}`,
    ),
  ]);

  const [upstream, short] = refs.split('\0');

  // only fresh registration can bind a later pr on an untracked replacement.
  if (
    phase === 'registered' &&
    request &&
    !request.fork &&
    !own &&
    !remote &&
    !merge &&
    !upstream
  )
    return;

  const [name] = remote.split('\0');

  if (!name || remote !== name + '\0') return false;

  const current = await currentRemote(git, name);

  if (!current) return false;

  const tracking = registeredTracking(branch, current);

  if (
    merge !== tracking.merge + '\0' ||
    upstream !== tracking.upstream ||
    !short
  )
    return false;

  // only a pr opened after this branch was witnessed can ignore superseded proofs.
  const later =
    !own &&
    request?.creation &&
    !request.fork &&
    latest.observed &&
    request.creation.second > latest.observed.second &&
    repositoryKey(request, request.creation.repositoryId) ===
      latest.observed.repository;

  const checks =
    !request || own === latest || later
      ? [latest]
      : own
        ? [latest, own]
        : [...records.values()];

  const earliest = checks.reduce(
    (time, entry) => Math.min(time, entry.openedAt),
    latest.openedAt,
  );

  const reflog = await registeredLog(git, branch, earliest);

  if (!reflog) return false;

  const binding = {
    ...current,
    reflog,
    short,
    observations: checks.map(({ pr }) => observationPath(directory, pr)),
  };

  return checks.every(
    ({ head, pr, openedAt, text, observed }) =>
      proofText(head, pr, openedAt, binding, observed) === text,
  )
    ? binding
    : false;
}
