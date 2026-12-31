import { isUtf8 } from 'node:buffer';
import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { posix } from 'node:path';
import { temporaryIndex } from './index-files.js';
import { mergeIndex, type Passage } from './merge.js';
import type { Workspace } from './workspace.js';
import type { Memory } from './memory.js';
import { indexNote } from './names.js';

export interface ConflictPassage extends Passage {
  id: number;
  file: number;
  index: boolean;
}

export type Reconcile = (
  passages: ConflictPassage[],
  signal: AbortSignal,
) => Promise<string[] | undefined>;

export interface Attempt {
  run: (passages: ConflictPassage[]) => Promise<string[] | undefined>;
  cancelled: () => boolean;
}

/** all replays in a publication share one budget, starting with the first agent call. */
export function publicationAttempt(
  agent: Reconcile,
  stop: AbortSignal,
): Attempt {
  let deadline: AbortSignal | undefined;

  return {
    cancelled: () => deadline?.aborted ?? false,
    async run(passages) {
      deadline ??= AbortSignal.any([stop, AbortSignal.timeout(60_000)]);

      if (deadline.aborted) return;

      try {
        const result = await agent(passages, deadline);

        if (!deadline.aborted) return result;
      } catch {
        // an unavailable agent leaves the original conflict for manual recovery.
        return;
      }
    },
  };
}

async function changedFiles(
  { memory, root }: Workspace,
  from: string,
  to: string,
  filter: string[] = [],
) {
  return (
    await memory.git(root, [
      'diff',
      '--no-renames',
      ...filter,
      '--name-only',
      '-z',
      from,
      to,
      '--',
    ])
  )
    .split('\0')
    .filter(Boolean);
}

export async function previewDiff(
  workspace: Workspace,
  parent: string,
  snapshot: string,
  base: string,
  head: string,
) {
  const indexes = async (from: string, to: string) => {
    const paths = (await changedFiles(workspace, from, to)).filter(
      (path) => posix.basename(path) === indexNote,
    );

    return paths.length ? workspace.patch([from, to], paths) : '';
  };

  const stopped = await workspace.patch([parent, snapshot]);
  const decision = await indexes(base, head);

  if (!decision || decision === (await indexes(parent, snapshot)))
    return stopped;

  return (
    'Stopped save:\n' + stopped + '\nIndex changes for Keep Mine:\n' + decision
  );
}

function isText(bytes: Buffer) {
  return !bytes.includes(0) && isUtf8(bytes);
}

/** the same literal paths and inputs govern both the preview and Keep Mine. */
export async function indexMerges(
  workspace: Workspace,
  base: string,
  head: string,
  latest: string,
  keepMine: boolean,
) {
  const { memory, root } = workspace;

  const changed = async (revision: string) =>
    (
      await changedFiles(workspace, base, revision, ['--diff-filter=AM'])
    ).filter((path) => posix.basename(path) === indexNote);

  const mine = new Set(await changed(head));
  const results = new Map<string, string>();

  const read = async (revision: string, path: string) =>
    (await memory.run(root, ['cat-file', 'blob', revision + ':' + path]))
      .stdout;

  for (const path of await changed(latest)) {
    if (!mine.has(path)) continue;

    const entry = await memory.git(root, [
      '--literal-pathspecs',
      'ls-tree',
      '-z',
      base,
      '--',
      path,
    ]);

    // a replaced directory has no base file, just like an add/add in replay.
    const original = /^\d+ blob /.test(entry)
      ? await read(base, path)
      : undefined;

    const accepted = await read(latest, path);
    const local = await read(head, path);

    if ([original, accepted, local].some((b) => b && !isText(b))) continue;

    const merged = mergeIndex(
      original?.toString(),
      accepted.toString(),
      local.toString(),
      keepMine,
    );

    if (merged !== undefined) results.set(path, merged);
  }

  return results;
}

/** git caps the conflict count at 127 and refuses binary content with 255. */
const conflictCounts = Array.from({ length: 128 }, (_, count) => count);
const marker = /^(?:<<<<<<<|\|\|\|\|\|\|\||=======|>>>>>>>)(?:\s|$)/m;
const frontmatter = /^---\r?$/m;

function conflicts(
  text: string,
  label: string,
  count: number,
  replace: (part: Passage) => string,
) {
  const lines = text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  const output: string[] = [];
  let found = 0;
  let i = 0;

  const until = (end: string) => {
    const start = i;

    while (i < lines.length && lines[i]!.replace(/\r?\n$/, '') !== end) i++;

    if (i === lines.length) return;

    return lines.slice(start, i++).join('');
  };

  while (i < lines.length) {
    const line = lines[i++]!;

    if (line.replace(/\r?\n$/, '') !== '<<<<<<< ' + label) {
      output.push(line);

      continue;
    }

    const accepted = until('||||||| ' + label);
    const base = until('=======');
    const mine = until('>>>>>>> ' + label);

    if (
      accepted === undefined ||
      base === undefined ||
      mine === undefined ||
      /^=======\r?$/m.test(mine)
    )
      return;

    output.push(replace({ base, accepted, mine }));
    found++;
  }

  if (found === count) return output.join('');
}

function header(text: string) {
  if (!/^---(?:\r?\n|$)/.test(text)) return '';

  // warning metadata splits only on LF and CRLF. multiline anchors also match Unicode separators.
  const end = /\n---(?=\r?\n|$)/.exec(text);

  return end ? text.slice(0, end.index + end[0].length) : text;
}

export async function resolveNotes(
  memory: Memory,
  root: string,
  entries: string[],
  attempt?: { run: Attempt['run']; snapshot: string; accepted: string },
) {
  const stages = new Map<string, Map<string, string>>();
  const resolved = new Map<string, string>();
  const drafts = new Map<string, string>();
  const lastEol = new Map<string, string>();
  const passages: ConflictPassage[] = [];
  const label = randomUUID();
  const failed = { complete: false, resolved };

  const write = async (text: string) =>
    (
      await memory.git(root, ['hash-object', '-w', '--stdin'], { input: text })
    ).trim();

  const read = async (blob: string) => {
    const { stdout } = await memory.run(root, ['cat-file', 'blob', blob]);

    return isText(stdout) ? stdout.toString() : undefined;
  };

  let safe = true;

  for (const entry of entries) {
    const [, mode, blob, stage, path] = /^(\d+) (\S+) (\d)\t(.*)$/s.exec(
      entry,
    )!;

    if (mode !== '100644' && mode !== '100755') {
      safe = false;

      continue;
    }

    stages.set(path!, (stages.get(path!) ?? new Map()).set(stage!, blob!));
  }

  if (!stages.size) return failed;

  for (const [path, blobs] of stages) {
    const [base, ours, theirs] = ['1', '2', '3'].map((s) => blobs.get(s));

    if (!ours || !theirs) continue;

    const index = posix.basename(path) === indexNote;
    const start = passages.length;

    const capture = (part: Passage) => {
      const id = passages.length;
      passages.push({ id, file: drafts.size, index, ...part });

      const eol =
        part.mine.endsWith('\r\n') || part.accepted.endsWith('\r\n')
          ? '\r\n'
          : '\n';

      return label + id + eol;
    };

    let draft: string | undefined;

    if (!index && base) {
      const diff = await memory.run(
        root,
        [
          'merge-file',
          '--object-id',
          '-p',
          '--diff3',
          '-L',
          label,
          '-L',
          label,
          '-L',
          label,
          ours,
          base,
          theirs,
        ],
        { codes: [...conflictCounts, 255] },
      );

      if (diff.code === 255 || diff.stdout.includes(0)) continue;

      // Git can union additions byte for byte. only the markers need decoding.
      const utf8 = isUtf8(diff.stdout);

      draft = conflicts(
        diff.stdout.toString(utf8 ? 'utf8' : 'latin1'),
        label,
        diff.code,
        capture,
      );

      if (draft === undefined) continue;

      if (passages.slice(start).every((part) => !part.base)) {
        passages.length = start;

        const union = await memory.run(
          root,
          ['merge-file', '--object-id', '--union', ours, base, theirs],
          { codes: conflictCounts },
        );

        resolved.set(path, union.stdout.toString().trim());

        continue;
      }

      if (!utf8) continue;
    }

    if (!index && (!attempt || !path.endsWith('.md'))) continue;

    const [original, accepted, mine] = await Promise.all([
      base ? read(base) : '',
      read(ours),
      read(theirs),
    ]);

    if (original === undefined || accepted === undefined || mine === undefined)
      continue;

    if (index) {
      draft = mergeIndex(original, accepted, mine, capture)!;

      if (passages.length === start) {
        resolved.set(path, await write(draft));

        continue;
      }
    } else if (!base) draft = capture({ base: '', accepted, mine });

    if (!draft || !attempt) continue;

    const prefix = header(original);

    if (
      header(accepted) !== prefix ||
      header(mine) !== prefix ||
      header(draft) !== prefix ||
      [original, accepted, mine].some((text) => marker.test(text))
    )
      continue;

    const open = !accepted.endsWith('\n') && !mine.endsWith('\n');

    const last = open
      ? new RegExp('(\\r?\\n)?' + label + '\\d+(\\r?\\n)$').exec(draft)
      : null;

    drafts.set(path, last ? draft.slice(0, -last[2]!.length) : draft);

    if (last)
      lastEol.set(
        path,
        last[1] ?? (/\r\n/.test(accepted + mine) ? '\r\n' : '\n'),
      );
  }

  if (!safe || resolved.size + drafts.size !== stages.size) return failed;

  if (drafts.size && attempt) {
    if (
      !(await agentEdits(
        memory,
        root,
        attempt.snapshot,
        attempt.accepted,
        [...drafts.keys()],
        stages,
      ))
    )
      return failed;

    const replacements = await attempt.run(passages);

    if (
      !replacements ||
      replacements.length !== passages.length ||
      replacements.some(
        (text) =>
          !text.isWellFormed() ||
          text.includes('\0') ||
          marker.test(text) ||
          frontmatter.test(text),
      )
    )
      return failed;

    const combined = new Map(resolved);

    for (const [path, draft] of drafts) {
      const text = draft.replace(
        new RegExp(label + '(\\d+)(\\r?\\n|$)', 'g'),
        (_, id: string, eol: string) => {
          const replacement = replacements[Number(id)]!;

          if (!replacement) return '';

          return (
            replacement
              .replace(/\r?\n$/, '')
              .replace(/\r?\n/g, eol || lastEol.get(path)!) + eol
          );
        },
      );

      if (header(text) !== header(draft)) return failed;

      combined.set(path, await write(text));
    }

    return { complete: true, resolved: combined };
  }

  return { complete: true, resolved };
}

const agentSave =
  /^chore\(memory\): save \S+ notes\n\nconversation: \S+\nturn: \S+\n*$/;

async function agentEdits(
  memory: Memory,
  root: string,
  snapshot: string,
  accepted: string,
  paths: string[],
  stages: Map<string, Map<string, string>>,
) {
  const message = await memory.git(root, [
    'show',
    '-s',
    '--format=%B',
    snapshot,
  ]);

  if (!agentSave.test(message)) return false;

  const base = (
    await memory.git(root, ['merge-base', accepted, snapshot])
  ).trim();

  const history = (revision: string, name: string, format: string) =>
    memory.git(root, [
      '--literal-pathspecs',
      'log',
      '--follow',
      '--find-renames',
      '--format=' + format,
      '-z',
      revision,
      '--',
      name,
    ]);

  for (const [stage, revision, tip] of [
    ['2', accepted, accepted],
    ['3', snapshot, 'HEAD'],
  ] as const) {
    const tree = await memory.git(root, ['ls-tree', '-r', '-z', revision]);
    const names = new Map<string, string[]>();

    for (const entry of tree.split('\0')) {
      const tab = entry.indexOf('\t');

      if (tab < 0) continue;

      const blob = entry.slice(0, tab).split(' ')[2]!;
      const list = names.get(blob) ?? [];
      list.push(entry.slice(tab + 1));
      names.set(blob, list);
    }

    // a rewritten move can span saves, including local saves still waiting for replay.
    const deleted = (
      await memory.git(root, [
        'log',
        '--find-renames',
        '--diff-filter=D',
        '--name-only',
        '--format=',
        '-z',
        base + '..' + tip,
        '--',
      ])
    )
      .split('\0')
      .filter(Boolean);

    for (const path of paths) {
      const candidates = names.get(stages.get(path)!.get(stage)!);

      const name = candidates?.includes(path)
        ? path
        : candidates?.length === 1
          ? candidates[0]
          : undefined;

      if (!name) return false;

      const saves = (
        await history(base + '..' + revision, name, '%H%x00%B')
      ).split('\0');

      const last = saves[0];

      if (!last) return false;

      for (let i = 1; i < saves.length; i += 2)
        if (!agentSave.test(saves[i]!)) return false;

      if (!deleted.length) continue;

      // a file created after the last edit could not supply its wording.
      const later = new Set(
        (await memory.git(root, ['rev-list', last + '..' + tip, '--']))
          .trim()
          .split('\n'),
      );

      for (const source of deleted) {
        const changes = await history(tip, source, '%H');

        if (!changes || changes.split('\0').some((id) => id && !later.has(id)))
          return false;
      }
    }
  }

  return true;
}

export async function resolvedTree(
  memory: Memory,
  root: string,
  tree: string,
  resolved: Map<string, string>,
) {
  const env = {
    GIT_INDEX_FILE: await temporaryIndex(memory, root),
  };

  try {
    await memory.git(root, ['read-tree', tree], { env });
    const updates: string[] = [];

    const entries = await memory.git(root, ['ls-files', '--stage', '-z'], {
      env,
    });

    for (const entry of entries.split('\0')) {
      const tab = entry.indexOf('\t');
      const path = entry.slice(tab + 1);
      const blob = resolved.get(path);

      if (blob)
        updates.push(
          `${entry.slice(0, entry.indexOf(' '))} ${blob}\t${path}\0`,
        );
    }

    if (updates.length !== resolved.size)
      throw new Error(
        'Could not locate every conflicting note in the merge tree',
      );

    await memory.git(root, ['update-index', '-z', '--index-info'], {
      env,
      input: updates.join(''),
    });

    return (await memory.git(root, ['write-tree'], { env })).trim();
  } finally {
    await rm(env.GIT_INDEX_FILE, { force: true });
  }
}
