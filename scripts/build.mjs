import { Buffer } from 'node:buffer';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import console from 'node:console';
import { constants, lstatSync, readFileSync, realpathSync } from 'node:fs';
import {
  chmod,
  copyFile,
  mkdir,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import process from 'node:process';
import { setImmediate } from 'node:timers/promises';
import { fileURLToPath, URL } from 'node:url';
import { buildId, buildIdName } from './build-id.ts';
import { buildSignals } from './build-signals.ts';

const repository = realpathSync.native(
  fileURLToPath(new URL('../', import.meta.url)),
);

const dist = join(repository, 'dist');

function canonicalPath(path) {
  try {
    return realpathSync.native(path);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;

    return join(canonicalPath(dirname(path)), basename(path));
  }
}

const contains = (directory, path) =>
  relative(directory, path).split(sep, 1)[0] !== '..';

function buildOutput(requested) {
  const output = join(canonicalPath(dirname(requested)), basename(requested));

  if (output === dist) return output;

  const entry = lstatSync(output, { throwIfNoEntry: false });

  if (
    contains(repository, output) ||
    contains(output, repository) ||
    (entry &&
      (!entry.isDirectory() ||
        !lstatSync(join(output, buildIdName), {
          throwIfNoEntry: false,
        })?.isFile()))
  )
    throw new Error(`Refusing to replace build output at ${requested}`);

  return output;
}

function refreshOutput() {
  if (
    process.argv.length !== 4 ||
    process.argv[2] !== 'dist' ||
    process.argv[3] !== '--refresh'
  )
    throw new Error('Usage: node scripts/build.mjs dist --refresh');

  const root = realpathSync.native(process.cwd());
  const temporary = dirname(repository);

  if (
    basename(repository) !== 'source' ||
    !/^dist\.source-\w{8}$/.test(basename(temporary)) ||
    dirname(temporary) !== root
  )
    throw new Error('Refusing to refresh outside the install snapshot');

  // only the install guard can authorize replacing an unmarked dist.
  const index = execFileSync(
    'git',
    ['rev-parse', '--path-format=absolute', '--git-path', 'index'],
    { encoding: 'utf8', stdio: 'pipe' },
  ).replace(/\n$/, '');

  const lock = index + '.lock';
  const entry = lstatSync(lock, { throwIfNoEntry: false });

  if (
    !entry?.isFile() ||
    entry.size !== Buffer.byteLength(temporary) ||
    readFileSync(lock, 'utf8') !== temporary
  )
    throw new Error('Refusing to refresh without the install guard');

  return join(root, 'dist');
}

const execute = (module, args) =>
  execFileSync(
    process.execPath,
    [fileURLToPath(import.meta.resolve(module)), ...args],
    {
      cwd: repository,
      stdio: 'inherit',
    },
  );

async function remove(directory) {
  try {
    await rm(directory, { recursive: true, force: true });
  } catch (error) {
    console.warn(`Could not remove ${directory}: ${error.message}`);
  }
}

async function swap(staging, output) {
  const retired = `${staging}.retired`;
  let moved = false;

  try {
    await rename(output, retired);
    moved = true;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }

  try {
    await rename(staging, output);
  } catch (error) {
    if (error.code === 'ENOTEMPTY' || error.code === 'EEXIST') {
      if (moved) await remove(retired);

      throw new Error(`Another build's output is in place at ${output}`, {
        cause: error,
      });
    }

    if (moved)
      await rename(retired, output).catch((rollback) => {
        throw new Error(
          `${error.message}\nPrevious build remains at ${retired}: ${rollback.message}`,
          { cause: rollback },
        );
      });

    throw error;
  }

  if (moved) await remove(retired);
}

let interrupted;
let staging;

const defer = (signal) => {
  interrupted ??= signal;
};

try {
  const refreshing = process.argv.slice(2).includes('--refresh');

  const output = refreshing
    ? refreshOutput()
    : buildOutput(resolve(process.argv[2] ?? dist));

  await mkdir(dirname(output), { recursive: true });
  // unlike mkdtemp, mkdir gives the directory dist's usual mode
  const directory = `${output}.build-${randomBytes(4).toString('hex')}`;
  await mkdir(directory);
  staging = directory;

  execute('typescript/bin/tsc', [
    '-p',
    'tsconfig.build.json',
    '--outDir',
    staging,
  ]);

  execute('@babel/cli/bin/babel.js', [
    'src/ui',
    '--out-dir',
    join(staging, 'ui'),
    '--extensions',
    '.ts,.tsx',
  ]);

  const cli = join(staging, 'cli.js');
  await chmod(cli, (await stat(cli)).mode | 0o111);

  if (process.platform === 'darwin') {
    // macOS takes the process name from the executable, even through a symlink.
    const runtime = join(staging, 'witch');
    await copyFile(process.execPath, runtime, constants.COPYFILE_FICLONE);

    // a dynamically linked Node can lose its libraries when copied away from its install.
    try {
      execFileSync(runtime, ['--version']);
    } catch (error) {
      throw new Error(
        `The copied Node runtime cannot start.\n${error.message}`,
        { cause: error },
      );
    }
  }

  await writeFile(
    join(staging, buildIdName),
    // a refresh hashes the install's checked-out lockfile, as a manual build there does.
    `${await buildId(staging, refreshing ? dirname(output) : repository)}\n`,
  );

  for (const signal of buildSignals) process.on(signal, defer);

  await swap(staging, output);
} catch (error) {
  if (staging) await remove(staging);

  console.error(error.message);
  process.exitCode = error.status ?? 1;
} finally {
  // the first immediate can run in the same poll turn as the final rename
  await setImmediate();
  await setImmediate();

  for (const signal of buildSignals) process.off(signal, defer);

  if (interrupted) process.kill(process.pid, interrupted);
}
