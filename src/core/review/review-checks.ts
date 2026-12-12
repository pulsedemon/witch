import { realpath } from 'node:fs/promises';
import { dirname, extname, join, relative, resolve } from 'node:path';
import { decodeHTMLStrict } from 'entities';
import { gone, unlessGone } from '../../persistence/json.js';
import { gitIn, topLevel } from '../repository/checkout-git.js';
import {
  insideDirectory,
  interruptibleRead,
  openReviewFile,
  ReviewInputError,
} from './review-files.js';
import type { TargetSnapshot } from './review-files.js';
import {
  checkWriting,
  committedReference,
  interruptsWithHtml,
  htmlBlockEnd,
  blankHtmlEnd,
  quotePrefix,
  lineCount,
  leadingSpaces,
} from './review.js';

export interface CheckFailure {
  file: string;
  line: number;
  message: string;
}

/** the files a cited range's bracket walk understands; other languages' comments and closers would miscount. */
const scripts = new Set([
  '.ts',
  '.tsx',
  '.mts',
  '.cts',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
]);

const identifier = /^[A-Za-z_$][\w$]*(\.[A-Za-z_$][\w$]*)*(\(\))?$/;
const citation = /^([^\s:`]+):(\d+)(?:-(\d+))?$/;

type Fail = (line: number, message: string) => void;

/** link anchors, cited ranges, quoted identifiers and the fixed writing rules in each markdown target, before any reviewer reads it. */
export async function checkTargets(
  cwd: string,
  snapshot: TargetSnapshot,
  scope: {
    root?: string;
    signal?: AbortSignal;
    control?: string;
    commit?: string;
  } = {},
): Promise<CheckFailure[]> {
  const { signal } = scope;

  const targets = Object.entries(snapshot.texts).filter(
    ([file]) => extname(file).toLowerCase() === '.md',
  );

  signal?.throwIfAborted();

  if (!targets.length) return [];

  const repository = await repositoryOf(cwd, scope);

  const root =
    scope.root ??
    (await interruptibleRead(() => realpath(repository.root), signal));

  const references = new Map<string, Promise<string | undefined>>();

  const cache = new Map<string, ReturnType<typeof readText>>(
    Object.entries(scope.commit ? {} : snapshot.canonical).map(
      ([path, text]) => [path, Promise.resolve(text)],
    ),
  );

  for (const [file, text] of Object.entries(snapshot.texts))
    cache.set(resolve(cwd, file), Promise.resolve(text));

  const local = async (path: string, readContent = true) => {
    const cached = cache.get(path);

    if (cached && (readContent || !scope.commit || (await cached) !== null))
      return cached;

    const text = scope.commit
      ? committedReference(
          root,
          scope.commit,
          relative(root, path),
          readContent,
          signal,
        ).then((result) =>
          result && 'text' in result
            ? result.text
            : result === null
              ? null
              : undefined,
        )
      : readText(path, { ...scope, root }, readContent);

    if (readContent) cache.set(path, text);

    return text;
  };

  const reference = (target: string) => {
    if (cache.has(target)) return target;

    if (
      !insideDirectory(repository.root, target) &&
      !insideDirectory(root, target)
    )
      return;

    if (scope.commit) return target;

    let path = references.get(target);

    if (!path) {
      path = unlessGone(interruptibleRead(() => realpath(target), signal)).then(
        (resolved) =>
          resolved && !insideDirectory(root, resolved)
            ? undefined
            : (resolved ?? target),
      );

      references.set(target, path);
    }

    return path;
  };

  const failures: CheckFailure[] = [];

  for (const [file, text] of targets) {
    signal?.throwIfAborted();
    const path = resolve(cwd, file);
    const lines = text.split('\n');
    const quotedLines = new Set<number>();
    const parsed = markdownLines(lines, quotedLines);

    for (const [index, { parts, links, prose }] of parsed.entries()) {
      const fail: Fail = (number, message) =>
        failures.push({ file, line: number, message });

      const number = index + 1;

      const cite = (
        shown: string,
        content: string,
        start: number,
        end: number,
        name: string | undefined,
      ): void => {
        if (!checkRange(shown, content, start, end, fail, number)) return;

        if (name)
          checkIdentifier(name, shown, content, start, end, fail, number);
      };

      for (const link of links) {
        signal?.throwIfAborted();
        const target = resolveLink(link.target, path, repository);

        if (!target) continue;

        const shown =
          'revision' in target ? target.path : relative(cwd, target.path);

        // an empty fragment and #top go to the top of any page
        const anchor = link.anchor?.toLowerCase() === 'top' ? '' : link.anchor;
        const range = anchor && /^L(\d+)(?:-L(\d+))?$/.exec(anchor);

        const heading =
          !!anchor && !range && extname(target.path).toLowerCase() === '.md';

        const readContent = !!range || heading;
        let content: string;

        if ('revision' in target) {
          const read = await committedReference(
            repository.root,
            target.revision,
            target.path,
            readContent,
            signal,
          );

          if (read === null)
            fail(number, `link target ${shown} is not a regular file`);

          if (!read) continue;

          if ('missing' in read) {
            fail(number, `link target ${shown} does not exist`);

            continue;
          }

          content = read.text;
        } else {
          const path = await reference(target.path);

          if (!path) continue;

          const read = await local(path, readContent);

          if (read == null) {
            if (read === undefined)
              fail(number, `link target ${shown} does not exist`);
            else if (scope.commit)
              fail(number, `link target ${shown} is not a regular file`);

            continue;
          }

          content = read;
        }

        if (range) {
          const start = Number(range[1]);
          const end = Number(range[2] ?? range[1]);
          cite(shown, content, start, end, quoted(link.text));
        } else if (heading && !anchors(content).has(anchor!))
          fail(number, `no heading in ${shown} has the anchor #${anchor}`);
      }

      for (const [position, part] of parts.entries()) {
        signal?.throwIfAborted();
        const cited = part.code ? citation.exec(part.text) : null;

        if (!cited) continue;

        const target = resolve(cwd, cited[1]!);
        const path = await reference(target);

        if (!path) continue;

        const content = await local(path);

        if (content === null && scope.commit)
          fail(number, `citation target ${cited[1]} is not a regular file`);

        if (content == null) continue;

        const start = Number(cited[2]);
        const end = Number(cited[3] ?? cited[2]);
        const shown = relative(cwd, target);
        cite(shown, content, start, end, citedName(parts, position));
      }

      if (!quotedLines.has(index)) checkWriting(prose, fail, number);
    }
  }

  return failures;
}

/** visible prose after removing code blocks, front matter and literal HTML. */
function proseLines(lines: readonly string[], quoted?: Set<number>) {
  const containers = new Map<number, { content: string; starts: boolean }>();
  const prose: (string | undefined)[] = [];

  let fence:
    { mark: string; length: number; depth: number; indent: number } | undefined;

  // the last line of leading front matter, or -1 when there is none
  const front =
    lines[0]?.trimEnd() === '---'
      ? lines.findIndex((line, index) => index > 0 && line.trimEnd() === '---')
      : -1;

  let raw: { depth: number; indent: number; end: RegExp } | undefined;
  let comment = false;
  const lists: number[][] = [[]];
  let blockStart = true;
  // a backtick fence's info string has no backticks, so ```x``` is a code span
  const fenceStart = /^\s*(`{3,}(?!.*`)|~{3,})/;
  const listItem = /^[ \t]*(?:[-*+]|\d+[.)])[ \t]+/;

  for (const [index, line] of lines.entries()) {
    if (index <= front) {
      prose.push(undefined);

      continue;
    }

    let text = line;
    let offset = 0;
    let starts = false;

    if (comment) {
      if (/^\s*>/.test(line)) quoted?.add(index);

      const close = line.indexOf('-->');

      if (close === -1) {
        prose.push(undefined);

        continue;
      }

      comment = false;
      text = ' '.repeat(close + 3) + line.slice(close + 3);
    } else {
      // a fence can sit in a blockquote, and ends when its quote does
      const { depth: markedDepth, rest } = quotePrefix(line, lists, raw?.depth);
      let depth = markedDepth;
      const indent = leadingSpaces(rest);

      if (raw && (depth !== raw.depth || (rest.trim() && indent < raw.indent)))
        raw = undefined;

      const enclosed = !!raw;

      if (raw && raw.end !== blankHtmlEnd) {
        if (raw.end.test(rest)) raw = undefined;

        prose.push(undefined);
        blockStart = true;

        continue;
      }

      if (raw?.end.test(rest)) raw = undefined;

      const paragraphStart = blockStart;
      const singleLine = singleLineBlock.test(rest.trimStart());
      let item = listItem.exec(rest);
      const opensFence = fenceStart.test(rest);
      const codeIndent = (lists.at(-1)?.at(-1) ?? 0) + 4;

      if (
        depth < lists.length - 1 &&
        !fence &&
        !blockStart &&
        rest.trim() &&
        (indent >= codeIndent ||
          (!singleLine && !item && !opensFence && !interruptsWithHtml(rest)))
      )
        depth = lists.length - 1;

      if (depth) quoted?.add(index);

      if (
        fence &&
        (depth < fence.depth ||
          (depth === fence.depth && rest.trim() && indent < fence.indent))
      )
        fence = undefined;

      if (fence) {
        prose.push(undefined);
        const closing = /^[ \t]*(`{3,}|~{3,})[ \t]*\r?$/.exec(rest);

        if (
          depth === fence.depth &&
          indent <= fence.indent + 3 &&
          closing?.[1]![0] === fence.mark &&
          closing[1].length >= fence.length
        ) {
          fence = undefined;
          blockStart = true;
        }

        continue;
      }

      if (depth !== lists.length - 1) {
        starts = true;

        if (depth < lists.length) lists.length = depth + 1;

        while (depth >= lists.length) lists.push([]);

        blockStart = true;
      }

      let content = rest;
      let containerIndent = 0;

      if (rest.trim()) {
        const listColumns = lists[depth]!;

        if (blockStart || item || singleLine || opensFence)
          while (listColumns.length && indent < listColumns.at(-1)!)
            listColumns.pop();

        const offset = listColumns.at(-1) ?? 0;

        if (blockStart && indent >= offset + 4) {
          prose.push(undefined);

          continue;
        }

        let column = 0;
        let limit = offset + 4;

        while (item && leadingSpaces(content, column) < limit) {
          column = leadingSpaces(item[0].replace(/\S/g, ' '), column);
          listColumns.push(column);
          content = content.slice(item[0].length);
          item = listItem.exec(content);
          limit = column + 4;
        }

        containerIndent = listColumns.at(-1) ?? 0;
        blockStart = singleLine || singleLineBlock.test(content.trimStart());
      } else blockStart = true;

      starts ||= content !== rest;
      offset = line.length - content.length;

      if (content === rest) {
        let col = 0;

        while (col < containerIndent && /[ \t]/.test(line[offset] ?? '')) {
          col += line[offset++] === '\t' ? 4 - (col % 4) : 1;
        }
      }

      const end =
        !enclosed &&
        (content !== rest || indent <= containerIndent + 3) &&
        htmlBlockEnd(content.trimStart(), starts || paragraphStart);

      if (end) {
        if (!end.test(content)) raw = { depth, indent: containerIndent, end };

        if (end !== blankHtmlEnd) {
          prose.push(undefined);
          blockStart = true;

          continue;
        }
      }

      const opening =
        !raw &&
        (content !== rest || indent <= containerIndent + 3) &&
        fenceStart.exec(content);

      if (opening) {
        fence = {
          mark: opening[1]![0]!,
          length: opening[1]!.length,
          depth,
          indent: containerIndent,
        };

        prose.push(undefined);

        continue;
      }
    }

    // a code span or a tag can quote a comment delimiter, so only a comment segment opens one
    let visible = '';

    for (const part of segments(text)) {
      if (!part.html || !part.raw.startsWith('<!--')) visible += part.raw;
      else {
        visible += ' '.repeat(part.raw.length);

        if (!part.raw.endsWith('-->')) comment = true;
      }
    }

    containers.set(index, { content: visible.slice(offset), starts });
    prose.push(visible.trim() ? visible : undefined);
  }

  return { prose, containers };
}

interface MarkdownLine {
  parts: Segment[];
  links: Link[];
  prose: string;
}

const singleLineBlock =
  /^ {0,3}(?:#{1,6}(?:\s|$)|([-*_])(?:[ \t]*\1){2,}[ \t]*$|[-=]+[ \t]*$)/;

function markdownProse(lines: readonly string[], quoted?: Set<number>) {
  const definitions = new Map<string, string>();
  const { prose, containers } = proseLines(lines, quoted);
  // a definition can't interrupt a paragraph, so a code span running across lines holds none either
  let opens = true;

  for (let index = 0; index < prose.length; index++) {
    const current = containers.get(index);
    const next = containers.get(index + 1);
    const probe = `${current?.content ?? ''}\n${next?.starts ? '' : (next?.content ?? '')}`;

    const definition =
      (opens || current?.starts) && prose[index] && linkDefinition.exec(probe);

    if (!definition) {
      opens = !current?.content.trim() || singleLineBlock.test(current.content);

      continue;
    }

    const label = normalizeLabel(definition[1]!);

    if (!definitions.has(label)) definitions.set(label, definition[2]!);

    prose[index] = undefined;
    opens = true;

    if (definition[0].includes('\n')) prose[++index] = undefined;
  }

  return { prose, definitions, containers };
}

/** each prose line's segments and links. a code span runs across the lines of its block. */
function markdownLines(
  lines: readonly string[],
  quoted: Set<number>,
): MarkdownLine[] {
  const { prose, definitions, containers } = markdownProse(lines, quoted);
  const blocks: number[][] = [];

  for (const [index, line] of prose.entries()) {
    if (line === undefined) continue;

    const previous = prose[index - 1];

    if (
      previous === undefined ||
      containers.get(index)?.starts ||
      /^ {0,3}(?:[-*+]|\d+[.)])(?:\s|$)/.test(unquoted(line)) ||
      [line, previous].some((text) => singleLineBlock.test(unquoted(text)))
    )
      blocks.push([index]);
    else blocks.at(-1)!.push(index);
  }

  const parsed = lines.map((): MarkdownLine => ({
    parts: [],
    links: [],
    prose: '',
  }));

  for (const block of blocks) {
    const source = block.map((index) => unquoted(prose[index]!));
    const joined = segments(source.join('\n'));
    const blockLinks = links(joined, definitions);
    const visible = writable(joined, blockLinks).split('\n');
    const split: Segment[][] = [[]];

    for (const part of joined) {
      const pieces = part.raw.split('\n');

      for (const [position, raw] of pieces.entries()) {
        if (position) split.push([]);

        if (raw)
          split.at(-1)!.push(
            // a code span keeps its whole text, so no one line of it reads as a citation
            pieces.length === 1 || part.code
              ? { ...part, raw }
              : { ...part, raw, text: raw },
          );
      }
    }

    const offsets: number[] = [];
    let offset = 0;

    for (const [position, index] of block.entries()) {
      offsets.push(offset);
      offset += source[position]!.length + 1;

      parsed[index] = {
        parts: split[position]!,
        links: [],
        prose: visible[position]!,
      };
    }

    for (const link of blockLinks) {
      const position = offsets.findLastIndex((start) => start <= link.offset);
      parsed[block[position]!]!.links.push(link);
    }
  }

  return parsed;
}

function quoteDepth(line: string): number {
  return /^(?:\s*>)*/.exec(line)![0].split('>').length - 1;
}

function unquoted(line: string): string {
  return line.replace(/^(?:\s*>\s?)*/, '');
}

interface Segment {
  code: boolean;
  /** a code span's content, or the text between spans. */
  text: string;
  /** the segment as written, ticks included. */
  raw: string;
  /** an HTML comment or tag, whose backticks open no code span. */
  html?: true;
}

/** splits a line into code spans and the text between them, by CommonMark's equal-length backtick runs. */
function segments(line: string): Segment[] {
  const parts: Segment[] = [];
  let text = '';
  let index = 0;

  const flush = () => {
    if (text) parts.push({ code: false, text, raw: text });

    text = '';
  };

  const html =
    /<!--.*?(?:-->|$)|<\/?[a-z][a-z0-9-]*(?:\s+[a-z_:][\w.:-]*(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+))?)*\s*\/?>/iy;

  while (index < line.length) {
    // an HTML comment or tag that starts first keeps its backticks
    html.lastIndex = index;
    const raw = line[index] === '<' ? html.exec(line) : null;

    if (raw) {
      flush();
      parts.push({ code: false, text: raw[0], raw: raw[0], html: true });
      index += raw[0].length;

      continue;
    }

    if (line[index] !== '`' || escaped(line, index)) {
      text += line[index++];

      continue;
    }

    let run = 0;

    while (line[index + run] === '`') run++;

    let close = index + run;
    let found = -1;

    while (close < line.length) {
      if (line[close] !== '`') {
        close++;

        continue;
      }

      let length = 0;

      while (line[close + length] === '`') length++;

      if (length === run) {
        found = close;

        break;
      }

      close += length;
    }

    if (found === -1) {
      text += line.slice(index, index + run);
      index += run;

      continue;
    }

    flush();
    const inner = line.slice(index + run, found);

    parts.push({
      code: true,
      text:
        inner.length > 2 && inner.startsWith(' ') && inner.endsWith(' ')
          ? inner.slice(1, -1)
          : inner,
      raw: line.slice(index, found + run),
    });

    index = found + run;
  }

  flush();

  return parts;
}

/** whether an odd run of backslashes escapes the character at `index`. */
function escaped(line: string, index: number): boolean {
  let at = index;

  while (line[at - 1] === '\\') at--;

  return (index - at) % 2 === 1;
}

interface Link {
  offset: number;
  end: number;
  /** the link text as written, code ticks included. */
  text: string;
  target: string;
  anchor?: string;
}

/** an inline link's optional title, in double or single quotes or parentheses, which may escape its delimiter. */
const linkTitle = String.raw`(?:\s+(?:"(?:[^"\\]|\\[^])*"|'(?:[^'\\]|\\[^])*'|\((?:[^()\\]|\\[^])*\)))?`;
const punctuation = /[!-/:-@[-`{-~]/.source;
const bareCharacter = String.raw`(?:\\(?:${punctuation}|(?!${punctuation}))|[^()\x00-\x20\x7f\\])`;

// CommonMark allows a nesting limit of three balanced pairs
const bareDestination = [1, 2, 3].reduce(
  (inner) => String.raw`(?:${bareCharacter}|\(${inner}\))*`,
  `${bareCharacter}*`,
);

const angleDestination = String.raw`<(?:\\[<>\\]|\\(?![<>\\])|[^<>\\\r\n])*>`;
const destination = String.raw`(${angleDestination}|(?!<)${bareDestination})`;
const linkSuffix = String.raw`\]\(\s*${destination}${linkTitle}\s*\)`;
// a label may hold one level of balanced brackets
const labelText = String.raw`(?:\\[^]|[^[\]\\]|\[(?:\\[^]|[^[\]\\])*\])*`;
const inlineLink = String.raw`\[(${labelText})${linkSuffix}`;

const referenceLink = new RegExp(
  String.raw`\[(${labelText})\](?:\[(${labelText})\])?`,
  'g',
);

const linkDefinition = new RegExp(
  String.raw`^ {0,3}\[(${labelText})\]:\s*(?=\S)${destination}${linkTitle}[ \t]*(?=\r?(?:\n|$))`,
);

const linkEscape = new RegExp(String.raw`\\(${punctuation})`, 'g');

/** CommonMark matches reference labels case-insensitively with whitespace collapsed. */
function normalizeLabel(label: string): string {
  return label.trim().replace(/\s+/g, ' ').toLowerCase();
}

/** inline and reference links in prose outside code spans; a link's text may hold a code span. */
function links(
  parts: readonly Segment[],
  definitions: ReadonlyMap<string, string>,
): Link[] {
  // preserve line breaks and offsets while hiding brackets in code and HTML
  let masked = parts
    .map((part) =>
      part.code || part.html ? part.raw.replace(/[^`\n]/g, 'x') : part.raw,
    )
    .join('');

  const raw = parts.map((part) => part.raw).join('');
  const found = new Map<number, Link>();

  const add = (match: RegExpExecArray, written: string) => {
    const whole = decodeHTMLStrict(
      written.replace(/^<(.*)>$/, '$1').replace(linkEscape, '$1'),
    );

    const hash = whole.indexOf('#');
    const { index } = match;

    found.set(index, {
      offset: index,
      end: index + match[0].length,
      text: raw.slice(index + 1, index + 1 + match[1]!.length),
      target: hash === -1 ? whole : whole.slice(0, hash),
      ...(hash === -1 ? {} : { anchor: decode(whole.slice(hash + 1)) }),
    });
  };

  const reference = (match: RegExpMatchArray) =>
    definitions.get(normalizeLabel(match[2] || match[1]!));

  // an image may sit inside a link, but an inner hyperlink takes precedence over its enclosing brackets
  const acceptsLabel = (match: RegExpExecArray) => {
    if (!match[1]!.includes('[')) return true;

    const start = match.index + 1;
    const label = raw.slice(start, start + match[1]!.length);
    const inner = links(segments(label), definitions);

    if (
      inner.some(
        ({ offset }) => label[offset - 1] !== '!' || escaped(label, offset - 1),
      )
    )
      return false;

    for (const link of inner)
      found.set(start + link.offset, {
        ...link,
        offset: start + link.offset,
        end: start + link.end,
      });

    return true;
  };

  const inline = new RegExp(inlineLink, 'dg');
  const references = new RegExp(referenceLink);

  for (let match; (match = inline.exec(masked));) {
    if (escaped(masked, match.index)) continue;

    if (!acceptsLabel(match)) {
      inline.lastIndex = match.index + 1;

      continue;
    }

    // masking hides an angle-bracketed destination that reads as a tag, so it comes from the line
    const [from, to] = match.indices![2]!;
    add(match, raw.slice(from, to));

    // so its brackets aren't read again as a reference
    masked =
      masked.slice(0, match.index) +
      'x'.repeat(match[0].length) +
      masked.slice(match.index + match[0].length);
  }

  for (let match; (match = references.exec(masked));) {
    const written = reference(match);

    // brackets that make no link may hold one
    if (
      written === undefined ||
      escaped(masked, match.index) ||
      !acceptsLabel(match)
    ) {
      references.lastIndex = match.index + 1;

      continue;
    }

    add(match, written);
  }

  return [...found.values()];
}

/** a link's file, or undefined when it isn't one this check reads: another site, another repository, or another scheme. */
function resolveLink(
  target: string,
  from: string,
  repository: Repository,
): { path: string } | { revision: string; path: string } | undefined {
  const blob =
    /^https:\/\/github\.com\/([^/]+)\/([^/]+)\/blob\/([^/]+)\/([^?#]+)/.exec(
      target,
    );

  if (blob) {
    const [, owner, repo, revision, path] = blob;

    if (
      revision!.startsWith('-') ||
      repository.slug?.toLowerCase() !== `${owner}/${repo}`.toLowerCase()
    )
      return;

    return { revision: revision!, path: decode(path!) };
  }

  if (/^[a-z][\w+.-]*:|^\/\//i.test(target)) return;

  const path = decode(target.replace(/\?.*$/, ''));

  if (!path) return { path: from };

  return {
    path: path.startsWith('/')
      ? join(repository.root, path)
      : resolve(dirname(from), path),
  };
}

function decode(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

/** a link text that is exactly one quoted identifier. */
function quoted(text: string): string | undefined {
  const name = /^`([^`]+)`$/.exec(text)?.[1];

  return name && identifier.test(name) ? name : undefined;
}

/** the identifier quoted just before a citation, as `` `name` at `path:12` ``, `` `name` in `path:12` `` or `` `name` (`path:12`) ``. */
function citedName(
  parts: readonly Segment[],
  position: number,
): string | undefined {
  const between = parts[position - 1];
  const name = parts[position - 2];

  if (!between || between.code || !name?.code) return;

  if (!/^\s+(?:at|in)\s+$|^\s+\($/.test(between.text)) return;

  return identifier.test(name.text) ? name.text : undefined;
}

function checkIdentifier(
  name: string,
  shown: string,
  text: string,
  start: number,
  end: number,
  fail: Fail,
  line: number,
): void {
  const word = name.replace(/\(\)$/, '').split('.').pop()!;

  const cited = text
    .split('\n')
    .slice(start - 1, end)
    .join('\n');

  if (
    !new RegExp(`(?<![\\w$])${word.replace(/\$/g, '\\$')}(?![\\w$])`).test(
      cited,
    )
  )
    fail(line, `\`${name}\` does not appear at ${shown}:${span(start, end)}`);
}

function span(start: number, end: number): string {
  return start === end ? `${start}` : `${start}-${end}`;
}

/** false when the range is reversed, starts before line 1 or runs past the file's end, so nothing else about it can be checked. */
function checkRange(
  shown: string,
  text: string,
  start: number,
  end: number,
  fail: Fail,
  line: number,
): boolean {
  const count = lineCount(text);

  if (start < 1 || end < start) {
    fail(line, `${shown}:${span(start, end)} is not a line range`);

    return false;
  }

  if (end > count) {
    fail(
      line,
      `${shown}:${span(start, end)} is past the end of ${shown} (${count} lines)`,
    );

    return false;
  }

  if (start === end || !scripts.has(extname(shown).toLowerCase())) return true;

  // only TypeScript reads `<T>` as a type assertion, so elsewhere a `<` that starts an operand opens JSX
  const open = openBlock(text, start, end, !/\.[mc]?ts$/i.test(shown));

  if (open !== undefined)
    fail(
      line,
      open === 'never'
        ? `range ends at line ${end}, but a block it opens never closes`
        : `range ends at line ${end}, but a block it opens closes at line ${open}`,
    );

  return true;
}

/**
 * where a block the range opens closes, when the range ends inside it. lexing starts at line 1 so string, comment and
 * regex state carries into the range; depth counts from the range's first line, ignoring closers of earlier blocks.
 */
function openBlock(
  text: string,
  start: number,
  end: number,
  jsx: boolean,
): number | 'never' | undefined {
  let depth = 0;
  let line = 1;

  let state:
    | 'code'
    | 'line'
    | 'block'
    | 'regex'
    | "'"
    | '"'
    | '`'
    | 'tag'
    | 'attribute'
    | 'text' = 'code';

  let klass = false;
  // the last significant character and word in code, which decide whether a `/` starts a regex
  let previous = '';
  let word = '';
  let gap = false;
  // a backslash before a line ending, LF or CRLF, continues a string onto the next line
  let continued = false;
  // a JSX attribute's quote, whether the tag closes an element, and the elements open in the current JSX tree
  let quote = '';
  let closing = false;
  let elements = 0;
  // every brace in code, and the count each open template interpolation or JSX expression started at, so its `}` returns
  let braces = 0;

  const returns: {
    braces: number;
    state: '`' | 'tag' | 'text';
    elements: number;
    closing: boolean;
  }[] = [];

  const expression = (from: '`' | 'tag' | 'text') => {
    returns.push({ braces, state: from, elements, closing });
    state = 'code';
    // an expression starts where a `/` opens a regex
    previous = '{';
    word = '';
  };

  const operand = (index: number) =>
    previous === '' ||
    '(,=:[!&|?{};'.includes(previous) ||
    (previous === '>' && text[before(text, index) - 1] === '=') ||
    word === 'return';

  const settled = () =>
    line < end ? false : depth === 0 ? (line === end ? 'ok' : line) : false;

  for (let index = 0; index < text.length; index++) {
    const char = text[index]!;
    const next = text[index + 1];

    if (char === '\n') {
      const done = settled();

      if (done === 'ok') return;

      if (done) return done;

      if (
        !continued &&
        (state === 'line' ||
          state === 'regex' ||
          state === "'" ||
          state === '"')
      )
        state = 'code';

      continued = false;
      klass = false;
      gap = true;
      line++;

      continue;
    }

    if (state === 'line') continue;

    if (state === 'block') {
      if (char === '*' && next === '/') {
        state = 'code';
        index++;
      }

      continue;
    }

    if (state === 'regex') {
      if (char === '\\') index++;
      else if (char === '[') klass = true;
      else if (char === ']') klass = false;
      else if (char === '/' && !klass) {
        state = 'code';
        previous = 'x';
      }

      continue;
    }

    if (state === 'attribute') {
      if (char === quote) state = 'tag';

      continue;
    }

    if (state === 'tag') {
      if (char === '"' || char === "'") {
        state = 'attribute';
        quote = char;
      } else if (char === '{') expression('tag');
      else if (char === '>') {
        if (closing) elements--;
        else if (text[before(text, index)] !== '/') elements++;

        if (elements > 0) state = 'text';
        else {
          state = 'code';
          previous = 'x';
          word = '';
        }
      }

      continue;
    }

    // JSX text holds no delimiters, only tags and expressions
    if (state === 'text') {
      if (char === '{') expression('text');
      else if (char === '<') {
        state = 'tag';
        closing = next === '/';
      }

      continue;
    }

    if (state !== 'code') {
      if (
        char === '\\' &&
        (next === '\n' || `${next}${text[index + 2]}` === '\r\n')
      ) {
        continued = true;

        if (next === '\r') index++;
      } else if (char === '\\') index++;
      else if (state === '`' && char === '$' && next === '{') {
        expression('`');
        index++;
      } else if (char === state) {
        state = 'code';
        previous = 'x';
      }

      continue;
    }

    if (char === '}' && returns.at(-1)?.braces === braces) {
      ({ state, elements, closing } = returns.pop()!);

      continue;
    }

    if (char === '/' && next === '/') {
      state = 'line';

      continue;
    }

    if (char === '/' && next === '*') {
      state = 'block';
      index++;

      continue;
    }

    if (char === "'" || char === '"' || char === '`') {
      state = char;

      continue;
    }

    if (
      jsx &&
      char === '<' &&
      operand(index) &&
      ((element.lastIndex = index), element.test(text))
    ) {
      state = 'tag';
      closing = false;
      elements = 0;

      continue;
    }

    if (char === '/' && next !== '>' && previous !== '<' && operand(index)) {
      state = 'regex';
      klass = false;

      continue;
    }

    if (/\s/.test(char)) {
      gap = true;

      continue;
    }

    word = /[\w$]/.test(char)
      ? !gap && /[\w$]/.test(previous)
        ? word + char
        : char
      : '';

    gap = false;
    previous = char;

    if (char === '{') braces++;
    else if (char === '}') braces--;

    if (line < start) continue;

    if (char === '{' || char === '(' || char === '[') depth++;
    else if ((char === '}' || char === ')' || char === ']') && depth > 0)
      depth--;
  }

  const done = settled();

  if (done === 'ok') return;

  return done || 'never';
}

/** a tag opening an element or fragment, unlike a `<T,>`, `<T = U>` or `<T extends U>` type parameter list. */
const element = /<(?:>|[A-Za-z](?![\w$]*\s*(?:,|=|extends\s)))/y;

/** the index of the last non-space character before `index`. */
function before(text: string, index: number): number {
  let at = index - 1;

  while (at >= 0 && /\s/.test(text[at]!)) at--;

  return at;
}

/** GitHub's heading anchors, plus HTML id attributes and <a> name attributes, from a markdown file's prose. */
function anchors(text: string): Set<string> {
  const { prose: lines, definitions } = markdownProse(text.split('\n'));
  // a heading in a blockquote gets an anchor too, and a setext heading's lines share one quote depth
  const prose = lines.map((line) => line && unquoted(line));
  const depths = lines.map((line) => line && quoteDepth(line));
  const headings = new Set<string>();
  const ids = new Set<string>();
  const counts = new Map<string, number>();

  // github-slugger numbers a repeat past every anchor already taken, including a heading that reads like a numbered one
  const add = (heading: string) => {
    const base = slug(heading, definitions);
    let anchor = base;

    while (headings.has(anchor)) {
      const seen = (counts.get(base) ?? 0) + 1;
      counts.set(base, seen);
      anchor = `${base}-${seen}`;
    }

    headings.add(anchor);
  };

  const underline = /^ {0,3}(=+|-+)\s*$/;
  // the content column of the list item the lines are in, -1 outside one
  let column = -1;

  for (const [index, line] of prose.entries()) {
    if (line === undefined) continue;

    // a heading can open a list item or sit indented under one
    const item = /^\s*(?:[-*+]|\d+[.)])(?:[ \t]+|$)/.exec(line);

    if (item) column = item[0].length;
    else if (/^\s*/.exec(line)![0].length < column) column = -1;

    const atx = /^ {0,3}#{1,6}\s+(.*?)(?:\s+#+)?\s*$/.exec(
      line.slice(item ? item[0].length : Math.max(column, 0)),
    );

    if (atx) add(atx[1]!);

    const paragraph = (at: number) => {
      const text = prose[at];

      return (
        depths[at] === depths[index] &&
        text?.trim() &&
        !/^ {0,3}(#|[-*+]\s|\d+[.)]\s|>)/.test(text) &&
        !/^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/.test(text) &&
        !underline.test(text)
      );
    };

    if (underline.test(line) && paragraph(index - 1)) {
      // a setext heading's text is every paragraph line above its underline
      let first = index - 1;

      while (paragraph(first - 1)) first--;

      // indented lines that open the run are code, since no paragraph line comes before them
      while (first < index && /^(?: {4}| {0,3}\t)/.test(prose[first]!)) first++;

      if (first < index)
        add(
          prose
            .slice(first, index)
            .map((text) => text!.trim())
            .join(' '),
        );
    }

    for (const part of segments(line))
      if (part.html)
        // every attribute is matched whole, so an id= quoted inside another attribute's value isn't read as one
        for (const [, name, double, single, bare] of part.raw.matchAll(
          /\s([^\s"'=<>`/]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g,
        )) {
          const value = double ?? single ?? bare;

          // fragments navigate to any element's id, but to a name only on an <a>
          if (
            value !== undefined &&
            (/^id$/i.test(name!) ||
              (/^name$/i.test(name!) && /^<a[\s>]/i.test(part.raw)))
          )
            ids.add(decodeHTMLStrict(value));
        }
  }

  return new Set([...headings, ...ids]);
}

/** GitHub's slug of a heading's rendered text, where a code span's markdown syntax and character references stay as text. */
function slug(
  heading: string,
  definitions: ReadonlyMap<string, string>,
): string {
  const code: string[] = [];
  const resolved = links(segments(heading), definitions);

  const markup = resolved.flatMap(({ offset, end, text }) => [
    [offset, offset + 1] as const,
    [offset + 1 + text.length, end] as const,
  ]);

  for (const [start, end] of markup.sort(([left], [right]) => right - left))
    heading = heading.slice(0, start) + heading.slice(end);

  return segments(heading)
    .map((part) =>
      part.code ? `\uE000${code.push(part.text) - 1}\uE001` : part.raw,
    )
    .join('')
    .trim()
    .replace(/<\/?[a-z][^>]*>/gi, '')
    .replace(/\*/g, '')
    .replace(
      /(?<![\p{L}\p{N}_])(_+)(?=\S)(.+?)(?<=\S)\1(?![\p{L}\p{N}_])/gu,
      '$2',
    )
    .replace(/&[#\w]+;/g, (reference) => decodeHTMLStrict(reference))
    .replace(/\uE000(\d+)\uE001/g, (_, index: string) => code[Number(index)]!)
    .toLowerCase()
    .replace(/[^\p{L}\p{N}_\s-]/gu, '')
    .replace(/\s/g, '-');
}

/** the prose a writing rule reads: no code spans, HTML tags, link targets, reference labels, bare URLs or autolinks. */
function writable(parts: readonly Segment[], links: readonly Link[]): string {
  const hidden = links.map(({ offset, end, text }): [number, number] => [
    offset + text.length + 2,
    end,
  ]);

  let offset = 0;

  for (const part of parts) {
    const end = offset + part.raw.length;

    if (part.code || part.html) hidden.push([offset, end]);

    offset = end;
  }

  const raw = parts.map((part) => part.raw).join('');
  let visible = '';
  let cursor = 0;

  for (const [start, end] of hidden.sort(([left], [right]) => left - right)) {
    if (end <= cursor || end <= start) continue;

    if (start > cursor) visible += raw.slice(cursor, start);

    visible += raw.slice(Math.max(cursor, start), end).replace(/[^\n]+/g, ' ');
    cursor = end;
  }

  return (visible + raw.slice(cursor))
    .replace(/<[a-z][\w+.-]*:[^>\s]*>/gi, ' ')
    .replace(/\b[a-z][\w+.-]*:\/\/\S+/gi, ' ');
}

interface Repository {
  root: string;
  /** `owner/name` of a GitHub `origin`. */
  slug?: string;
}

const repositoryValue = (operation: Promise<string>) =>
  operation.catch(
    (error: { code?: unknown; killed?: boolean; stderr?: unknown }) => {
      // no repository means the working directory is the root, and no origin leaves blob links unchecked.
      // a named but unusable Git directory is an error.
      const stderr = String(error.stderr);

      if (
        !error.killed &&
        ((error.code === 128 &&
          /^fatal: not a git repository \(/m.test(stderr)) ||
          (error.code === 2 && /^error: No such remote /m.test(stderr)))
      )
        return undefined;

      throw error;
    },
  );

export async function reviewRoot(cwd: string, signal?: AbortSignal) {
  return (await repositoryValue(topLevel(gitIn(cwd, signal, 'C')))) ?? cwd;
}

async function repositoryOf(
  cwd: string,
  { root: knownRoot, signal }: { root?: string; signal?: AbortSignal },
): Promise<Repository> {
  const [root, origin] = await Promise.all([
    knownRoot ?? reviewRoot(cwd, signal),
    repositoryValue(
      gitIn(knownRoot ?? cwd, signal, 'C')('remote', 'get-url', 'origin'),
    ),
  ]);

  const match =
    origin && /github\.com[:/]([^/]+)\/(.+?)(?:\.git)?$/.exec(origin);

  return {
    root,
    ...(match ? { slug: `${match[1]}/${match[2]}` } : {}),
  };
}

/** an absent file is undefined; null skips nonregular and out-of-scope references. */
async function readText(
  path: string,
  {
    root,
    signal,
    control,
  }: { root: string; signal?: AbortSignal; control?: string },
  readContent: boolean,
): Promise<string | null | undefined> {
  try {
    // Escape releases a stalled open, which still closes its own file
    return await interruptibleRead(async () => {
      const opened = await openReviewFile(path, [root], control, {
        allowHardLinks: true,
      });

      try {
        return readContent
          ? await opened.file.readFile({ encoding: 'utf8', signal })
          : '';
      } finally {
        await opened.file.close();
      }
    }, signal);
  } catch (error) {
    if (error instanceof ReviewInputError) return null;

    if (!gone(error)) throw error;
  }
}
