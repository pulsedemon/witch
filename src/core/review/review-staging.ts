import { mkdir, realpath, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, resolve } from 'node:path';
import { NativeStopTimeout } from '../../agents/shutdown.js';
import { errorMessage } from '../../errors.js';

export class ExpandedReviewRefusal extends Error {}

export type StagingKind = 'committed review context' | 'working-tree copy';

/** each check and each staged checkout has its own allowance. */
export function contextBudget(subject = 'staged review tree') {
  let remaining = 256 * 1024 * 1024;

  return (size: number) => {
    if (size > remaining)
      throw new ExpandedReviewRefusal(
        `The ${subject} exceeds the 256 MiB limit.`,
      );

    remaining -= size;
  };
}

/** an unconfirmed Git exit must never authorize an alternate review, so `refused` hears only of refusals. */
export function stagingFailure(
  error: unknown,
  signal: AbortSignal,
  refused?: () => void,
  kind: StagingKind = 'committed review context',
): never {
  if (signal.aborted || error instanceof NativeStopTimeout) throw error;

  refused?.();

  if (error instanceof ExpandedReviewRefusal) throw error;

  throw new ExpandedReviewRefusal(
    `The ${kind} could not be staged: ${errorMessage(error)}`,
  );
}

export async function contextWriter(
  directory: string,
  kind: StagingKind | 'build source',
  signal: AbortSignal,
) {
  signal.throwIfAborted();

  /** a filesystem failure such as a full disk stops the review with a reason its requester receives. Git stream errors keep their own path, which reports the process result. */
  const unstaged = (error: unknown) =>
    !signal.aborted &&
    typeof (error as NodeJS.ErrnoException).syscall === 'string'
      ? new ExpandedReviewRefusal(
          `The ${kind} could not be staged: ${errorMessage(error)}`,
        )
      : error;

  const base = await mkdir(directory, { mode: 0o700 })
    .then(() => realpath(directory))
    .catch((error: unknown) => {
      throw unstaged(error);
    });

  const directories = new Set<string>();
  const account = contextBudget(kind === 'build source' ? kind : undefined);

  return async (
    path: string,
    size: number,
    bytes: string | AsyncIterable<Buffer>,
    executable: boolean,
  ) => {
    if (
      isAbsolute(path) ||
      path
        .split('/')
        .some(
          (part) =>
            !part ||
            part === '.' ||
            part === '..' ||
            part.toLowerCase() === '.git',
        )
    )
      throw new ExpandedReviewRefusal(`Invalid path in the ${kind}: ${path}`);

    account(size);
    const file = resolve(directory, path);
    const parent = dirname(file);

    const collision = new ExpandedReviewRefusal(
      `The ${kind} has paths this filesystem cannot keep apart: ${path}`,
    );

    try {
      if (!directories.has(parent)) {
        await mkdir(parent, { recursive: true });

        // a case-insensitive filesystem resolves a differently spelled directory to the one already staged
        if ((await realpath(parent)) !== resolve(base, dirname(path)))
          throw collision;

        directories.add(parent);
      }

      await writeFile(file, bytes, {
        flag: 'wx',
        mode: executable ? 0o500 : 0o400,
        signal,
      });
    } catch (error) {
      const { code } = error as NodeJS.ErrnoException;

      throw !signal.aborted && (code === 'EEXIST' || code === 'ENOTDIR')
        ? collision
        : unstaged(error);
    }
  };
}
