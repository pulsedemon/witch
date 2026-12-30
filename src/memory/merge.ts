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
    else for (const line of change.value) current.lines.push(line);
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

/**
 * `side` with each removal cut back by its overlaps with `other`'s edits, both in base order. an overlap is cut only
 * when all of it fits in the lines that edit still removes beyond those it adds, since which removed line an added one
 * rewords isn't recorded. an overlap that doesn't fit stays whole, for the merge to find the clash.
 */
function unshared(side: Edit[], other: Edit[]): Edit[] {
  const spare = other.map((edit) => edit.end - edit.start - edit.lines.length);
  let first = 0;

  return side.flatMap((edit) => {
    if (edit.lines.length) return [edit];

    while (first < other.length && other[first]!.end <= edit.start) first++;

    const pieces: Edit[] = [];
    let start = edit.start;

    for (
      let index = first;
      index < other.length && other[index]!.start < edit.end;
      index++
    ) {
      const covering = other[index]!;

      const overlap =
        Math.min(edit.end, covering.end) - Math.max(start, covering.start);

      if (overlap <= 0 || overlap > spare[index]!) continue;

      spare[index]! -= overlap;

      if (start < covering.start)
        pieces.push({ start, end: covering.start, lines: [] });

      start = covering.end;
    }

    if (start < edit.end) pieces.push({ start, end: edit.end, lines: [] });

    return pieces;
  });
}

const same = (a: Edit, b: Edit) =>
  a.start === b.start &&
  a.end === b.end &&
  a.lines.length === b.lines.length &&
  a.lines.every((line, index) => line === b.lines[index]);

export interface Passage {
  base: string;
  accepted: string;
  mine: string;
}

type Resolution = boolean | ((passage: Passage) => string);

/** read successive passages before unshared trims deletions both sides made. */
function passages(original: string[], side: Edit[]) {
  let first = 0;

  return (start: number, end: number) => {
    while (first < side.length && side[first]!.end <= start) first++;

    let text = '';

    for (let i = first; i < side.length && side[i]!.start < end; i++) {
      const edit = side[i]!;
      text += original.slice(start, edit.start).join('') + edit.lines.join('');
      start = edit.end;
    }

    return text + original.slice(start, end).join('');
  };
}

/**
 * keep mine needs another pass for removals that yielded to a dropped edit.
 * a callback resolves the whole overlapping group in one pass.
 */
function combine(
  original: string[],
  fromAccepted: Edit[],
  fromMine: Edit[],
  keepMine: boolean | ((start: number, end: number) => string),
) {
  const merged: string[] = [];
  const clashing = new Set<Edit>();
  let position = 0;
  let i = 0;
  let j = 0;

  // pushed one at a time: a spread of a long unchanged run passes more arguments than a call takes
  const unchanged = (end: number) => {
    for (; position < end; position++) merged.push(original[position]!);
  };

  const apply = (edit: Edit, lines = edit.lines) => {
    unchanged(edit.start);

    for (const line of lines) merged.push(line);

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

        if (typeof keepMine === 'function') {
          i++;
          j++;
          const start = Math.min(a.start, m.start);
          let end = Math.max(a.end, m.end);

          // an edit can span several changes on the other side.
          while (
            (fromAccepted[i]?.start ?? Infinity) < end ||
            (fromMine[j]?.start ?? Infinity) < end
          ) {
            if ((fromAccepted[i]?.start ?? Infinity) < end)
              end = Math.max(end, fromAccepted[i++]!.end);

            if ((fromMine[j]?.start ?? Infinity) < end)
              end = Math.max(end, fromMine[j++]!.end);
          }

          apply({ start, end, lines: [keepMine(start, end)] });

          continue;
        }

        clashing.add(a);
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

  unchanged(original.length);
  const eol = merged.some((line) => line.endsWith('\r\n')) ? '\r\n' : '\n';

  // one side's last line, left without a line ending, can land ahead of lines the other side added
  const lines = merged.map((line, index) =>
    index < merged.length - 1 && !line.endsWith('\n') ? line + eol : line,
  );

  return { merged: lines.join(''), clashing };
}

/**
 * a three-way merge of MEMORY.md by line: a change only one side made applies even beside the other side's, and lines
 * both sides inserted at one place are all kept, the accepted side's first and a shared line once. one side's removal
 * yields to the other side's overlapping edit within that edit's net removal, so a line both removed stays removed.
 * any other base line both sides changed differently returns undefined, or with `keepMine` takes mine there and
 * merges the rest as before. a callback replaces just the remaining clashes.
 */
export function mergeIndex(
  base: string | undefined,
  accepted: string,
  mine: string,
  keepMine: Resolution = false,
): string | undefined {
  const original = split(base ?? '');
  const acceptedEdits = edits(original, split(accepted));
  const mineEdits = edits(original, split(mine));
  let fromAccepted = unshared(acceptedEdits, mineEdits);
  const readAccepted = passages(original, acceptedEdits);
  const readMine = passages(original, mineEdits);

  const resolve =
    typeof keepMine === 'function'
      ? (start: number, end: number) =>
          keepMine({
            base: original.slice(start, end).join(''),
            accepted: readAccepted(start, end),
            mine: readMine(start, end),
          })
      : keepMine;

  for (;;) {
    const combined = combine(
      original,
      fromAccepted,
      unshared(mineEdits, fromAccepted),
      resolve,
    );

    if (!combined?.clashing.size) return combined?.merged;

    // a removal of mine that yielded to an edit dropped here applies again on the next pass
    fromAccepted = fromAccepted.filter((edit) => !combined.clashing.has(edit));
  }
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
