import { branchSpelling } from './branch-refs.js';
import {
  checkObjectId,
  gitIn,
  remoteGit,
  unlessExit1,
} from './checkout-git.js';
import type { Git } from './checkout-git.js';
import { runCommand } from './command.js';

const existingCommit = (git: Git, revision: string) =>
  unlessExit1(
    git(
      'rev-parse',
      '--verify',
      '--quiet',
      '--end-of-options',
      `${revision}^{commit}`,
    ),
    undefined,
  );

export const upstreamCommit = (git: Git, base: string) =>
  existingCommit(git, `${base}@{upstream}`);

/** stdin and latin1 preserve ref bytes that can't round-trip through a UTF-8 argument. */
async function refFields(
  git: Git,
  ref: Buffer,
  format: string,
  signal = git.signal,
) {
  const name = ref.toString('latin1');

  if (!name.startsWith('refs/') || /[\0\r\n*?[\\]/.test(name))
    throw new Error('Expected a literal Git ref.');

  const { stdout } = await runCommand(
    'git',
    [
      ...branchSpelling(ref.toString()),
      'for-each-ref',
      '--stdin',
      '--sort=refname',
      '--count=1',
      `--format=%(refname)%00${format}`,
    ],
    {
      cwd: git.cwd,
      env: { ...(git.env ?? process.env), GIT_TERMINAL_PROMPT: '0' },
      timeout: 60_000,
      signal,
      stdoutEncoding: 'latin1',
    },
    async (stdin) => {
      stdin.write(ref);
      stdin.write('\n');
    },
  );

  // a missing ref can still match its first descendant.
  if (!stdout.startsWith(name + '\0')) return null;

  return stdout.slice(name.length + 1, -1);
}

/** a refspec change can map a different source branch to the same tracking ref. */
export async function checkoutUpstream(
  git: Git,
  base: string,
  signal = git.signal,
) {
  const fields = await refFields(
    git,
    Buffer.from(`refs/heads/${base}`),
    '%(upstream)%00%(upstream:remotename)%00%(upstream:remoteref)',
    signal,
  );

  return fields === '\0\0' ? '' : fields;
}

/** %(upstream) keeps the abbreviated destination that Git expands on fetch. */
function fetchDestination(upstream: string) {
  const [name = '', remote] = upstream.split('\0', 2);

  if (!name || remote === '.' || name.startsWith('refs/')) return name;

  return /^(heads|tags|remotes)\//.test(name)
    ? `refs/${name}`
    : `refs/heads/${name}`;
}

export async function trackedCommit(git: Git, upstream: string) {
  const destination = fetchDestination(upstream);

  // Git leaves an abbreviated local upstream unexpanded while its branch is missing.
  if (!destination.startsWith('refs/')) return undefined;

  const ref = Buffer.from(destination, 'latin1');
  const id = await refFields(git, ref, '%(objectname)');

  if (id === null) return undefined;

  checkObjectId(id);

  return existingCommit(git, id);
}

/** another refspec can fill the tracking ref while its own source is gone, so ask the remote for the source. */
export async function sourceCommit(git: Git, remote: string, upstream: string) {
  const source = upstream.split('\0')[2]!;

  const latin1 = gitIn(git.cwd, git.signal, undefined, git.env, {
    stdoutEncoding: 'latin1',
  });

  // the glob stands in for bytes an argument can't carry. the names are matched exactly below.
  const pattern = source.replace(/[^ -~]/g, '*');
  const listed = await remoteGit(latin1, 'ls-remote', '--', remote, pattern);

  const ids = new Map(
    listed.split('\n').map((row) => {
      const [id = '', name = ''] = row.split('\t');

      return [name, id];
    }),
  );

  // Git expands an abbreviated source in this order on fetch.
  const id = ['', 'refs/', 'refs/tags/', 'refs/heads/', 'refs/remotes/']
    .map((prefix) => ids.get(prefix + source))
    .find(Boolean);

  if (!id) return undefined;

  checkObjectId(id);

  return existingCommit(git, id);
}
