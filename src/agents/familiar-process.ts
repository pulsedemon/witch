import { bindingOptions, cliOptions } from '../cli-options.js';
import type { ProcessIdentity } from '../core/state.js';
import { errorMessage } from '../errors.js';
import { controlWindow } from '../persistence/control-window.js';
import {
  processArguments,
  ps,
  runs,
  runsBefore,
  settleBefore,
  terminateBefore,
} from '../persistence/process.js';
import { shellWords } from './tool-title.js';

/** a wrapper's own pid and its native child's, as the wrapper reports them. */
export interface ReportedProcesses {
  wrapper: number;
  child: number;
}

/** the accepted wrapper and native child, identified by Witch's own reads. */
export interface FamiliarProcesses {
  wrapper: ProcessIdentity;
  child: ProcessIdentity;
}

const cleanupMs = 5000;

/** true when `argv` is `prefix`'s exec'd words followed by Witch options that select Claude familiar mode and keep the binding. */
export function claudeFamiliarArgv(
  argv: readonly string[],
  prefix: string,
): boolean {
  let expected = shellWords(prefix)?.words ?? [];

  // `env` replaces itself with node, so the running wrapper's argv starts after its assignments
  if (expected[0] === 'env') {
    let after = 1;

    while (/^[A-Za-z_][A-Za-z_0-9]*=/.test(expected[after] ?? '')) after++;

    expected = expected.slice(after);
  }

  if (!expected.length || !expected.every((word, i) => argv[i] === word))
    return false;

  let claude = false;

  for (let at = expected.length; at < argv.length; at++) {
    const word = argv[at]!;

    if (word === '--') break;

    const option = /^--([^=]+)(=[\s\S]*)?$/.exec(word);

    if (!option) return false;

    const name = option[1]!;

    if ((bindingOptions as readonly string[]).includes(name)) return false;

    const config = (cliOptions as Record<string, { type: string } | undefined>)[
      name
    ];

    if (!config) return false;

    if (config.type === 'string' && option[2] === undefined) {
      const value = argv[++at];

      if (value === undefined || value.startsWith('--')) return false;
    }

    // the CLI refuses a wrapper given both modes, so it never runs as this session's Claude familiar
    if (name === 'familiar-codex') return false;

    if (name === 'familiar-claude') claude = true;
  }

  return claude;
}

/**
 * Witch's own identities for a reported pair, accepted only when the child's parent is the wrapper and the wrapper runs as
 * this session's Claude familiar. throws the reason it refuses, including the inspection outlasting the control window the
 * wrapper waits for its answer.
 */
export async function inspectFamiliarProcesses(
  reported: ReportedProcesses,
  prefix: string,
): Promise<FamiliarProcesses> {
  const deadline = performance.now() + controlWindow;
  const timeout = () => Math.max(1, Math.ceil(deadline - performance.now()));

  const within = async <T>(work: () => Promise<T>): Promise<T> => {
    const result =
      performance.now() < deadline
        ? await settleBefore(work(), deadline)
        : undefined;

    if (result === undefined)
      throw new Error('The familiar process inspection timed out.');

    return result;
  };

  const rows = await within(() =>
    ps('pid=,ppid=,lstart=', [reported.wrapper, reported.child], {
      timeout: timeout(),
    }),
  );

  const found = new Map(
    rows.flatMap((line) => {
      const row = /^\s*(\d+)\s+(\d+)\s+(.+?)\s*$/.exec(line);

      return row
        ? [[Number(row[1]), { parent: Number(row[2]), started: row[3]! }]]
        : [];
    }),
  );

  const wrapper = found.get(reported.wrapper);
  const child = found.get(reported.child);

  if (!wrapper || !child || child.parent !== reported.wrapper)
    throw new Error('The reported native process is not the wrapper’s child.');

  const argv = (
    await within(() =>
      processArguments([reported.wrapper], { timeout: timeout() }),
    )
  ).get(reported.wrapper);

  if (!argv || !claudeFamiliarArgv(argv, prefix))
    throw new Error(
      'The reported wrapper is not a Claude familiar of this session.',
    );

  const identity = { pid: reported.wrapper, started: wrapper.started };

  // a pid reused between the two reads would pair one process's arguments with another's identity
  if (!(await within(() => runs(identity, { timeout: timeout() }))))
    throw new Error('The reported wrapper exited during its inspection.');

  return {
    wrapper: identity,
    child: { pid: reported.child, started: child.started },
  };
}

/**
 * stops the accepted child once its wrapper is gone, within one 5 s deadline from the first lookup through the exit, and
 * returns why Witch could not confirm the child ended, if it couldn't. a live wrapper keeps its own cleanup, and `closing`
 * is read again just before the signal.
 */
export async function stopOrphan(
  processes: FamiliarProcesses,
  closing: () => boolean,
): Promise<string | undefined> {
  const deadline = performance.now() + cleanupMs;

  const unanswered =
    'its process lookup did not answer before the 5 s cleanup deadline';

  try {
    const wrapper = await runsBefore(processes.wrapper, deadline);

    if (wrapper === undefined) return unanswered;

    if (wrapper) return;

    const child = await runsBefore(processes.child, deadline);

    if (child === undefined) return unanswered;

    if (!child || closing()) return;

    if (!(await terminateBefore(processes.child, deadline)))
      return `its native process ${processes.child.pid} was still running at the 5 s cleanup deadline`;
  } catch (error) {
    return errorMessage(error);
  }
}
