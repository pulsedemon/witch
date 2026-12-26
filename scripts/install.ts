import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import {
  access,
  lstat,
  mkdir,
  open,
  readFile,
  realpath,
  rename,
  rm,
  stat,
} from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { errorMessage } from '../src/errors.js';
import { quote } from '../src/shell.js';

const marker = '#!/bin/sh\n# Witch launcher\n';

try {
  if (process.argv.length > 3)
    throw new Error('Usage: pnpm install:cli [destination]');

  const entry = await realpath(resolve('dist/cli.js'));
  const darwin = process.platform === 'darwin';
  const runtime = join(dirname(entry), 'witch');

  for (const path of darwin ? [entry, runtime] : [entry]) {
    if (!(await lstat(path)).isFile())
      throw new Error(`Expected a regular file at ${path}`);

    await access(path, constants.X_OK);
  }

  const destination = resolve(
    process.argv[2] ?? join(homedir(), '.local', 'bin', 'witch'),
  );

  const existing = await lstat(destination).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;

    return undefined;
  });

  if (
    existing &&
    !existing.isSymbolicLink() &&
    (!existing.isFile() ||
      !(await readFile(destination, 'utf8')).startsWith(marker))
  )
    throw new Error(
      `Refusing to replace a file not installed by Witch: ${destination}`,
    );

  await mkdir(dirname(destination), { recursive: true });
  const temporary = `${destination}.${randomUUID()}.tmp`;
  const file = await open(temporary, 'wx', 0o755);

  try {
    const { dev, ino } = await stat(dirname(dirname(entry)), { bigint: true });

    await file.writeFile(`${marker}recorded=${quote(entry)}
entry=$recorded
# resolve the original checkout by device and inode since another can take its old path
if [ -d /.vol ]; then
  # command substitution strips trailing newlines, which a directory name can end in
  root=$(CDPATH= cd -P /.vol/${dev}/${ino} 2>/dev/null && pwd -P && echo x) || root=
  root=\${root%x}
  root=\${root%?}
  # a reboot can renumber the volume, so the recorded checkout still counts if its inode matches
  if [ -z "$root" ] && [ "$(/usr/bin/stat -f %i "\${recorded%/dist/cli.js}" 2>/dev/null)" = ${ino} ]; then
    root=\${recorded%/dist/cli.js}
  fi
  entry=\${root:+$root/dist/cli.js}
fi
if [ ! -f "$entry" ] || [ ! -x "$entry" ]; then
  printf '%s\\n' "witch: missing or unusable compiled entry: $recorded" 'From the Witch checkout, run: pnpm build && pnpm install:cli' >&2
  exit 1
fi
${
  darwin
    ? `runtime=\${entry%/*}/witch
if [ ! -f "$runtime" ] || [ ! -x "$runtime" ] || [ -L "$runtime" ]; then
  printf '%s\\n' "witch: missing or unusable runtime: $runtime" 'Run pnpm build in the Witch checkout.' >&2
  exit 1
fi
exec "$runtime" "$entry" "$@"`
    : 'exec "$entry" "$@"'
}
`);

    await file.sync();
    await rename(temporary, destination);
  } finally {
    await file.close();
    await rm(temporary, { force: true });
  }

  process.stdout.write(`Installed ${destination}\n`);
} catch (error) {
  process.stderr.write(`witch: ${errorMessage(error)}\n`);
  process.exitCode = 1;
}
