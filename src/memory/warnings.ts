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

export const warningRetry =
  '\n\nWitch refused this call once so you can reconsider it. If the warning no longer applies, repeat the identical call to run it.';

// a regex can backtrack catastrophically and a glob's braces can expand without bound; only a vm timeout interrupts either
const trigger = new Script('test()');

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
          `Memory note ${path} has an invalid warn-command ${setting}: ${(error as Error).message}.`,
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
  triggerMilliseconds = 50,
  inherited = false,
): { text: string; refuse: boolean } | undefined {
  const slow = new Set<string>();
  const report = 'Report stale or invalid notes to the owning session.';

  /** the trigger's result, or false after reporting one that ran past the limit twice. */
  const within = (
    note: WarningNote,
    kind: string,
    pattern: string,
    test: () => boolean,
  ) => {
    for (let attempt = 0; attempt < 2; attempt++) {
      let result: boolean | undefined;

      try {
        trigger.runInNewContext(
          { test: () => (result = test()) },
          { timeout: triggerMilliseconds },
        );
      } catch (error) {
        if (
          (error as NodeJS.ErrnoException).code !==
          'ERR_SCRIPT_EXECUTION_TIMEOUT'
        )
          throw error;
      }

      // the vm timeout's watchdog thread checks its timer before its stop signal, so when a busy machine schedules it late
      // it times out a trigger that already returned. a second try covers a stall that cut the trigger off
      if (result !== undefined) return result;
    }

    slow.add(
      `Memory note ${note.path} has a ${kind} ${pattern} that ran past ${triggerMilliseconds} ms on this call and was skipped. ${inherited ? report : 'Simplify or remove it.'}`,
    );

    return false;
  };

  const warnings = notes
    .filter((note) =>
      'command' in target
        ? note.commands.some((pattern) =>
            within(note, 'warn-command', pattern.source, () =>
              pattern.test(target.command),
            ),
          )
        : pathForms(target.paths, cwd).some((form) =>
            note.globs.some((glob) =>
              within(note, 'warn-path', glob, () => matchesGlob(form, glob)),
            ),
          ),
    )
    .map((note) =>
      warning(
        note,
        inherited
          ? report
          : 'If current evidence contradicts it, verify, then update or delete the note; if it still holds, update confirmed.',
      ),
    );

  const parts = [
    ...notes.flatMap(({ errors }) =>
      errors.map(
        (error) => `${error} ${inherited ? report : 'Fix or remove it.'}`,
      ),
    ),
    ...slow,
    ...warnings,
  ];

  return parts.length
    ? {
        text: parts.join('\n\n') + (warnings.length ? warningRetry : ''),
        refuse: warnings.length > 0,
      }
    : undefined;
}

/** each path absolute, and also relative to the cwd when it is inside it. */
function pathForms(paths: readonly string[], cwd: string): string[] {
  return paths.flatMap((path) => {
    const absolute = resolve(cwd, path);
    const inside = relative(cwd, absolute);

    return inside &&
      inside !== '..' &&
      !inside.startsWith(`..${sep}`) &&
      !isAbsolute(inside)
      ? [absolute, inside]
      : [absolute];
  });
}

function warning(note: WarningNote, guidance: string) {
  const confirmed = note.confirmed
    ? `confirmed ${note.confirmed}`
    : 'unconfirmed';

  return [
    `Memory warning from ${note.path} (${confirmed}):`,
    bounded(note.body, bodyBytes),
    guidance,
  ].join('\n');
}
