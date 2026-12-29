import { isUtf8 } from 'node:buffer';
import { createHash } from 'node:crypto';
import { constants, type BigIntStats } from 'node:fs';
import { mkdtemp, realpath, rm, stat } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { z } from 'zod';
import { errorMessage } from '../../errors.js';
import { identify, sameIdentity } from '../../persistence/directories.js';
import type { Identity } from '../../persistence/directories.js';
import { gone } from '../../persistence/json.js';
import { openWithoutSymlinks } from '../../persistence/open-file.js';

export class ReviewInputError extends Error {}

/** a filesystem lookup can stall indefinitely; stopping releases the caller and leaves the lookup to settle. */
export async function interruptibleRead<T>(
  read: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  if (!signal) return read();

  signal.throwIfAborted();
  const cancelled = Promise.withResolvers<never>();
  const abort = () => cancelled.reject(signal.reason);
  signal.addEventListener('abort', abort, { once: true });

  try {
    return await Promise.race([read(), cancelled.promise]);
  } finally {
    signal.removeEventListener('abort', abort);
  }
}

export async function reviewDirectory(path: string, expected?: Identity) {
  const directory = await realpath(path);
  const identity = await identify(directory);

  if (
    !identity ||
    (expected && (directory !== path || !sameIdentity(expected, identity)))
  )
    throw new ReviewInputError(`Review directory changed: ${directory}`);

  return {
    path: directory,
    identity,
    async verify() {
      if (
        (await realpath(directory)) !== directory ||
        !sameIdentity(identity, await identify(directory))
      )
        throw new ReviewInputError(`Review directory changed: ${directory}`);
    },
  };
}

export function insideDirectory(root: string, path: string): boolean {
  const child = relative(root, path);

  return (
    !!child &&
    child !== '..' &&
    !child.startsWith(`..${sep}`) &&
    !isAbsolute(child)
  );
}

async function reviewPath(
  path: string,
  roots: readonly string[],
  control?: string,
) {
  const resolved = await realpath(path);

  if (!roots.some((root) => insideDirectory(root, resolved)))
    throw new ReviewInputError(
      `Review input is outside the allowed directories: ${path}`,
    );

  if (control && insideDirectory(control, resolved))
    throw new ReviewInputError(
      `Review input must be outside Witch control: ${path}`,
    );

  return resolved;
}

/**
 * canonical roots admit only regular files, even if a link is replaced before open. a file must have no other name,
 * which could be inside Witch control, unless the caller only checks it and sends none of its bytes.
 */
export async function openReviewFile(
  path: string,
  roots: readonly string[],
  control?: string,
  {
    allowHardLinks = false,
    gitDirectories = [],
  }: { allowHardLinks?: boolean; gitDirectories?: readonly string[] } = {},
) {
  const resolved = await reviewPath(path, roots, control);

  if (
    gitDirectories.some((dir) => insideDirectory(dir, resolved)) ||
    (gitDirectories.length &&
      resolved.split(sep).some((part) => part.toLowerCase() === '.git'))
  )
    throw new ReviewInputError(
      `Review targets must be outside Git metadata: ${path}`,
    );

  if (!(await stat(resolved)).isFile())
    throw new ReviewInputError(`Review input is not a regular file: ${path}`);

  const file = await openWithoutSymlinks(
    resolved,
    constants.O_RDONLY | constants.O_NONBLOCK,
  );

  try {
    const opened = await file.stat();

    if (!opened.isFile())
      throw new ReviewInputError(`Review input is not a regular file: ${path}`);

    if (!allowHardLinks && opened.nlink > 1)
      throw new ReviewInputError(`Review input has another hard link: ${path}`);

    return { file, size: opened.size, path: resolved };
  } catch (error) {
    await file.close();

    throw error;
  }
}

export async function readBytes(
  file: FileHandle,
  capacity: number,
  signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  const buffer = Buffer.allocUnsafe(capacity);
  let offset = 0;

  while (offset < capacity) {
    const { bytesRead } = await file.read(buffer, offset, capacity - offset);
    signal?.throwIfAborted();

    if (!bytesRead) break;

    offset += bytesRead;
  }

  return buffer.subarray(0, offset);
}

const inputLimit = 2 * 1024 * 1024;

export async function readPlanInput(
  path: string,
  roots: readonly string[],
  control: string,
) {
  const { file, size } = await openReviewFile(path, roots, control);

  try {
    if (size > inputLimit)
      throw new Error(`Plan review inputs must fit within 2 MiB: ${path}`);

    const bytes = await readBytes(file, size + 1);

    if (bytes.length > size)
      throw new Error(`Plan review input grew while being read: ${path}`);

    return bytes;
  } finally {
    await file.close();
  }
}

export const reviewReceiptFileSchema = z.object({
  path: z.string().min(1),
  device: z.string().regex(/^\d+$/),
  inode: z.string().regex(/^\d+$/),
});

export type ReviewReceiptFile = z.infer<typeof reviewReceiptFileSchema>;

export async function receiptFile(
  path: string,
  file: FileHandle,
): Promise<ReviewReceiptFile> {
  const { dev, ino } = await file.stat({ bigint: true });

  return { path: resolve(path), device: String(dev), inode: String(ino) };
}

export async function verifyReviewReceipt(
  receipt: ReviewReceiptFile,
  expected: string,
  scratch: string,
): Promise<void> {
  const control = join(scratch, 'control');
  const { file } = await openReviewFile(receipt.path, [scratch], control);

  try {
    const original = await file.stat({ bigint: true });

    if (
      String(original.dev) !== receipt.device ||
      String(original.ino) !== receipt.inode
    )
      throw new ReviewInputError('The plan review receipt was replaced.');

    const bytes = Buffer.from(expected);

    if (!(await readBytes(file, bytes.length + 1)).equals(bytes))
      throw new ReviewInputError('The plan review receipt contents changed.');

    const { file: namedFile } = await openReviewFile(
      receipt.path,
      [scratch],
      control,
    );

    try {
      const named = await namedFile.stat({ bigint: true });

      if (named.dev !== original.dev || named.ino !== original.ino)
        throw new ReviewInputError('The plan review receipt was replaced.');

      if (named.ctimeNs !== original.ctimeNs)
        throw new ReviewInputError(
          'The plan review receipt changed while being read.',
        );
    } finally {
      await namedFile.close();
    }
  } finally {
    await file.close();
  }
}

export async function reviewTargets(
  named: readonly string[],
  cwd: string,
  roots: readonly string[],
  signal: AbortSignal,
  control: string,
  gitDirectories: readonly string[],
  literal = false,
): Promise<string[] | { refused: string }> {
  const files: string[] = [];

  for (const file of named) {
    signal.throwIfAborted();
    // file completion inserts `@path`
    const path = resolve(cwd, literal ? file : file.replace(/^@/, ''));
    const inside = relative(cwd, path);

    if (!insideDirectory(cwd, path))
      return { refused: `Review refused: ${file} is not a file in ${cwd}` };

    // the brief and the correction prompt list targets one per line
    if (/[\n\r]/.test(inside))
      return {
        refused: `Review refused: ${JSON.stringify(inside)} has a line break in its name`,
      };

    try {
      const opened = await openReviewFile(path, roots, control, {
        gitDirectories,
      });

      await opened.file.close();
    } catch (error) {
      if (gone(error))
        return {
          refused: `Review refused: ${file} is not a file in ${cwd}. ${errorMessage(error)}`,
        };

      if (!(error instanceof ReviewInputError)) throw error;

      return {
        refused: `Review refused: ${file}. ${errorMessage(error)}`,
      };
    }

    files.push(inside);
  }

  return files;
}

/** the targets whose names no longer resolve, by the same lookup the reread makes. a target the lookup can't reach for another reason is left to the reread to report. */
export async function missingTargets(cwd: string, files: readonly string[]) {
  const lookups = await Promise.allSettled(
    files.map((file) => realpath(resolve(cwd, file))),
  );

  return files.filter((_, index) => {
    const lookup = lookups[index]!;

    return lookup.status === 'rejected' && gone(lookup.reason);
  });
}

export interface TargetSnapshot {
  texts: Readonly<Record<string, string>>;
  canonical: Readonly<Record<string, string>>;
}

export type TargetDigests = Readonly<Record<string, string>>;

export interface ReviewedTargets {
  source: 'checkout' | 'commit';
  digests: TargetDigests;
  /** ordinary patch reviews and repair reviews stage context even when the brief uses checkout text. */
  stagedCommit?: string;
}

export function targetDigests(
  root: string,
  cwd: string,
  texts: TargetSnapshot['texts'],
): TargetDigests {
  return Object.fromEntries(
    Object.entries(texts).map(([name, text]) => [
      relative(root, resolve(cwd, name)),
      createHash('sha256').update(text).digest('hex'),
    ]),
  );
}

export async function snapshotTargets(
  cwd: string,
  files: readonly string[],
  roots: readonly string[],
  signal?: AbortSignal,
  control?: string,
  gitDirectories: readonly string[] = [],
  account?: (size: number) => void,
) {
  const metadata = new Map<string, BigIntStats>();
  const resolved = new Map<string, string>();
  const entries: [string, string][] = [];
  const canonical = new Map<string, string>();

  for (const name of files) {
    signal?.throwIfAborted();

    const opened = await openReviewFile(resolve(cwd, name), roots, control, {
      gitDirectories,
    });

    try {
      let text = canonical.get(opened.path);

      if (text === undefined) {
        account?.(opened.size);

        // a file can grow after open. the extra byte detects that without buffering the rest.
        const bytes = account
          ? await readBytes(opened.file, opened.size + 1, signal)
          : await opened.file.readFile({ signal });

        if (account && bytes.length !== opened.size)
          throw new ReviewInputError(
            `Review target changed while being read: ${name}`,
          );

        if (!isUtf8(bytes))
          throw new ReviewInputError(`Review target must use UTF-8: ${name}`);

        text = bytes.toString('utf8');
        metadata.set(opened.path, await opened.file.stat({ bigint: true }));
      }

      entries.push([name, text]);
      resolved.set(name, opened.path);
      canonical.set(opened.path, text);
    } finally {
      await opened.file.close();
    }
  }

  signal?.throwIfAborted();

  return {
    texts: Object.fromEntries(entries),
    canonical: Object.fromEntries(canonical),
    resolved,
    metadata,
  };
}

/** Escape releases a stalled creation, and the directory goes once it appears. */
export async function interruptibleDirectory(
  prefix: string,
  signal: AbortSignal | undefined,
) {
  const creating = mkdtemp(prefix);

  return interruptibleRead(() => creating, signal).catch((error: unknown) => {
    void creating
      .then((path) => rm(path, { recursive: true, force: true }))
      .catch(() => {});

    throw error;
  });
}
