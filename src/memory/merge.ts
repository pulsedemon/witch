import { diffArrays } from 'diff';

/** one side's replacement of base lines `start` to `end`; an insertion has `start === end`. */
interface Edit {
  start: number;
  end: number;
  lines: string[];
}

/** each line with its own ending, so CRLF and a missing final newline pass through. */
const split = (text: string) => text.match(/[^\n]*\n|[^\n]+$/g) ?? [];

function edits(base: string[], side: string[]): Edit[] {
  const result: Edit[] = [];
  let position = 0;
  let current: Edit | undefined;

  for (const change of diffArrays(base, side)) {
    if (!change.added && !change.removed) {
      position += change.count;
      current = undefined;

      continue;
    }

    if (!current) {
      current = { start: position, end: position, lines: [] };
      result.push(current);
    }

    if (change.removed) current.end = position += change.count;
    else current.lines.push(...change.value);
  }

  return result;
}

const insertion = (edit: Edit) => edit.start === edit.end;

/** edits that share a base line, or an insertion strictly inside the other's range. edits that only touch don't clash. */
function clash(a: Edit, b: Edit): boolean {
  if (insertion(a)) return b.start < a.start && a.start < b.end;

  if (insertion(b)) return a.start < b.start && b.start < a.end;

  return a.start < b.end && b.start < a.end;
}

const same = (a: Edit, b: Edit) =>
  a.start === b.start &&
  a.end === b.end &&
  a.lines.length === b.lines.length &&
  a.lines.every((line, index) => line === b.lines[index]);

/**
 * a three-way merge of MEMORY.md by line: a change only one side made applies even beside the other side's, and lines
 * both sides inserted at one place are all kept, the accepted side's first and a shared line once. a base line both
 * sides changed differently returns undefined, or with `keepMine` takes mine.
 */
export function mergeIndex(
  base: string | undefined,
  accepted: string,
  mine: string,
  keepMine = false,
): string | undefined {
  const original = split(base ?? '');
  const fromAccepted = edits(original, split(accepted));
  const fromMine = edits(original, split(mine));
  const merged: string[] = [];
  let position = 0;
  let i = 0;
  let j = 0;

  const apply = (edit: Edit, lines = edit.lines) => {
    merged.push(...original.slice(position, edit.start), ...lines);
    position = edit.end;
  };

  while (i < fromAccepted.length || j < fromMine.length) {
    const a = fromAccepted[i];
    const m = fromMine[j];

    if (a && m) {
      if (insertion(a) && insertion(m) && a.start === m.start) {
        apply(a, [
          ...a.lines,
          ...m.lines.filter((line) => !a.lines.includes(line)),
        ]);

        i++;
        j++;

        continue;
      }

      if (same(a, m)) {
        apply(m);
        i++;
        j++;

        continue;
      }

      if (clash(a, m)) {
        if (!keepMine) return undefined;

        i++;

        continue;
      }
    }

    // an insertion goes before a range that starts at the same line
    if (
      a &&
      (!m || a.start < m.start || (a.start === m.start && insertion(a)))
    ) {
      apply(a);
      i++;
    } else {
      apply(m!);
      j++;
    }
  }

  merged.push(...original.slice(position));

  return merged.join('');
}

/** an index with each non-blank line of `added` it lacks appended once, in its own line endings. */
export function mergeLines(index: string, added: string): string {
  const eol = index.includes('\r\n') ? '\r\n' : '\n';
  const present = new Set(index.split(/\r?\n/));

  const missing = [...new Set(added.split(/\r?\n/))].filter(
    (line) => line.trim() && !present.has(line),
  );

  if (!missing.length) return index;

  let end = index.length;

  while (end > 0 && index[end - 1] === '\n') {
    end--;

    if (end > 0 && index[end - 1] === '\r') end--;
  }

  const kept = index.slice(0, end);

  return `${kept ? `${kept}${eol}` : ''}${missing.join(eol)}${eol}`;
}

/** `git merge-file` exits with its conflict count, capped at 127. */
export const conflictCounts = Array.from({ length: 128 }, (_, count) => count);

/**
 * whether each of a diff3 merge's `conflicts` hunks has an empty base. a separator line in the replayed side's
 * addition makes the hunk ambiguous, so it counts as a change.
 */
export function onlyAdditions(
  merged: string,
  label: string,
  conflicts: number,
): boolean {
  const lines = merged.split('\n');
  let hunks = 0;

  for (const [index, line] of lines.entries()) {
    if (line !== `||||||| ${label}`) continue;

    const end = lines.indexOf(`>>>>>>> ${label}`, index);
    const hunk = lines.slice(index + 1, end);

    if (hunk.lastIndexOf('=======') !== 0) return false;

    hunks++;
  }

  return hunks === conflicts;
}
