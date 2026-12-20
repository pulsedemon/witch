import { realpath } from 'node:fs/promises';
import { devNull } from 'node:os';
import {
  fatalLine,
  outsideRepository,
} from '../../core/repository/checkout-git.js';
import { runCommand } from '../../core/repository/command.js';
import { insideDirectory } from '../../core/review/review-files.js';
import { errorMessage } from '../../errors.js';
import { launchEnvironment } from './server.js';

/** the refusal for the first of `roots` that holds, equals or sits inside `control`, the directory holding Witch's control directory. */
export function controlOverlap(
  roots: readonly (string | undefined)[],
  control: string,
): string | undefined {
  const overlap = roots.find(
    (root) =>
      root &&
      (root === control ||
        insideDirectory(root, control) ||
        insideDirectory(control, root)),
  );

  return overlap === undefined
    ? undefined
    : `opencode can't keep grep and glob out of Witch's control directory: ${overlap} overlaps ${control}, the directory holding it. Launch the familiar where the working directory, its Git working tree and the project opencode finds for it are all apart from that directory.`;
}

/**
 * why an opencode familiar can't start in `directory`, known before its server runs: the directory or Git's working tree
 * for it overlaps `control`, or either could not be read. routing asks this for the directory a route's familiar launches from,
 * so it offers no route the wrapper refuses here. rejects only once `signal` aborts.
 */
export async function launchRefusal(
  directory: string,
  control: string,
  signal: AbortSignal,
): Promise<string | undefined> {
  try {
    // a launched familiar's working directory is the resolved path, which is what the wrapper compares
    const cwd = await realpath(directory);
    signal.throwIfAborted();

    // opencode asks Git from the server's environment, where an inherited GIT_DIR is gone and no config home holds a Git config
    const repository = await runCommand(
      'git',
      ['rev-parse', '--show-toplevel'],
      {
        cwd,
        timeout: 60_000,
        env: {
          ...launchEnvironment(devNull),
          LC_ALL: 'C',
          GIT_TERMINAL_PROMPT: '0',
        },
        signal,
      },
    ).then(
      ({ stdout }) => stdout.replace(/\n$/, ''),
      (error: unknown) => {
        // a bare repository, or its inside, has no working tree for opencode's tools to reach
        if (
          outsideRepository(error) ||
          fatalLine(error) ===
            'fatal: this operation must be run in a work tree'
        )
          return undefined;

        throw error;
      },
    );

    return controlOverlap([cwd, repository], control);
  } catch (error) {
    signal.throwIfAborted();

    return `Could not tell whether ${directory} is in a Git checkout that holds Witch's control directory: ${errorMessage(error)}`;
  }
}
