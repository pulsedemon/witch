import { isUtf8 } from 'node:buffer';
import { createHash } from 'node:crypto';
import { relative, resolve } from 'node:path';
import { runCommand } from '../repository/command.js';
import { regular, reviewGitEnv } from './expanded-review.js';
import { reviewWorker, type Texts } from './review.js';

const blobId = (text: string, hex: number) =>
  createHash(hex === 64 ? 'sha256' : 'sha1')
    .update(`blob ${Buffer.byteLength(text)}\0`)
    .update(text)
    .digest('hex');

/** the most text held for one replay, in UTF-16 code units, beyond the old blob and target that cross it. */
const replayLimit = 16 * 1024 * 1024;

const git = (root: string, signal: AbortSignal, ...args: string[]) =>
  runCommand('git', ['--no-replace-objects', '--literal-pathspecs', ...args], {
    cwd: root,
    signal,
    timeout: 60_000,
    maxBuffer: 64 * 1024 * 1024,
    env: reviewGitEnv(),
  }).then(({ stdout }) => stdout);

/**
 * whether Git exited by itself, overran the buffer or never started because its arguments exceed the system limit.
 * a timeout or an unconfirmed stop must stop the review instead.
 */
const refused = (error: unknown) => {
  const { code, killed } = error as { code?: unknown; killed?: unknown };

  return (
    code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' ||
    code === 'E2BIG' ||
    (typeof code === 'number' && killed === false)
  );
};

const escapes: Record<string, number> = {
  a: 7,
  b: 8,
  t: 9,
  n: 10,
  v: 11,
  f: 12,
  r: 13,
};

/** a header line with Git's quoting of its paths undone; Git quotes a non-ASCII name unless `core.quotePath` is off. */
const unquoted = (header: string) =>
  header.replace(/"((?:[^"\\]|\\.)*)"/g, (quoted, body: string) => {
    const bytes = Buffer.concat(
      [...body.matchAll(/\\([0-7]{3})|\\(.)|[^\\]+/g)].map(
        ([part, octal, char]) =>
          octal
            ? Buffer.from([parseInt(octal, 8)])
            : char
              ? Buffer.from([escapes[char] ?? char.charCodeAt(0)])
              : Buffer.from(part),
      ),
    );

    return isUtf8(bytes) ? bytes.toString() : quoted;
  });

/** each file's section of a `git diff` patch by its header line. only LF ends a patch line, so `^` would split inside one. */
const sections = (patch: string) =>
  new Map(
    patch
      .split(/(?<![^\n])(?=diff --git )/)
      .map((section) => [
        unquoted(section.slice(0, section.indexOf('\n'))),
        section,
      ]),
  );

/** the text of the blob the section's index line calls old, when Git can read it and it is valid UTF-8. */
async function oldText(root: string, section: string, signal: AbortSignal) {
  // hunk lines carry a prefix, so only the header's index line can match
  const old = /(?<![^\n])index ([0-9a-f]{4,64})\.\./.exec(section)?.[1];

  if (!old) return;

  if (/^0+$/.test(old)) return '';

  try {
    const id = (
      await git(root, signal, 'rev-parse', '--verify', `${old}^{blob}`)
    ).trim();

    const text = await git(root, signal, 'cat-file', 'blob', id);

    // decoding replaces invalid UTF-8, where a changed byte could then compare equal to U+FFFD
    if (blobId(text, id.length) === id) return text;
  } catch (error) {
    // an old blob Git can't name or read, or one over the buffer, leaves the target inline
    if (signal.aborted || !refused(error)) throw error;
  }
}

const replaySource = `
  import { parentPort, workerData } from 'node:worker_threads';
  import { applyPatch } from ${JSON.stringify(import.meta.resolve('diff'))};
  parentPort.postMessage(workerData.map(([before, section, text]) => {
    try {
      return applyPatch(before, section, { autoConvertLineEndings: false }) === text;
    } catch {
      return false;
    }
  }));
`;

/**
 * the listed targets a brief can leave out: the commit reviewers read holds each one's frozen text as a regular file,
 * and the requester's patch has a section for that path whose hunks produce it.
 */
export async function stagedTargets(
  root: string,
  cwd: string,
  tip: string,
  texts: Texts,
  patch: string,
  signal: AbortSignal,
): Promise<string[]> {
  const paths = new Map(
    Object.keys(texts).map((name) => [
      name,
      relative(root, resolve(cwd, name)),
    ]),
  );

  const entries = new Map<string, { oid: string; mode: string }>();

  try {
    // without `-r`, a listed path that is a directory in the commit is one record, not its whole subtree
    for (const record of (
      await git(root, signal, 'ls-tree', '-z', tip, '--', ...paths.values())
    )
      .split('\0')
      .filter(Boolean)) {
      const tab = record.indexOf('\t');
      const [mode = '', , oid = ''] = record.slice(0, tab).split(' ');
      entries.set(record.slice(tab + 1), { oid, mode });
    }
  } catch (error) {
    if (signal.aborted || !refused(error)) throw error;

    // staging reads the same tree next and owns the refusal for a commit Git can't read
    return [];
  }

  const parts = sections(patch);
  const staged: string[] = [];
  let replays: [name: string, before: string, section: string][] = [];
  let held = 0;

  // a small patch can replay against a large blob, so the hunks apply off the coordinator thread
  const replay = async () => {
    if (!replays.length) return;

    const produced = await reviewWorker<boolean[]>(
      'patch replay',
      replaySource,
      replays.map(([name, before, section]) => [before, section, texts[name]!]),
      signal,
    );

    staged.push(
      ...replays.filter((_, index) => produced[index]).map(([name]) => name),
    );

    replays = [];
    held = 0;
  };

  for (const [name, path] of paths) {
    const entry = entries.get(path);
    const section = parts.get(`diff --git a/${path} b/${path}`);

    if (
      !entry ||
      !section ||
      !regular(entry.mode) ||
      blobId(texts[name]!, entry.oid.length) !== entry.oid
    )
      continue;

    const before = await oldText(root, section, signal);

    if (before === undefined) continue;

    replays.push([name, before, section]);
    held += before.length + texts[name]!.length;

    if (held > replayLimit) await replay();
  }

  await replay();

  return staged;
}
