import { createHash } from 'node:crypto';
import { escapeRegExp } from '../../regexp.js';
import { gitIn, symbolicTarget, unlessExit1 } from './checkout-git.js';
import type { Git } from './checkout-git.js';

// match the spelling sent to update-ref on stdin, even when macOS Git precomposes arguments
const exact = ['-c', 'core.precomposeUnicode=false'];

export const branchSpelling = (branch: string) =>
  branch.normalize('NFC') === branch ? [] : exact;

export const branchLogArgs = (branch: string) => [
  ...branchSpelling(branch),
  'reflog',
  'show',
  '--date=unix',
  '--format=%gD%x00%gs',
  `refs/heads/${branch}`,
  '--',
];

export const branchLogDigest = (log: string) =>
  createHash('sha256').update(log).digest('hex');

/** preserve a decomposed argument. composed names need Git's own directory entry conversion on HFS+. */
export function headGit(git: Git, branch: string): Git {
  const spelling = branchSpelling(branch);

  return spelling.length
    ? Object.assign((...args: string[]) => git(...spelling, ...args), git)
    : git;
}

/** --verify checks the object, which can fetch it. older Git needs the transport ban too. */
const showRef = (git: Git, ...args: string[]) =>
  gitIn(git.cwd, git.signal, 'C', {
    ...(git.env ?? process.env),
    GIT_NO_LAZY_FETCH: '1',
    GIT_ALLOW_PROTOCOL: '',
  })(...exact, 'show-ref', ...args);

export const branchTarget = (git: Git, branch: string) =>
  symbolicTarget(git, branch, ...exact);

/** --exists reads the ref itself, including a dangling symbolic ref, without looking up its object. */
export async function refExists(git: Git, ref: string) {
  try {
    await showRef(git, '--exists', ref);

    return true;
  } catch (error) {
    git.signal?.throwIfAborted();
    const { code, stderr } = (error ?? {}) as Record<string, unknown>;

    if (code === 2) return false;

    // the files backend can report a parent ref or, on Git 2.43, a directory of child refs
    if (
      code === 1 &&
      typeof stderr === 'string' &&
      /(?:^|\n)error: failed to look up reference: (?:Not a directory|Is a directory)\n?$/.test(
        stderr,
      )
    )
      return false;

    throw error;
  }
}

export const branchExists = (git: Git, branch: string) =>
  refExists(git, `refs/heads/${branch}`);

/** the tip of the branch's own ref, never a tag named like it. only Git's missing-ref failure reads as absence. */
export async function branchTip(
  git: Git,
  branch: string,
): Promise<string | undefined> {
  const ref = `refs/heads/${branch}`;
  checkRef(ref);

  try {
    return await showRef(git, '--verify', '--hash', ref);
  } catch (error) {
    const { code, stderr } = (error ?? {}) as Record<string, unknown>;

    if (
      code === 128 &&
      typeof stderr === 'string' &&
      // a launcher or Git itself can warn first
      stderr.trimEnd().split('\n').at(-1) ===
        `fatal: '${ref}' - not a valid ref`
    )
      return undefined;

    throw error;
  }
}

/** rejects a ref that isn't a branch's or could break a line of `update-ref --stdin`. */
export function checkRef(ref: string) {
  if (!/^refs\/heads\/[^\0- \x7f]+$/.test(ref))
    throw new Error(`${ref} is not a branch ref Git can hold`);
}

const section = (branch: string) =>
  `^branch\\.${escapeRegExp(branch)}\\.[^.]+$`;

/** NUL-separated branch config entries, optionally preceded by their origins. */
export const branchConfig = (
  git: Git,
  branch: string,
  origins = false,
  /** reads this file alone, without its includes. */
  file?: string,
) =>
  unlessExit1(
    headGit(git, branch)(
      'config',
      ...(file ? ['--file', file, '--no-includes'] : []),
      '--null',
      ...(origins ? ['--show-origin'] : []),
      '--get-regexp',
      section(branch),
    ),
    '',
  );

export async function hasBranchConfig(
  git: Git,
  branch: string,
): Promise<boolean> {
  return unlessExit1(
    git('config', '--get-regexp', section(branch)).then(() => true),
    false,
  );
}
