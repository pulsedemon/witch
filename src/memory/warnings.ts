import { readFile, readdir } from 'node:fs/promises';
import {
  isAbsolute,
  join,
  matchesGlob,
  relative,
  resolve,
  sep,
} from 'node:path';
import { Script } from 'node:vm';
import { bounded } from '../bounded.js';
import { unlessGone } from '../persistence/json.js';

/** what a tool call is about to touch: a shell command, or the files it edits. */
export type ToolTarget = { command: string } | { paths: readonly string[] };

/** a memory note whose frontmatter names the commands or paths that come right before a known mistake. */
export interface WarningNote {
  path: string;
  body: string;
  confirmed?: string;
  commands: RegExp[];
  globs: string[];
  /** a trigger that can't be compiled, reported on every command or edit call until the note is fixed. */
  errors: string[];
}

const bodyBytes = 2_000;
// a note's pattern can backtrack catastrophically, and a vm timeout is the only way to interrupt a synchronous match
const patternTest = new Script('pattern.test(command)');

/** the warning notes at any depth under each directory; a missing directory has none. */
export async function loadWarnings(
  directories: readonly string[],
): Promise<WarningNote[]> {
  const notes = await Promise.all(
    directories.map(async (directory) => {
      const entries =
        (await unlessGone(
          readdir(directory, { recursive: true, withFileTypes: true }),
        )) ?? [];

      return Promise.all(
        entries
          .filter((entry) => entry.isFile() && entry.name.endsWith('.md'))
          .map(async (entry) => {
            const path = join(entry.parentPath, entry.name);
            const text = await unlessGone(readFile(path, 'utf8'));

            return text === undefined ? undefined : parse(path, text);
          }),
      );
    }),
  );

  return notes.flat().filter((note) => note !== undefined);
}

function parse(path: string, text: string): WarningNote | undefined {
  const lines = text.split(/\r?\n/);

  if (lines[0] !== '---') return undefined;

  const end = lines.indexOf('---', 1);

  if (end < 0) return undefined;

  const note: WarningNote = {
    path,
    body: lines
      .slice(end + 1)
      .join('\n')
      .trim(),
    commands: [],
    globs: [],
    errors: [],
  };

  for (const line of lines.slice(1, end)) {
    const [, key, value] = /^([\w-]+):(.*)$/.exec(line) ?? [];
    const setting = value?.trim();

    if (!setting) continue;

    if (key === 'warn-path') note.globs.push(setting);
    else if (key === 'confirmed') note.confirmed = setting;
    else if (key === 'warn-command') {
      try {
        note.commands.push(new RegExp(setting));
      } catch (error) {
        note.errors.push(
          `Memory note ${path} has an invalid warn-command ${setting}: ${(error as Error).message}. Fix or remove it.`,
        );
      }
    }
  }

  return note.commands.length || note.globs.length || note.errors.length
    ? note
    : undefined;
}

/** the text for the model before a tool call; `refuse` is set when a note matched, so the call is refused until repeated. */
export function warningContext(
  notes: readonly WarningNote[],
  target: ToolTarget,
  cwd: string,
  patternMilliseconds = 50,
): { text: string; refuse: boolean } | undefined {
  const slow: string[] = [];

  const warnings = notes
    .filter((note) =>
      'command' in target
        ? note.commands.some((pattern) => {
            const matched = testPattern(
              pattern,
              target.command,
              patternMilliseconds,
            );

            if (matched === undefined)
              slow.push(
                `Memory note ${note.path} has a warn-command ${pattern.source} that ran past ${patternMilliseconds} ms on this command and was skipped. Simplify or remove it.`,
              );

            return matched === true;
          })
        : matchesPath(note, target.paths, cwd),
    )
    .map(warning);

  const parts = [
    ...notes.flatMap(({ errors }) => errors),
    ...slow,
    ...warnings,
    ...(warnings.length
      ? [
          'Witch refused this call once so you can reconsider it. If the warning no longer applies, repeat the identical call to run it.',
        ]
      : []),
  ];

  return parts.length
    ? { text: parts.join('\n\n'), refuse: warnings.length > 0 }
    : undefined;
}

/** the pattern's result, or undefined when it ran past the limit. */
function testPattern(
  pattern: RegExp,
  command: string,
  milliseconds: number,
): boolean | undefined {
  try {
    return patternTest.runInNewContext(
      { pattern, command },
      { timeout: milliseconds },
    ) as boolean;
  } catch (error) {
    if (
      (error as NodeJS.ErrnoException).code === 'ERR_SCRIPT_EXECUTION_TIMEOUT'
    )
      return undefined;

    throw error;
  }
}

function matchesPath(note: WarningNote, paths: readonly string[], cwd: string) {
  return paths.some((path) => {
    const absolute = resolve(cwd, path);
    const inside = relative(cwd, absolute);

    const forms =
      inside &&
      inside !== '..' &&
      !inside.startsWith(`..${sep}`) &&
      !isAbsolute(inside)
        ? [absolute, inside]
        : [absolute];

    return forms.some((form) =>
      note.globs.some((glob) => matchesGlob(form, glob)),
    );
  });
}

function warning(note: WarningNote) {
  const confirmed = note.confirmed
    ? `confirmed ${note.confirmed}`
    : 'unconfirmed';

  return [
    `Memory warning from ${note.path} (${confirmed}):`,
    bounded(note.body, bodyBytes),
    'If current evidence contradicts it, verify, then update or delete the note; if it still holds, update confirmed.',
  ].join('\n');
}
