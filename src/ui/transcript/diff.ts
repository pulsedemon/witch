import { diffArrays } from 'diff';
import stringWidth from 'string-width';
import stripAnsi from 'strip-ansi';
import { shortPath } from '../../agents/tool-title.js';
import type { FileDiff } from '../../agents/types.js';
import { hyperlink, oneLine, plain } from '../links.js';
import type { Span } from './syntax.js';
import { languageOf, syntaxSpans } from './syntax.js';
import { normalizeText, wrapLines, wrapSourceLines } from '../wrap.js';
import type { WrappedLines, WrappedRow } from '../wrap.js';
import {
  colors,
  diffAdded,
  diffAddedMarker,
  diffAddedWord,
  diffRemoved,
  diffRemovedMarker,
  diffRemovedWord,
} from '../theme.js';

const preview = 10;

export function canExpandDiff(files: readonly FileDiff[]): boolean {
  return files.some((file) => {
    if (file.kind === 'update') return false;

    let lines = 0;

    for (const hunk of file.hunks)
      for (const line of hunk.lines)
        if (['+', '-', ' '].includes(line[0] ?? '') && ++lines > preview)
          return true;

    return false;
  });
}

export function diffExpansionHint(full: boolean): string {
  return full ? 'CTRL+O SHOW PREVIEW' : 'CTRL+O SHOW ALL LINES';
}

const verbs = { add: 'Create', delete: 'Delete', update: 'Update' };

/** Claude Code's colors for an added or removed row: its background, its changed words' and its number's and marker's. */
const changes: Partial<
  Record<string, { line: string; word: string; marker: string }>
> = {
  '+': { line: diffAdded, word: diffAddedWord, marker: diffAddedMarker },
  '-': { line: diffRemoved, word: diffRemovedWord, marker: diffRemovedMarker },
};

interface Range {
  start: number;
  end: number;
}

interface Row {
  number: number;
  marker: string;
  code: string;
  spans: Span[];
  /** what this row changed against the row it pairs with. */
  words: Range[];
}

const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

/** word runs, whitespace runs and every other character alone, as Claude Code splits a line, never inside a grapheme. */
function tokens(text: string): string[] {
  const found: string[] = [];
  let kind: string | undefined;

  for (const { segment } of graphemes.segment(text)) {
    const next = /^[\p{L}\p{N}_]/u.test(segment)
      ? 'word'
      : /^\s/.test(segment)
        ? 'space'
        : 'other';

    if (next !== 'other' && next === kind) found[found.length - 1] += segment;
    else found.push(segment);

    kind = next;
  }

  return found;
}

/**
 * the ranges each side changed, as Claude Code finds them, or none when over 40% of their text changed.
 * token counts skip searches that cannot finish within the edit cap; order can only require more edits.
 */
function changedWords(before: string, after: string): [Range[], Range[]] {
  const maxEdits = 400;
  const oldTokens = tokens(before);
  const newTokens = tokens(after);
  let unmatched = oldTokens.length + newTokens.length;

  if (unmatched > maxEdits) {
    const counts = new Map<string, number>();

    for (const token of oldTokens)
      counts.set(token, (counts.get(token) ?? 0) + 1);

    for (const token of newTokens) {
      const count = counts.get(token) ?? 0;

      if (count) {
        counts.set(token, count - 1);
        unmatched -= 2;
      }
    }

    if (unmatched > maxEdits) return [[], []];
  }

  const parts = diffArrays(oldTokens, newTokens, { maxEditLength: maxEdits });

  if (!parts) return [[], []];

  const ranges: [Range[], Range[]] = [[], []];
  const at = [0, 0];
  let changed = 0;

  for (const part of parts) {
    const size = part.value.join('').length;
    const sides = part.removed ? [0] : part.added ? [1] : [0, 1];

    for (const side of sides) {
      if (sides.length === 1)
        ranges[side]!.push({ start: at[side]!, end: at[side]! + size });

      at[side]! += size;
    }

    if (sides.length === 1) changed += size;
  }

  return changed / (before.length + after.length) > 0.4 ? [[], []] : ranges;
}

/** each removed row with the added row at its place in the run that follows its own, as Claude Code pairs them, though a no-newline marker, which gets no row, doesn't end a run. */
function pairs(rows: readonly Row[]): [Row, Row][] {
  const paired: [Row, Row][] = [];

  for (let at = 0; at < rows.length;) {
    let removed = at;

    while (rows[removed]?.marker === '-') removed++;

    let added = removed;

    while (rows[added]?.marker === '+') added++;

    for (
      let index = 0;
      index < Math.min(removed - at, added - removed);
      index++
    )
      paired.push([rows[at + index]!, rows[removed + index]!]);

    at = Math.max(added, at + 1);
  }

  return paired;
}

/** `spans` in their colors, with what `words` covers on `background`. */
function paint(
  spans: readonly Span[],
  words: readonly Range[],
  background: string | undefined,
): string {
  let text = '';
  let at = 0;

  for (const span of spans) {
    const end = at + span.text.length;

    const cuts = words
      .flatMap((word) => [word.start, word.end])
      .filter((cut) => cut > at && cut < end);

    const starts = [at, ...cuts];

    for (const [index, start] of starts.entries()) {
      let piece = span.text.slice(start - at, (cuts[index] ?? end) - at);

      if (span.color) piece = colors.hex(span.color)(piece);

      if (
        background &&
        words.some((word) => word.start <= start && start < word.end)
      )
        piece = colors.bgHex(background)(piece);

      text += piece;
    }

    at = end;
  }

  return text;
}

/** keep the directory components that differ between paths with the same filename. */
function compactPaths(files: readonly FileDiff[], cwd: string) {
  const common = new Map<string, (string | undefined)[]>();
  const paths = new Map<string, string[]>();

  for (const file of files) {
    for (const path of [file.path, file.movePath]) {
      if (path === undefined || paths.has(path)) continue;

      const parts = oneLine(shortPath(path, cwd)).split('/');
      const name = parts.at(-1)!;
      paths.set(path, parts);
      const shared = common.get(name);

      if (!shared) {
        common.set(name, parts.slice(0, -1));

        continue;
      }

      for (const [index, part] of shared.entries())
        if (index >= parts.length - 1 || parts[index] !== part)
          shared[index] = undefined;
    }
  }

  return (path: string) => {
    const parts = paths.get(path)!;
    const shared = common.get(parts.at(-1)!)!;
    const label: string[] = [];

    for (const [index, part] of parts.entries()) {
      if (shared[index] === undefined || (parts.length === 2 && part === '.'))
        label.push(part);
      else if (index === 0 || shared[index - 1] === undefined) label.push('…');
    }

    return label.join('/');
  };
}

/** `text`'s first graphemes, or with `fromEnd` its last, that fit `width`. */
function fitting(text: string, width: number, fromEnd = false) {
  const parts = Array.from(graphemes.segment(text), ({ segment }) => segment);
  const kept: string[] = [];
  let used = 0;

  for (const part of fromEnd ? parts.reverse() : parts) {
    used += stringWidth(part);

    if (used > width) break;

    kept.push(part);
  }

  return (fromEnd ? kept.reverse() : kept).join('');
}

/** `text` clipped in its middle, so its start and end both stay. */
function middle(text: string, width: number) {
  if (stringWidth(text) <= width) return text;

  const room = Math.max(0, width - 1);

  return (
    fitting(text, Math.ceil(room / 2)) +
    '…' +
    fitting(text, Math.floor(room / 2), true)
  );
}

/** keep the whole extension when it fits beside an ellipsis and a stem character. */
function fitName(name: string, width: number) {
  if (stringWidth(name) <= width) return name;

  const dot = name.lastIndexOf('.');
  const extension = dot > 0 ? name.slice(dot) : '';
  const stem = width - stringWidth(extension);

  return extension && stem >= 2
    ? middle(name.slice(0, dot), stem) + extension
    : middle(name, width);
}

/** shorten the widest directories first, then the filename, so similar paths stay distinct. */
function fitPath(label: string, width: number) {
  const parts = label.split('/');
  const name = parts.pop()!;
  const joined = () => [...parts, name].join('/');

  // cut each directory once, widest first, by what the row still lacks
  for (const index of [...parts.keys()].sort(
    (a, b) => stringWidth(parts[b]!) - stringWidth(parts[a]!),
  )) {
    const excess = stringWidth(joined()) - width;
    const part = parts[index]!;

    if (excess <= 0) break;

    if (stringWidth(part) > 2)
      parts[index] = middle(part, Math.max(2, stringWidth(part) - excess));
  }

  if (stringWidth(joined()) <= width) return joined();

  // directories cut to stubs say less than the whole filename
  if (stringWidth(name) <= width) return name;

  const prefix = `${parts.join('/')}/`;
  const rest = width - stringWidth(prefix);
  const distinct = parts.some((part) => part !== '.' && part !== '…');

  return distinct && rest >= 3
    ? prefix + fitName(name, rest)
    : fitName(name, width);
}

function prepareFile(
  file: FileDiff,
  cwd: string,
  full: boolean,
  compactPath: ReturnType<typeof compactPaths>,
): {
  pinnedHeader: (width: number) => string;
  render: (width: number) => WrappedRow[][];
} {
  // undefined separates hunks
  const rows: (Row | undefined)[] = [];
  const whole = file.kind !== 'update';
  let added = 0;
  let removed = 0;
  let shown = 0;
  let hidden = 0;
  const top = file.hunks[0];

  const language = languageOf(
    file.movePath ?? file.path,
    top?.newStart === 1
      ? top.lines.find((line) => line[0] === ' ' || line[0] === '+')?.slice(1)
      : undefined,
  );

  for (const [index, hunk] of file.hunks.entries()) {
    if (index) rows.push(undefined);

    const drawn: Row[] = [];
    let old = hunk.oldStart;
    let now = hunk.newStart;

    for (const line of hunk.lines) {
      const marker = line[0];

      if (marker === '+') added++;
      else if (marker === '-') removed++;
      // such as jsdiff's `\ No newline at end of file`
      else if (marker !== ' ') continue;

      const number = marker === '-' ? old : now;

      if (marker !== '+') old++;

      if (marker !== '-') now++;

      if (whole && !full && shown === preview) hidden++;
      else {
        shown++;
        const code = plain(line.slice(1)).replaceAll('\r', '');

        drawn.push({
          number,
          marker,
          code,
          spans: [{ text: code }],
          words: [],
        });
      }
    }

    for (const [removed, added] of pairs(drawn))
      [removed.words, added.words] = changedWords(removed.code, added.code);

    for (const row of drawn) rows.push(row);
  }

  // removed rows stay plain, as Claude Code draws them
  const kept = rows.filter(
    (row): row is Row => row !== undefined && row.marker !== '-',
  );

  const spans = syntaxSpans(
    kept.map(({ code }) => code),
    language,
  );

  for (const [at, row] of kept.entries()) row.spans = spans[at]!;

  // a loop, since spreading every number into Math.max exceeds the argument limit
  let digits = 1;

  for (const row of rows)
    if (row) digits = Math.max(digits, String(row.number).length);

  const paths = file.movePath ? [file.path, file.movePath] : [file.path];

  const links = (label: (path: string) => string) =>
    paths.map((path) => hyperlink(label(path), path, cwd)).join(' → ');

  // a file whose lines were left out carries Git's counts, and a binary one has none
  const counts =
    file.unshown === 'binary'
      ? undefined
      : (file.unshown ?? { added, removed });

  const verb = colors.dim(file.movePath ? 'Move' : verbs[file.kind]);

  const totals = [
    ...(counts && file.kind !== 'delete'
      ? [colors.green(`+${counts.added}`)]
      : []),
    ...(counts && file.kind !== 'add'
      ? [colors.red(`-${counts.removed}`)]
      : []),
  ];

  const heading = (text: string) => [verb, text, ...totals].join(' ');
  const header = heading(links((path) => oneLine(shortPath(path, cwd))));

  const pinnedHeader = (width: number) => {
    if (stringWidth(header) <= width) return header;

    const [from, to] = paths.map(compactPath);
    const summary = heading(links(compactPath));

    if (stringWidth(summary) <= width) return summary;

    if (to === undefined)
      return links((path) => fitPath(compactPath(path), width));

    // the arrow takes three cells; a short side leaves its slack to the other
    const room = width - 3;

    const left = Math.min(
      stringWidth(from!),
      Math.max(Math.floor(room / 2), room - stringWidth(to)),
    );

    // too narrow for two readable paths, the row names where the file went
    if (Math.min(left, room - left) < 3)
      return hyperlink(fitPath(to, width), file.movePath!, cwd);

    return links((path) =>
      path === file.path ? fitPath(from!, left) : fitPath(to, room - left),
    );
  };

  const gutter = ' '.repeat(digits + 2);

  const painted = rows.map((row) => {
    if (!row) return undefined;

    const change = changes[row.marker];
    const number = String(row.number).padStart(digits);

    return {
      // tabs stay relative to the code even when narrow rows wrap its gutter.
      code: normalizeText(paint(row.spans, row.words, change?.word)),
      prefix: change
        ? colors.hex(change.marker)(`${number} ${row.marker}`)
        : `${colors.dim(number)}  `,
      background: change?.line,
    };
  });

  const render = (width: number) => {
    const lines = wrapSourceLines(header, width, true);

    for (const row of painted) {
      if (!row) {
        lines.push(...wrapSourceLines(colors.dim('...'), width));

        continue;
      }

      const numbered = width >= digits + 4;

      const code = numbered
        ? wrapLines(row.code, width - digits - 2)
        : wrapLines(row.prefix + row.code, width);

      let offset = numbered ? 0 : -stripAnsi(row.prefix).length;

      lines.push(
        code.map((part, index) => {
          const start = offset;
          offset += stripAnsi(part).length;
          const text = (numbered ? (index ? gutter : row.prefix) : '') + part;

          return {
            offset: start,
            text: row.background
              ? colors.bgHex(row.background)(
                  text + ' '.repeat(Math.max(0, width - stringWidth(text))),
                )
              : text,
          };
        }),
      );
    }

    if (hidden)
      lines.push(...wrapSourceLines(colors.dim(`… +${hidden} lines`), width));

    if (file.unshown)
      lines.push(
        ...wrapSourceLines(
          colors.dim(file.unshown === 'binary' ? '… binary' : '… not shown'),
          width,
        ),
      );

    return lines;
  };

  return { pinnedHeader, render };
}

/** a diff file's header and where its body starts and ends, exclusive of the separator after it. */
export interface DiffFile {
  /** built when asked, since only the transcript pins headers. */
  header: () => string;
  start: number;
  end: number;
}

/** like `prepareDiff`, also locating each file's body by source line for the transcript's pinned header. */
export function prepareDiffFiles(
  files: readonly FileDiff[],
  cwd: string,
  full = false,
): (width: number) => { lines: WrappedRow[][]; files: DiffFile[] } {
  const compactPath = compactPaths(files, cwd);

  const prepared = files.map((file) =>
    prepareFile(file, cwd, full, compactPath),
  );

  return (width) => {
    const lines: WrappedRow[][] = [];
    const spans: DiffFile[] = [];

    for (const [index, { pinnedHeader, render }] of prepared.entries()) {
      if (index) lines.push([{ text: '', offset: 0 }]);

      // the header is one source line, since its paths pass through `oneLine`
      const start = lines.length + 1;

      for (const line of render(width)) lines.push(line);

      spans.push({
        header: () => pinnedHeader(width),
        start,
        end: lines.length,
      });
    }

    return { lines: diffCopyRows(lines), files: spans };
  };
}

/** each source line retains its wrapped rows and offsets independently of display decorations. */
export function prepareDiff(
  files: readonly FileDiff[],
  cwd: string,
  full = false,
): (width: number) => WrappedRow[][] {
  const render = prepareDiffFiles(files, cwd, full);

  return (width) => render(width).lines;
}

/** keeps every drawn diff row separate when copied or selected as a line. */
export function diffCopyRows(lines: WrappedLines): WrappedRow[][] {
  return lines.map((rows) => rows.map((row) => ({ ...row, copyBreak: true })));
}
