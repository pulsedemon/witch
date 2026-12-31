import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { mkdir, readdir, rm } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { join } from 'node:path';
import { errorMessage } from '../../errors.js';
import { interruptibleRead } from '../../core/review/review-files.js';
import { openLocked, tryOpenLocked } from '../../persistence/lock.js';
import { familiarRunVariable } from '../familiar-runtime.js';
import { nativeLaunch } from '../native-launch.js';
import { stopDeadline, terminateChild } from '../shutdown.js';
import { readLines, watchChild, withTail } from '../stderr.js';
import type { ChildExit } from '../stderr.js';
import { OpencodeClient } from './client.js';
import type { FamiliarProvider } from './providers.js';

/** the agent Witch defines for familiars; opencode's built-in agents allow its shell. */
const agent = 'witch';

/**
 * the launching environment the server keeps; an inherited `OPENCODE_*` value could add MCP servers, plugins or agents.
 * the run marker lets Witch find a server whose detached runner died before reporting it.
 */
const inherited = [
  'PATH',
  'HOME',
  'TMPDIR',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  familiarRunVariable,
];

/**
 * a read-only agent on `model`. denying everything else denies `external_directory`, which opencode asks for a path
 * outside the working directory and the project directory it resolves, by path name. grep and glob check only their
 * pattern inside those, so the wrapper refuses a launch where they overlap the directory holding Witch's control directory.
 * a symlink inside them passes those checks. on macOS the launch sandbox denies reads through it.
 */
export function familiarConfig(
  model: string,
  provider: Pick<FamiliarProvider, 'id' | 'body' | 'system'>,
  findings?: { url: string; authorization: string },
) {
  const reference = `${provider.id}/${model}`;

  return {
    model: reference,
    default_agent: agent,
    update: 'disable',
    share: 'disabled',
    ...(provider.body && {
      providers: { [provider.id]: { body: provider.body } },
    }),
    // served by the wrapper over loopback, since a server the sandboxed opencode spawned couldn't read Witch's install
    ...(findings && {
      mcp: {
        servers: {
          witch: {
            type: 'remote',
            url: findings.url,
            headers: { Authorization: findings.authorization },
            oauth: false,
          },
        },
      },
    }),
    agents: {
      [agent]: {
        mode: 'primary',
        model: reference,
        ...(provider.system && {
          system: findings
            ? `${provider.system} Witch also gives you a report_findings tool for this review. The review prompt says when to use it.`
            : provider.system,
        }),
        permissions: [
          { action: '*', resource: '*', effect: 'deny' },
          ...[
            'read',
            'grep',
            'glob',
            ...(findings ? ['witch_report_findings'] : []),
          ].map((action) => ({
            action,
            resource: '*',
            effect: 'allow',
          })),
        ],
      },
      // without a model, opencode titles the session with the provider's small model, which the allowlist doesn't name
      title: { model: reference },
    },
  };
}

/** the environment every opencode Witch runs gets: the allowlisted launch variables, an empty config home and no project config. */
export function launchEnvironment(configHome: string): NodeJS.ProcessEnv {
  return {
    ...Object.fromEntries(
      inherited.flatMap((name) =>
        process.env[name] === undefined ? [] : [[name, process.env[name]]],
      ),
    ),
    XDG_CONFIG_HOME: configHome,
    OPENCODE_DISABLE_PROJECT_CONFIG: '1',
    OPENCODE_DISABLE_AUTOUPDATE: '1',
  };
}

/**
 * a home `<id>` has the lock file `<id>.lock` beside it, created first and held by the wrapper and, through an inherited
 * descriptor, its server.
 */
const homeLock =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.lock$/;

/**
 * removes the homes whose lock nothing holds: a wrapper killed before it could stop its server, or one whose stop
 * wasn't confirmed, leaves its home until both processes are gone. a home that can't be removed keeps its lock file
 * for a later launch.
 */
async function removeAbandoned(homes: string): Promise<void> {
  for (const name of await readdir(homes)) {
    if (!homeLock.test(name)) continue;

    const file = join(homes, name);

    // another launch can remove the lock file after the directory read
    const lock = await tryOpenLocked(file, constants.O_RDWR).catch(
      () => undefined,
    );

    if (!lock) continue;

    try {
      await rm(file.slice(0, -'.lock'.length), {
        recursive: true,
        force: true,
      });

      await rm(file, { force: true });
    } catch {
      // the others can still go
    } finally {
      await lock.close();
    }
  }
}

interface Home {
  directory: string;
  lock: FileHandle;
  /** releases the lock either way, and leaves the lock file for a later launch when the home can't be removed. */
  remove(): Promise<void>;
}

/**
 * a fresh empty config home beneath `homes`, which keeps the user's global opencode config out, with its held lock.
 * `homes` is Witch's, outside session scratch: an agent that can write the home could plant config or a due automation
 * before the server reads it.
 */
async function emptyConfigHome(homes: string): Promise<Home> {
  try {
    await mkdir(homes, { recursive: true, mode: 0o700 });

    // serialize the sweep with creation: Linux takes a file's lock after the open, where a sweep could remove it first
    const turn = await openLocked(
      homes,
      constants.O_RDONLY | constants.O_DIRECTORY,
    );

    try {
      await removeAbandoned(homes).catch(() => {});
      const directory = join(homes, randomUUID());
      const file = `${directory}.lock`;

      const lock = await openLocked(
        file,
        constants.O_RDWR | constants.O_CREAT | constants.O_EXCL,
        { mode: 0o600 },
      );

      try {
        await mkdir(directory, { mode: 0o700 });
      } catch (error) {
        await rm(file, { force: true }).catch(() => {});
        await lock.close();

        throw error;
      }

      return {
        directory,
        lock,
        remove: async () => {
          try {
            await rm(directory, { recursive: true, force: true });
            await rm(file, { force: true });
          } finally {
            await lock.close();
          }
        },
      };
    } finally {
      await turn.close();
    }
  } catch (error) {
    const refused = ['EPERM', 'EACCES'].includes(
      (error as NodeJS.ErrnoException).code ?? '',
    );

    throw new Error(
      // a native sandbox that confines writes to the checkout and scratch refuses this before seatbelt refuses the server
      `Witch couldn't create opencode's home in ${homes}, so opencode didn't start: ${errorMessage(error)}.${refused ? ' If a native sandbox refused it, launch the familiar outside the sandbox' : ''}`,
      { cause: error },
    );
  }
}

const sandboxExec = '/usr/bin/sandbox-exec';

/** macOS checks resolved paths, including reads through a symlink. pass paths as parameters to keep quotes literal. */
export function withoutReads(
  executable: string,
  denied: readonly string[],
): [command: string, ...leading: string[]] {
  if (process.platform !== 'darwin') return [executable];

  const parameters = denied.flatMap((path, i) => ['-D', `DENIED${i}=${path}`]);

  const rules = denied.map(
    (_, i) => `(deny file-read* (subpath (param "DENIED${i}")))`,
  );

  return [
    sandboxExec,
    ...parameters,
    '-p',
    '(version 1)(allow default)' + rules.join(''),
    executable,
  ];
}

export interface OpencodeServer {
  child: ChildProcess;
  exit: ChildExit;
  client: OpencodeClient;
  /** stops the server and, once its exit is confirmed, removes the config and data directories it was given. */
  stop(): Promise<void>;
}

/**
 * starts `opencode serve` on a free local port behind a per-launch password, resolving once it is listening. on macOS
 * the server and its children can't read beneath any of the real paths in `denied`, and a launch that can't apply that fails.
 * the server runs the automations its data directory stores, shell commands included, so it gets a fresh one and
 * what `provider` needs in its environment, such as OpenRouter's key.
 */
export async function startServer({
  executable,
  cwd,
  homes,
  model,
  provider,
  denied,
  signal,
  findings,
}: {
  executable: string;
  cwd: string;
  homes: string;
  model: string;
  provider: FamiliarProvider;
  denied: readonly string[];
  signal: AbortSignal;
  findings?: { url: string; authorization: string };
}): Promise<OpencodeServer> {
  // before the home exists, so a provider that can't be reached leaves nothing to remove
  const reach = provider.environment();
  const created = emptyConfigHome(homes);

  // a stalled filesystem can hold this past the startup deadline, so a stop leaves it to settle and then removes it
  const {
    directory: home,
    lock,
    remove,
  } = await interruptibleRead(() => created, signal).catch((error: unknown) => {
    // a removal that fails leaves the lock file for a later launch
    void created.then(({ remove }) => remove()).catch(() => {});

    throw error;
  });

  const password = randomBytes(24).toString('base64url');
  let child: ChildProcess;

  try {
    signal.throwIfAborted();

    child = nativeLaunch(executable, (real) => {
      const [command, ...leading] = withoutReads(real, denied);

      return spawn(
        command,
        [...leading, 'serve', '--hostname', '127.0.0.1', '--port', '0'],
        {
          cwd,
          env: {
            ...launchEnvironment(home),
            // opencode reads its config from `opencode` beneath the home, so the data beside it stays out of it
            XDG_DATA_HOME: join(home, 'data'),
            ...reach,
            OPENCODE_PASSWORD: password,
            OPENCODE_CONFIG_CONTENT: JSON.stringify(
              familiarConfig(model, provider, findings),
            ),
          },
          // the server inherits the lock, so its home stays while it lives, whatever becomes of this wrapper
          stdio: ['ignore', 'pipe', 'pipe', lock.fd],
          detached: false,
        },
      );
    });
  } catch (error) {
    await remove();

    throw error;
  }

  const exit = watchChild(child);

  const stop = async () => {
    try {
      await terminateChild(child, exit.closed, stopDeadline());
    } catch (error) {
      // a surviving server holds its own lock. leave its home for the next sweep without keeping the wrapper alive
      child.stdout?.destroy();
      child.stderr?.destroy();
      child.unref();
      await lock.close();

      throw error;
    }

    await remove();
  };

  try {
    const url = await new Promise<string>((resolve, reject) => {
      const ready = (line: string) => {
        const match = /listening on (http:\/\/127\.0\.0\.1:\d+)/.exec(line);

        if (match) resolve(match[1]!);
      };

      child.once('error', reject);
      readLines(child.stdout!, ready);
      readLines(child.stderr!, ready);

      void exit.closed.then(() => {
        const tail = exit.tail();

        reject(
          new Error(
            withTail(
              // seatbelt refuses a second sandbox inside one that is already applied
              tail.includes('sandbox_apply')
                ? "Witch couldn't deny opencode reads of its control directory, so opencode didn't start. Launch the familiar outside a native sandbox"
                : 'opencode exited before it listened',
              tail,
            ),
          ),
        );
      });

      if (signal.aborted) reject(signal.reason);

      signal.addEventListener('abort', () => reject(signal.reason), {
        once: true,
      });
    });

    return {
      child,
      exit,
      client: new OpencodeClient(url, password, agent, provider.id),
      stop,
    };
  } catch (error) {
    await stop();

    throw error;
  }
}
