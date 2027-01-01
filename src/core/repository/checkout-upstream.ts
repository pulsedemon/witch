import { branchSpelling } from './branch-refs.js';
import { checkObjectId, commitAt } from './checkout-git.js';
import type { Git } from './checkout-git.js';
import { runCommand } from './command.js';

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
  const ref = Buffer.from(fetchDestination(upstream), 'latin1');
  const id = await refFields(git, ref, '%(objectname)');

  if (id === null)
    throw new Error('Git did not find the exact ref for the fast-forward.');

  checkObjectId(id);

  return commitAt(git, `${id}^{commit}`);
}
