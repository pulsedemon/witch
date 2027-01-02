import { z } from 'zod';
import { errorMessage } from '../../errors.js';
import type { Run } from './repository.js';

export const pullRequestSchema = z.object({
  number: z.number(),
  url: z.string(),
  state: z.enum(['OPEN', 'MERGED', 'CLOSED']),
  /** the branch it merges, that branch's last commit, and the branch it merges into. */
  branch: z.string(),
  commit: z.string(),
  base: z.string(),
  /** an empty rollup starts as none; the watch keeps it pending while checks are expected. */
  checks: z.enum(['passing', 'failing', 'pending', 'none']).optional(),
  /**
   * failed checks eligible for automatic repair. `status` marks a commit status, which a check run can share a name with;
   * `workflow` is a check run's workflow, empty outside GitHub Actions.
   */
  failed: z
    .array(
      z.object({
        name: z.string(),
        url: z.string().optional(),
        status: z.literal(true).optional(),
        workflow: z.string().optional(),
      }),
    )
    .optional(),
  /** an open pull request's mergeability as GitHub last computed it, `UNKNOWN` while it computes. */
  mergeable: z.enum(['MERGEABLE', 'CONFLICTING', 'UNKNOWN']).optional(),
  /**
   * whether GitHub blocks the merge though the checks it reported for the head pass, with no conflict, draft, awaited
   * review or requested changes. unset while what GitHub has computed neither confirms that nor rules it out.
   */
  blocked: z.boolean().optional(),
  /** a merged pull request's merge time, as GitHub's ISO 8601 timestamp. */
  mergedAt: z.string().optional(),
});

export type PullRequest = z.infer<typeof pullRequestSchema> & {
  /** the commit that landed on the base, which can differ from the head after a squash or rebase. */
  mergeCommit?: string;
  /** GitHub's identity from the same read as the head. */
  nodeId?: string;
  /** GitHub's creation second and repository for a merged, same-repository pr. */
  creation?: { repositoryId: string; second: number };
  staleChecks?: string[];
  /** its branch is in another repository. */
  fork?: true;
};

/** the fields `gh pr view` and GitHub's GraphQL API name a pull request with. */
export const gitHubPullRequestFields = z.object({
  number: z.number(),
  url: z.string(),
  state: pullRequestSchema.shape.state,
  headRefName: z.string(),
  headRefOid: z.string(),
  baseRefName: z.string(),
});

export function fromGitHub({
  number,
  url,
  state,
  headRefName,
  headRefOid,
  baseRefName,
}: z.infer<typeof gitHubPullRequestFields>): Pick<
  PullRequest,
  'number' | 'url' | 'state' | 'branch' | 'commit' | 'base'
> {
  return {
    number,
    url,
    state,
    branch: headRefName,
    commit: headRefOid,
    base: baseRefName,
  };
}

/** the host and `owner/name` of a pull request's repository, read from the pull request's URL. */
export function gitHubRepository(
  url: string,
): { host: string; repository: string } | undefined {
  const [, host, repository] =
    /^https:\/\/([^/]+)\/([^/]+\/[^/]+)\/pull\//.exec(url) ?? [];

  return host && repository ? { host, repository } : undefined;
}

export function pullRequestIdentity({
  url,
  nodeId,
}: PullRequest): string | undefined {
  const host = gitHubRepository(url)?.host.toLowerCase();

  if (host && nodeId) return JSON.stringify([host, nodeId]);
}

const creationSecond = z.iso
  .datetime()
  .transform((time) => Math.floor(Date.parse(time) / 1000))
  .pipe(z.int().positive());

const pullRequestView = gitHubPullRequestFields.extend({
  createdAt: creationSecond.optional().catch(undefined),
  headRepository: z.object({ id: z.string() }).optional().catch(undefined),
  id: z.string().optional(),
  mergeable: pullRequestSchema.shape.mergeable.unwrap(),
  mergeStateStatus: z.string().nullish(),
  reviewDecision: z.string().nullish(),
  isDraft: z.boolean().nullish(),
  isCrossRepository: z.boolean().nullish(),
  mergedAt: z.string().nullish(),
  mergeCommit: z.object({ oid: z.string() }).nullish(),
  statusCheckRollup: z
    .array(
      z.union([
        z.object({
          __typename: z.literal('CheckRun'),
          name: z.string(),
          detailsUrl: z.string().nullish(),
          status: z.string(),
          conclusion: z.string().nullish(),
          completedAt: z.string().nullish(),
          workflowName: z.string().nullish(),
        }),
        z.object({
          __typename: z.literal('StatusContext'),
          context: z.string(),
          targetUrl: z.string().nullish(),
          state: z.string(),
        }),
      ]),
    )
    .nullish(),
});

export function parsePullRequest(json: string): PullRequest {
  const view = pullRequestView.parse(JSON.parse(json));
  const { state, mergeable, mergedAt, statusCheckRollup } = view;

  const pullRequest: PullRequest = {
    ...fromGitHub(view),
    ...(state === 'MERGED' &&
      view.mergeCommit && { mergeCommit: view.mergeCommit.oid }),
    ...(view.id ? { nodeId: view.id } : {}),
    ...(view.isCrossRepository ? { fork: true } : {}),
  };

  if (
    state === 'MERGED' &&
    pullRequest.nodeId &&
    view.isCrossRepository === false &&
    view.headRepository?.id &&
    view.createdAt
  )
    pullRequest.creation = {
      repositoryId: view.headRepository.id,
      second: view.createdAt,
    };

  if (state !== 'OPEN')
    return mergedAt ? { ...pullRequest, mergedAt } : pullRequest;

  const checks = statusCheckRollup ?? [];
  const failed: NonNullable<PullRequest['failed']> = [];
  const staleChecks: string[] = [];
  let missingConclusion = false;
  let pending = false;

  const fail = (
    name: string,
    url: string | null | undefined,
    source: { status?: true; workflow?: string },
  ) => failed.push({ name, ...(url ? { url } : {}), ...source });

  for (const check of checks) {
    if (check.__typename === 'StatusContext') {
      if (['FAILURE', 'ERROR'].includes(check.state))
        fail(check.context, check.targetUrl, { status: true });
      else if (['PENDING', 'EXPECTED'].includes(check.state)) pending = true;

      continue;
    }

    if (check.status !== 'COMPLETED') {
      // gh serializes an unset completion time as Go's zero time.
      if (
        !check.conclusion &&
        (!check.completedAt || check.completedAt === '0001-01-01T00:00:00Z')
      ) {
        pending = true;

        continue;
      }

      staleChecks.push(check.name);
    }

    if (!check.conclusion) {
      missingConclusion = true;

      continue;
    }

    if (!['SUCCESS', 'NEUTRAL', 'SKIPPED'].includes(check.conclusion))
      fail(
        check.name,
        check.detailsUrl,
        typeof check.workflowName === 'string'
          ? { workflow: check.workflowName }
          : {},
      );
  }

  const checkState = !checks.length
    ? 'none'
    : failed.length || missingConclusion
      ? 'failing'
      : pending
        ? 'pending'
        : 'passing';

  const { mergeStateStatus, reviewDecision, isDraft } = view;
  const reviewed = reviewDecision === '' || reviewDecision === 'APPROVED';

  // false as soon as one field rules it out, so a read GitHub hasn't finished computing can still end a blocked period
  const ruledOut =
    checkState !== 'passing' ||
    mergeable === 'CONFLICTING' ||
    isDraft === true ||
    (typeof reviewDecision === 'string' && !reviewed) ||
    (typeof mergeStateStatus === 'string' &&
      !['BLOCKED', 'UNKNOWN'].includes(mergeStateStatus));

  const blocked = ruledOut
    ? false
    : mergeable === 'MERGEABLE' &&
        mergeStateStatus === 'BLOCKED' &&
        isDraft === false &&
        reviewed
      ? true
      : undefined;

  return {
    ...pullRequest,
    checks: checkState,
    ...(failed.length ? { failed } : {}),
    ...(staleChecks.length ? { staleChecks } : {}),
    ...(blocked === undefined ? {} : { blocked }),
    mergeable,
  };
}

export async function checksExpected(
  run: Run,
  cwd: string,
  pr: PullRequest,
  report: (error: unknown) => void,
): Promise<boolean> {
  const github = gitHubRepository(pr.url);

  if (!github) return true;

  const [owner, name] = github.repository.split('/');

  const tree = z
    .object({
      __typename: z.literal('Tree'),
      entries: z.array(z.object({ name: z.string(), type: z.string() })),
    })
    .nullable();

  const fields = '__typename ... on Tree { entries { name type } }';

  const api = async (args: string[]) => {
    const { stdout } = await run(
      'gh',
      ['api', '--hostname', github.host, ...args],
      { cwd, timeout: 30_000 },
    );

    return JSON.parse(stdout) as unknown;
  };

  try {
    const { data } = z
      .object({
        data: z.object({
          repository: z.object({
            object: tree,
            pullRequest: z.object({
              headRefOid: z.string(),
              baseRefName: z.string(),
              baseRef: z.object({
                target: z.object({
                  statusCheckRollup: z
                    .object({
                      contexts: z.object({ totalCount: z.number() }),
                    })
                    .nullable(),
                }),
              }),
              headRepository: z.object({ object: tree }),
            }),
          }),
        }),
        errors: z.array(z.unknown()).max(0).optional(),
      })
      .parse(
        await api([
          'graphql',
          '-f',
          `query=query($owner:String!,$name:String!,$number:Int!,$head:String!,$base:String!) {
            repository(owner:$owner,name:$name) {
              object(expression:$base) { ${fields} }
              pullRequest(number:$number) {
                headRefOid baseRefName
                baseRef { target { ... on Commit { statusCheckRollup { contexts(first:1) { totalCount } } } } }
                headRepository { object(expression:$head) { ${fields} } }
              }
            }
          }`,
          '-f',
          `owner=${owner}`,
          '-f',
          `name=${name}`,
          '-F',
          `number=${pr.number}`,
          '-f',
          `head=${pr.commit}:.github/workflows`,
          '-f',
          `base=refs/heads/${pr.base}:.github/workflows`,
        ]),
      );

    const found = data.repository.pullRequest;

    if (
      found.headRefOid !== pr.commit ||
      found.baseRefName !== pr.base ||
      found.baseRef.target.statusCheckRollup?.contexts.totalCount ||
      [data.repository.object, found.headRepository.object].some((entry) =>
        entry?.entries.some(
          ({ name, type }) => type === 'blob' && /\.ya?ml$/.test(name),
        ),
      )
    )
      return true;

    // read classic required checks through REST; GraphQL can hide their protection rule from readers.
    const branch = z
      .object({
        protection: z.object({
          required_status_checks: z.object({ contexts: z.array(z.string()) }),
        }),
      })
      .parse(
        await api([
          `repos/${github.repository}/branches/${encodeURIComponent(pr.base)}`,
        ]),
      );

    if (branch.protection.required_status_checks.contexts.length) return true;

    const rules = z
      .array(z.array(z.object({ type: z.string() })))
      .parse(
        await api([
          `repos/${github.repository}/rules/branches/${encodeURIComponent(pr.base)}?per_page=100`,
          '--paginate',
          '--slurp',
        ]),
      )
      .flat();

    if (
      rules.some(({ type }) =>
        [
          'required_status_checks',
          'workflows',
          'copilot_code_review',
          'code_scanning',
        ].includes(type),
      )
    )
      return true;

    const { stdout } = await run(
      'gh',
      ['pr', 'view', pr.url, '--json', 'headRefOid,baseRefName'],
      { cwd, timeout: 30_000 },
    );

    const current = gitHubPullRequestFields
      .pick({ headRefOid: true, baseRefName: true })
      .parse(JSON.parse(stdout));

    return current.headRefOid !== pr.commit || current.baseRefName !== pr.base;
  } catch (error) {
    report(error);

    return true;
  }
}

/**
 * a pr opened before a local branch was recreated can still be registered or merged afterward.
 * sample all bases and states so that pr cannot count as newer than the replacement.
 */
export async function newestPullRequestSecond(
  run: Run,
  cwd: string,
  { url, nodeId, creation }: PullRequest,
  signal: AbortSignal,
) {
  const github = gitHubRepository(url);

  if (!github || !nodeId || !creation) return;

  try {
    const { stdout } = await run(
      'gh',
      [
        'api',
        'graphql',
        '--hostname',
        github.host,
        '-f',
        `query=query($id:ID!) {
          node(id:$id) {
            ... on PullRequest {
              id
              repository {
                id
                pullRequests(first:1,states:[OPEN,CLOSED,MERGED],orderBy:{field:CREATED_AT,direction:DESC}) {
                  nodes { createdAt }
                }
              }
            }
          }
        }`,
        '-f',
        `id=${nodeId}`,
      ],
      { cwd, signal, timeout: 30_000 },
    );

    const { data } = z
      .object({
        errors: z.array(z.unknown()).max(0).optional(),
        data: z.object({
          node: z.object({
            id: z.literal(nodeId),
            repository: z.object({
              id: z.literal(creation.repositoryId),
              pullRequests: z.object({
                nodes: z.tuple([z.object({ createdAt: creationSecond })]),
              }),
            }),
          }),
        }),
      })
      .parse(JSON.parse(stdout));

    const newest = data.node.repository.pullRequests.nodes[0].createdAt;

    if (newest >= creation.second) return newest;
  } catch {
    // without an upper bound on earlier prs, every historical proof still has to match.
    signal.throwIfAborted();
  }
}

/** a branch in a request path. a bare name can also name a tag, and `#` or `?` in one would end the path. */
const branchRef = (branch: string) => `heads/${encodeURIComponent(branch)}`;

/** the base branch's current tip, which gh's `baseRefOid` isn't, from the pull request's own repository. */
export async function readBaseTip(
  run: Run,
  cwd: string,
  { url, base }: PullRequest,
  report: (error: unknown) => void,
): Promise<string | undefined> {
  const github = gitHubRepository(url);

  if (!github) return;

  try {
    const { stdout } = await run(
      'gh',
      [
        'api',
        '--hostname',
        github.host,
        `repos/${github.repository}/commits/${branchRef(base)}`,
        '--jq',
        '.sha',
      ],
      { cwd, timeout: 30_000 },
    );

    return stdout.trim() || undefined;
  } catch (error) {
    report(error);

    return;
  }
}

/** whether the pull request's repository still has `branch`. rejects when GitHub can't answer. */
export async function onGitHub(
  run: Run,
  cwd: string,
  { url }: Pick<PullRequest, 'url'>,
  branch: string,
  signal?: AbortSignal,
): Promise<boolean | undefined> {
  const github = gitHubRepository(url);

  if (!github) return;

  const [owner, name] = github.repository.split('/');

  const { stdout } = await run(
    'gh',
    [
      'api',
      'graphql',
      '--hostname',
      github.host,
      '-f',
      'query=query($owner: String!, $name: String!, $ref: String!) { repository(owner: $owner, name: $name) { ref(qualifiedName: $ref) { id } } }',
      '-f',
      `owner=${owner}`,
      '-f',
      `name=${name}`,
      '-f',
      `ref=refs/heads/${branch}`,
      '--jq',
      '.data.repository | if . == null then error("no repository") else .ref != null end',
    ],
    { cwd, timeout: 30_000, ...(signal ? { signal } : {}) },
  ).catch((error: unknown) => {
    if (error === signal?.reason) throw error;

    // the command line carries the whole query, so gh's own message says more
    const stderr = String((error as { stderr?: unknown }).stderr ?? '').trim();

    throw new Error(stderr || errorMessage(error), { cause: error });
  });

  const answer = stdout.trim();

  if (answer !== 'true' && answer !== 'false')
    throw new Error(`GitHub answered ${answer || 'nothing'} for ${branch}`);

  return answer === 'true';
}

const comparison = z.object({
  behind: z.number(),
  ahead: z.number(),
  commits: z.array(z.object({ sha: z.string(), parents: z.array(z.string()) })),
});

/**
 * whether `commit` was a tip of the pull request's base branch, as GitHub has it: on the branch's first-parent history.
 * plain ancestry also holds for a topic branch a merge brought in. rejects when GitHub can't answer, or returns too
 * few commits to tell.
 */
export async function readOnBase(
  run: Run,
  cwd: string,
  { url, base }: Pick<PullRequest, 'url' | 'base'>,
  commit: string,
  signal: AbortSignal,
): Promise<boolean> {
  const github = gitHubRepository(url);

  if (!github) return false;

  const { stdout } = await run(
    'gh',
    [
      'api',
      '--hostname',
      github.host,
      `repos/${github.repository}/compare/${commit}...${branchRef(base)}`,
      '--jq',
      '{behind: .behind_by, ahead: .ahead_by, commits: [.commits[] | {sha, parents: [.parents[].sha]}]}',
    ],
    { cwd, timeout: 30_000, signal },
  );

  const { behind, ahead, commits } = comparison.parse(JSON.parse(stdout));

  if (behind) return false;

  // GitHub returns at most 250 commits, and a shorter list can't show the path from the tip
  if (commits.length !== ahead)
    throw new Error(
      `GitHub returned ${commits.length} of the ${ahead} commits ${base} has past ${commit}.`,
    );

  if (!ahead) return true;

  const first = new Map(commits.map(({ sha, parents }) => [sha, parents[0]]));
  const parents = new Set(commits.flatMap((entry) => entry.parents));
  // the base's tip is the returned commit that is no other's parent
  let at = commits.find(({ sha }) => !parents.has(sha))?.sha;

  while (at !== undefined && at !== commit) at = first.get(at);

  return at === commit;
}
