import { bindingOptions, cliOptions } from '../cli-options.js';
import type { ProcessIdentity } from '../core/state.js';
import { errorMessage } from '../errors.js';
import {
  processArguments,
  ps,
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

const inspectionMs = 5000;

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

    if (name === 'familiar-claude') claude = true;
  }

  return claude;
}

/**
 * Witch's own identities for a reported pair, accepted only when the child's parent is the wrapper and the wrapper runs as
 * this session's Claude familiar. throws the reason it refuses, including the 5 s inspection deadline passing.
 */
export async function inspectFamiliarProcesses(
  reported: ReportedProcesses,
  prefix: string,
): Promise<FamiliarProcesses> {
  const deadline = Date.now() + inspectionMs;
  const timeout = () => Math.max(1, deadline - Date.now());

  const within = async <T>(work: () => Promise<T>): Promise<T> => {
    const result =
      Date.now() < deadline ? await settleBefore(work(), deadline) : undefined;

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
  if (!(await within(() => runsBefore(identity, deadline))))
    throw new Error('The reported wrapper exited during its inspection.');

  return {
    wrapper: identity,
    child: { pid: reported.child, started: child.started },
  };
}

/** the outcome of a cleanup decision; `unconfirmed` carries why Witch could not confirm the child ended. */
export type OrphanStop =
  | { kind: 'skipped' }
  | { kind: 'stopped' }
  | { kind: 'unconfirmed'; reason: string };

/**
 * stops the accepted child once its wrapper is gone, within one 5 s deadline from the first lookup through the exit. a live
 * wrapper keeps its own cleanup, and `closing` is read again just before the signal.
 */
export async function stopOrphan(
  processes: FamiliarProcesses,
  closing: () => boolean,
): Promise<OrphanStop> {
  const deadline = Date.now() + inspectionMs;

  const unanswered = {
    kind: 'unconfirmed',
    reason: 'its process lookup did not answer before the 5 s cleanup deadline',
  } as const;

  try {
    const wrapper = await runsBefore(processes.wrapper, deadline);

    if (wrapper === undefined) return unanswered;

    if (wrapper) return { kind: 'skipped' };

    const child = await runsBefore(processes.child, deadline);

    if (child === undefined) return unanswered;

    if (!child) return { kind: 'skipped' };

    if (closing() || Date.now() >= deadline) return { kind: 'skipped' };

    return (await terminateBefore(processes.child, deadline))
      ? { kind: 'stopped' }
      : {
          kind: 'unconfirmed',
          reason: `its native process ${processes.child.pid} was still running at the 5 s cleanup deadline`,
        };
  } catch (error) {
    return { kind: 'unconfirmed', reason: errorMessage(error) };
  }
}
