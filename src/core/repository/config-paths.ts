import { dirname } from 'node:path';

/** let the filesystem follow symlinks before interpreting `..`, as Git does. */
export const configPath = (base: string, file: string) =>
  file.startsWith('/') ? file : `${base}/${file}`;

export const configIncludeArgs = [
  'config',
  '--null',
  '--show-origin',
  '--type=path',
  '--get-regexp',
  '^include(if\\..*)?\\.path$',
] as const;

/**
 * an empty include can gain its first setting during a read. keep paths as latin1 byte strings until stat
 * since a directory before `..` can contain bytes that aren't UTF-8.
 */
export function addConfigIncludes(
  files: Set<string>,
  base: string,
  includes: string,
  conditional = files,
) {
  const entries = includes.split('\0');

  for (let i = 0; i + 1 < entries.length; i += 2) {
    const origin = entries[i]!.match(/^file:(.+)$/s)?.[1];
    const entry = entries[i + 1]!;
    const target = entry.slice(entry.indexOf('\n') + 1);

    if (origin && target) {
      const source = configPath(base, origin);
      const targets = entry.startsWith('includeif.') ? conditional : files;
      files.add(source);
      targets.add(configPath(dirname(source), target));
    }
  }
}
