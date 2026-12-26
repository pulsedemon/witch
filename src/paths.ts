import { isUtf8 } from 'node:buffer';
import { homedir } from 'node:os';
import { resolve } from 'node:path';

/** a path as a terminal types or drops it, where a backslash escapes the next character. */
export function unescapePath(path: string): string {
  return path.replace(/\\(.)/g, '$1');
}

export function resolveFile(path: string, cwd: string): string {
  return resolve(cwd, path.startsWith('~/') ? homedir() + path.slice(1) : path);
}

/** `path` itself or a path under it. */
export function within(path: string, root: string): boolean {
  return path === root || path.startsWith(root === '/' ? root : `${root}/`);
}

const spelled = (text: string, encoding: BufferEncoding) =>
  [...Buffer.from(text, encoding)]
    .map((byte) => `\\x${byte.toString(16).padStart(2, '0')}`)
    .join('');

// oneLine drops U+2062 and U+2063 along with the controls, and merges whitespace
const textUnsafe = /[\\\p{Cc}\u2062\u2063]|[^\S ]/gu;
const bytesUnsafe = /[^ -~]|\\/g;

/**
 * a path as text that oneLine leaves alone, so no name reads as another in a message. each byte of a backslash, a
 * control character or whitespace shows as \xNN, except a single space between two characters, and in a name that
 * isn't UTF-8 so does each byte outside printable ASCII.
 */
export function shownPath(path: Buffer): string {
  const text = isUtf8(path)
    ? path.toString().replace(textUnsafe, (char) => spelled(char, 'utf8'))
    : path
        .toString('latin1')
        .replace(bytesUnsafe, (char) => spelled(char, 'latin1'));

  return text.replace(/^ | $|(?<= ) | (?= )/g, (space) =>
    spelled(space, 'utf8'),
  );
}
