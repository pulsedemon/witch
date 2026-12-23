import { createHash } from 'node:crypto';
import { relative, resolve } from 'node:path';
import { applyPatch } from 'diff';
import { runCommand } from '../repository/command.js';
import { regular, reviewGitEnv, treeEntries } from './expanded-review.js';
import type { Texts } from './review.js';

const blobId = (text: string, hex: number) =>
  createHash(hex === 64 ? 'sha256' : 'sha1')
    .update(`blob ${Buffer.byteLength(text)}\0`)
    .update(text)
    .digest('hex');

/** each file's section of a `git diff` patch by its header line. */
const sections = (patch: string) =>
  new Map(
    patch
      .split(/^(?=diff --git )/m)
      .map((section) => [section.slice(0, section.indexOf('\n')), section]),
  );

/** whether the section's hunks turn the blob its index line calls old into `text`. */
async function produces(
  root: string,
  section: string,
  text: string,
  signal: AbortSignal,
) {
  // hunk lines carry a prefix, so only the header's index line can match
  const old = /^index ([0-9a-f]{7,64})\.\./m.exec(section)?.[1];

  if (!old) return false;

  try {
    const before = /^0+$/.test(old)
      ? ''
      : (
          await runCommand(
            'git',
            ['--no-replace-objects', 'cat-file', 'blob', old],
            {
              cwd: root,
              signal,
              timeout: 60_000,
              maxBuffer: 64 * 1024 * 1024,
              env: reviewGitEnv(),
            },
          )
        ).stdout;

    return (
      applyPatch(before, section, { autoConvertLineEndings: false }) === text
    );
  } catch (error) {
    if (signal.aborted) throw error;

    // an old blob Git can't name or read, or hunks the parser rejects, leave the target inline
    return false;
  }
}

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
    for await (const [path, entry] of treeEntries(
      root,
      tip,
      signal,
      undefined,
      [...paths.values()],
    ))
      entries.set(path, entry);
  } catch (error) {
    if (signal.aborted) throw error;

    // staging reads the same tree next and owns the refusal for a commit Git can't read
    return [];
  }

  const parts = sections(patch);
  const staged: string[] = [];

  for (const [name, path] of paths) {
    const entry = entries.get(path);
    const text = texts[name]!;
    const section = parts.get(`diff --git a/${path} b/${path}`);

    if (
      entry &&
      section &&
      regular(entry.mode) &&
      blobId(text, entry.oid.length) === entry.oid &&
      (await produces(root, section, text, signal))
    )
      staged.push(name);
  }

  return staged;
}
