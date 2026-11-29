import { isUtf8 } from 'node:buffer';
import { constants } from 'node:fs';
import { mkdtemp, realpath, rm, stat, writeFile } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { z } from 'zod';
import {
  beforeDeadline,
  NativeStopTimeout,
  stopDeadline,
  stopOptions,
} from '../../agents/shutdown.js';
import { identify, sameIdentity } from '../../persistence/directories.js';
import type { Identity } from '../../persistence/directories.js';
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
  { allowHardLinks = false } = {},
) {
  const resolved = await reviewPath(path, roots, control);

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

export async function readBytes(file: FileHandle, capacity: number) {
  const buffer = Buffer.allocUnsafe(capacity);
  let offset = 0;

  while (offset < capacity) {
    const { bytesRead } = await file.read(buffer, offset, capacity - offset);

    if (!bytesRead) break;

    offset += bytesRead;
  }

  return buffer.subarray(0, offset);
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

export interface TargetSnapshot {
  texts: Readonly<Record<string, string>>;
  canonical: Readonly<Record<string, string>>;
}

export async function snapshotTargets(
  cwd: string,
  files: readonly string[],
  roots: readonly string[],
  signal?: AbortSignal,
  control?: string,
): Promise<TargetSnapshot> {
  const entries: [string, string][] = [];
  const canonical = new Map<string, string>();

  for (const name of files) {
    signal?.throwIfAborted();
    const opened = await openReviewFile(resolve(cwd, name), roots, control);

    try {
      let text = canonical.get(opened.path);

      if (text === undefined) {
        const bytes = await opened.file.readFile({ signal });

        if (!isUtf8(bytes))
          throw new ReviewInputError(`Review target must use UTF-8: ${name}`);

        text = bytes.toString('utf8');
      }

      entries.push([name, text]);
      canonical.set(opened.path, text);
    } finally {
      await opened.file.close();
    }
  }

  signal?.throwIfAborted();

  return {
    texts: Object.fromEntries(entries),
    canonical: Object.fromEntries(canonical),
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

export async function withTargetSnapshots<T>(
  directory: string,
  texts: TargetSnapshot['texts'],
  run: (files: Readonly<Record<string, string>>) => Promise<T>,
  signal?: AbortSignal,
) {
  signal?.throwIfAborted();

  const staged = await interruptibleDirectory(
    join(directory, 'targets-'),
    signal,
  );

  try {
    const files: [string, string][] = [];
    const copies = new Map<string, string>();

    for (const [name, text] of Object.entries(texts)) {
      signal?.throwIfAborted();
      let path = copies.get(text);

      if (!path) {
        path = join(staged, `target-${copies.size}.txt`);
        const copy = path;

        await interruptibleRead(
          // exclusive, so a link planted in agent-writable scratch is never followed
          () => writeFile(copy, text, { mode: 0o600, flag: 'wx', signal }),
          signal,
        );

        copies.set(text, path);
      }

      files.push([name, path]);
    }

    signal?.throwIfAborted();

    return await run(Object.fromEntries(files));
  } finally {
    const removing = rm(staged, { recursive: true, force: true });

    // cancellation still cleans up, but a stalled removal is left running after Escape or the stop deadline
    if (signal?.aborted)
      await beforeDeadline(
        removing,
        stopDeadline(stopOptions(signal)?.deadline),
      ).catch((error: unknown) => {
        if (!(error instanceof NativeStopTimeout)) throw error;
      });
    else await interruptibleRead(() => removing, signal);
  }
}
