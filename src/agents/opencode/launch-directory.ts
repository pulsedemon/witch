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

/** grep and glob can search anywhere under a project, including beneath a narrower denied path. */
export function launchOverlap(
  roots: readonly (string | undefined)[],
  control: string,
  denied: readonly string[],
): string | undefined {
  for (const path of [control, ...denied]) {
    const overlap = roots.find(
      (root) =>
        root &&
        (root === path ||
          insideDirectory(root, path) ||
          insideDirectory(path, root)),
    );

    if (!overlap) continue;

    if (path !== control)
      return `opencode can't keep grep and glob out of the reviewed checkout: ${overlap} overlaps ${path}.`;

    return `opencode can't keep grep and glob out of Witch's control directory: ${overlap} overlaps ${control}, the directory holding it. Launch the familiar where the working directory, its Git working tree and the project opencode finds for it are all apart from that directory.`;
  }
}

/** routing and the wrapper check the launch directory and Git work tree before starting a server. */
export async function launchRefusal(
  directory: string,
  control: string,
  signal: AbortSignal,
  denied: readonly string[] = [],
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

    return launchOverlap([cwd, repository], control, denied);
  } catch (error) {
    signal.throwIfAborted();

    return `Could not tell whether ${directory} is in a Git checkout that holds Witch's control directory: ${errorMessage(error)}`;
  }
}
