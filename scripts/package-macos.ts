import { execFileSync } from 'node:child_process';
import {
  copyFileSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { nativeExecutable } from '../src/agents/executable.js';
import { errorMessage } from '../src/errors.js';
import { within } from '../src/paths.js';
import { buildSignals } from './build-signals.js';

const repository = dirname(import.meta.dirname);
const binding = 'node_modules/fs-ext/build/Release/fs_ext.node';

function checkLibraries(file: string) {
  const output = execFileSync('/usr/bin/otool', ['-L', file], {
    encoding: 'utf8',
  });

  const libraries = output.split('\n').filter((line) => line.startsWith('\t'));

  if (!libraries.length) throw new Error(`No library information for ${file}`);

  for (const line of libraries) {
    const path = line.trimStart();

    if (!path.startsWith('/usr/lib/') && !path.startsWith('/System/Library/'))
      throw new Error(`${file} depends on a non-system library: ${path}`);
  }
}

// recursive readdir follows pnpm's links and can visit the same .bin directory repeatedly.
function prepareTree(root: string, directory = root) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const file = join(directory, entry.name);

    if (entry.isDirectory()) {
      if (entry.name === '.bin' && directory.endsWith('/node_modules'))
        rmSync(file, { recursive: true });
      else prepareTree(root, file);
    } else if (
      entry.isSymbolicLink() &&
      (isAbsolute(readlinkSync(file)) ||
        !within(realpathSync.native(file), root))
    )
      throw new Error(`Nonportable link: ${file}`);
  }
}

function build(stage: string) {
  execFileSync(process.execPath, ['scripts/build.mjs', join(stage, 'app')], {
    cwd: repository,
    stdio: 'inherit',
  });

  for (const file of ['package.json', 'pnpm-lock.yaml', 'patches'])
    cpSync(join(repository, file), join(stage, file), { recursive: true });

  execFileSync(
    'corepack',
    [
      'pnpm',
      'install',
      '--prod',
      '--frozen-lockfile',
      '--ignore-scripts',
      '--ignore-workspace',
      '--config.node-linker=isolated',
      '--config.virtual-store-dir=node_modules/.pnpm',
      '--config.package-import-method=copy',
    ],
    { cwd: stage, stdio: 'inherit' },
  );

  const modules = join(stage, 'node_modules');

  for (const name of ['.modules.yaml', '.pnpm-workspace-state-v1.json'])
    rmSync(join(modules, name), { force: true });

  mkdirSync(dirname(join(stage, binding)), { recursive: true });
  copyFileSync(join(repository, binding), join(stage, binding));

  copyFileSync(
    resolve(dirname(process.execPath), '../LICENSE'),
    join(stage, 'Node-LICENSE'),
  );
}

/** consume a fresh, staged build on the output volume. */
export async function assemblePackage(parent: string, stage: string) {
  const root = mkdtempSync(join(parent, `witch-darwin-${process.arch}-`));

  try {
    for (const name of ['app', 'node_modules'])
      renameSync(join(stage, name), join(root, name));

    writeFileSync(join(root, 'package.json'), '{"type":"module"}\n');

    copyFileSync(
      join(repository, 'docs/macos-package.md'),
      join(root, 'README.md'),
    );

    copyFileSync(join(repository, 'LICENSE.md'), join(root, 'LICENSE.md'));

    cpSync(join(repository, 'third-party'), join(root, 'third-party'), {
      recursive: true,
    });

    mkdirSync(join(root, 'bin'));

    writeFileSync(
      join(root, 'bin/witch'),
      '#!/bin/sh\nexec "${0%/*}/../app/witch" "${0%/*}/../app/cli.js" "$@"\n',
      { mode: 0o755 },
    );

    const agents = join(root, 'agents');
    mkdirSync(agents);

    const built: { nativeExecutable: typeof nativeExecutable } = await import(
      pathToFileURL(join(root, 'app/agents/executable.js')).href
    );

    const binaries = ['claude', 'codex', 'opencode'].map((id) => {
      const source = nativeExecutable(id, { environment: {} });
      const target = built.nativeExecutable(id, { environment: {} });

      if (!source || !target)
        throw new Error(`Missing native executable for ${id}`);

      const file = realpathSync.native(target);

      if (!within(file, root))
        throw new Error(`External executable for ${id}: ${file}`);

      const link = join(agents, id);
      symlinkSync(relative(agents, file), link);

      return { file, link, source: realpathSync.native(source) };
    });

    prepareTree(root);
    const runtime = join(root, 'app/witch');
    const addon = join(root, binding);
    realpathSync.native(addon);

    renameSync(
      join(stage, 'Node-LICENSE'),
      join(root, 'third-party/Node-LICENSE'),
    );

    checkLibraries(runtime);
    checkLibraries(addon);
    const home = join(stage, 'home');
    mkdirSync(home);
    const env = { PATH: '/usr/bin:/bin', HOME: home };

    execFileSync(runtime, ['-e', "require('fs-ext').fcntlSync(1, 3)"], {
      cwd: root,
      env,
    });

    const version = (file: string) =>
      execFileSync(file, ['--version'], {
        cwd: home,
        env,
        encoding: 'utf8',
      }).trim();

    for (const { file, link, source } of binaries) {
      checkLibraries(file);
      const actual = version(link);

      if (!actual || actual !== version(source))
        throw new Error(`Version mismatch for ${link}`);
    }

    return root;
  } catch (error) {
    rmSync(root, { recursive: true, force: true });

    throw error;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  try {
    if (process.platform !== 'darwin')
      throw new Error('Packaging requires macOS.');

    if (process.argv.length !== 3)
      throw new Error('Usage: pnpm package:macos <parent>');

    const parent = realpathSync.native(process.argv[2]!);

    if (within(parent, repository))
      throw new Error('Choose a package directory outside the Witch checkout.');

    // let synchronous children release the staging tree before cleaning it up.
    const stop = new AbortController();

    for (const signal of buildSignals) process.on(signal, () => stop.abort());

    const stage = mkdtempSync(join(parent, '.witch-build-'));

    try {
      build(stage);
      await setImmediate();
      stop.signal.throwIfAborted();
      const root = await assemblePackage(parent, stage);
      await setImmediate();

      if (stop.signal.aborted) rmSync(root, { recursive: true, force: true });

      stop.signal.throwIfAborted();
      process.stdout.write(`${root}\n`);
    } finally {
      rmSync(stage, { recursive: true, force: true });
    }
  } catch (error) {
    process.stderr.write(`witch: ${errorMessage(error)}\n`);
    process.exitCode = 1;
  }
}
