import { isAbsolute, resolve } from 'node:path';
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
import {
  familiarOption,
  familiarRuntimeLabels,
  familiarRuntimes,
  type FamiliarRuntime,
} from './familiar-runtime.js';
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

/** the binding and modes a wrapper's Witch options select, or undefined when one isn't a Witch option. */
function witchOptions(words: readonly string[]) {
  const binding: Partial<Record<(typeof bindingOptions)[number], string>> = {};
  const modes: FamiliarRuntime[] = [];

  for (let at = 0; at < words.length; at++) {
    const word = words[at]!;

    if (word === '--') break;

    const option = /^--([^=]+)(?:=([\s\S]*))?$/.exec(word);

    if (!option) return;

    const name = option[1]!;

    const config = (cliOptions as Record<string, { type: string } | undefined>)[
      name
    ];

    if (!config) return;

    let value = option[2];

    if (config.type === 'string' && value === undefined) {
      value = words[++at];

      if (value === undefined || value.startsWith('--')) return;
    }

    if ((bindingOptions as readonly string[]).includes(name))
      binding[name as (typeof bindingOptions)[number]] = value;

    const mode = familiarRuntimes.find(
      (runtime) => familiarOption(runtime) === name,
    );

    if (mode) modes.push(mode);
  }

  return { binding, modes };
}

/**
 * true when `argv` runs `prefix`'s launch words, through its CLI entry, with Witch options that select `runtime`'s familiar
 * mode and the prefix's binding however they are spelled. the control directory must be absolute, since Witch doesn't know the
 * wrapper's cwd.
 */
export function familiarArgv(
  argv: readonly string[],
  prefix: string,
  runtime: FamiliarRuntime,
): boolean {
  let words = shellWords(prefix)?.words ?? [];

  // `env` replaces itself with node, so the running wrapper's argv starts after its assignments
  if (words[0] === 'env') {
    let after = 1;

    while (/^[A-Za-z_][A-Za-z_0-9]*=/.test(words[after] ?? '')) after++;

    words = words.slice(after);
  }

  const binds = (word: string) =>
    bindingOptions.some(
      (name) => word === `--${name}` || word.startsWith(`--${name}=`),
    );

  const entry = words.findIndex(binds);
  const launch = entry < 0 ? words : words.slice(0, entry);
  const host = witchOptions(words.slice(launch.length));
  const wrapper = witchOptions(argv.slice(launch.length));

  if (
    !host ||
    !wrapper ||
    !launch.length ||
    !launch.every((word, i) => argv[i] === word)
  )
    return false;

  const directory = wrapper.binding['control-dir'];

  if (directory !== undefined && !isAbsolute(directory)) return false;

  const same = (name: (typeof bindingOptions)[number]) => {
    const value = wrapper.binding[name];
    const expected = host.binding[name];

    return name === 'control-dir' && value && expected
      ? resolve(value) === resolve(expected)
      : value === expected;
  };

  // the CLI refuses a wrapper given more than one mode, so it never runs as this session's familiar
  return (
    wrapper.modes.length === 1 &&
    wrapper.modes[0] === runtime &&
    bindingOptions.every(same)
  );
}

const lookupOptions = { timeout: controlWindow };

/** the deadline comes first, so a lookup killed by its own timeout lands at or after it and still names the lookup. */
async function lookedUp<T>(lookup: string, work: () => Promise<T>): Promise<T> {
  const deadline = performance.now() + controlWindow;
  const result = await settleBefore(work(), deadline);

  if (result === undefined)
    throw new Error(`The familiar process inspection timed out ${lookup}.`);

  return result;
}

/**
 * Witch's own identities for a reported pair, accepted only when the child's parent is the wrapper and the wrapper runs as
 * this session's familiar on `runtime`. throws the reason it refuses, including a lookup outlasting its control window. the
 * wrapper polls while this runs, so each lookup gets its own window rather than sharing one.
 */
export async function inspectFamiliarProcesses(
  reported: ReportedProcesses,
  prefix: string,
  runtime: FamiliarRuntime,
): Promise<FamiliarProcesses> {
  // macOS ps reads the whole process table for more than one pid, which hangs, past SIGKILL, while any process blocks it
  const rows = await lookedUp('reading the process table', async () =>
    (
      await Promise.all(
        [reported.wrapper, reported.child].map((pid) =>
          ps('pid=,ppid=,lstart=', [pid], lookupOptions),
        ),
      )
    ).flat(),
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
    await lookedUp("reading the wrapper's arguments", () =>
      processArguments([reported.wrapper], lookupOptions),
    )
  ).get(reported.wrapper);

  if (!argv || !familiarArgv(argv, prefix, runtime))
    throw new Error(
      `The reported wrapper is not a ${familiarRuntimeLabels[runtime]} familiar of this session.`,
    );

  const identity = { pid: reported.wrapper, started: wrapper.started };

  // a pid reused between the two reads would pair one process's arguments with another's identity
  if (
    !(await lookedUp("rechecking the wrapper's identity", () =>
      runs(identity, lookupOptions),
    ))
  )
    throw new Error('The reported wrapper exited during its inspection.');

  return {
    wrapper: identity,
    child: { pid: reported.child, started: child.started },
  };
}

/**
 * Witch's own identity for a wrapper that left its command's process tree, accepted only when it leads its process group
 * and runs as this session's familiar on `runtime` under `run`. undefined while a process between it and `carrier` still
 * runs, since stopping the command's tree would still reach it. throws the reason it refuses.
 */
export async function inspectRunner(
  pid: number,
  carrier: number,
  run: string,
  prefix: string,
  runtime: FamiliarRuntime,
): Promise<ProcessIdentity | undefined> {
  const [line] = await lookedUp('reading the process table', () =>
    ps('ppid=,pgid=,lstart=', [pid], lookupOptions),
  );

  const row = /^\s*(\d+)\s+(\d+)\s+(.+?)\s*$/.exec(line ?? '');

  if (!row || Number(row[2]) !== pid)
    throw new Error('The detached familiar does not lead its process group.');

  const parent = Number(row[1]);

  if (parent === carrier) throw new Error('The familiar did not detach.');

  // an ancestor that exited leaves no row, which ends the walk like init does
  for (let ancestor = parent; ancestor > 1;) {
    const from = ancestor;

    const [next] = await lookedUp("reading the familiar's ancestry", () =>
      ps('ppid=', [from], lookupOptions),
    );

    ancestor = Number(next);

    if (ancestor === carrier) return;
  }

  const argv = (
    await lookedUp("reading the familiar's arguments", () =>
      processArguments([pid], lookupOptions),
    )
  ).get(pid);

  const end = argv?.indexOf('--') ?? -1;
  const own = end < 0 ? argv : argv?.slice(0, end);
  const named = own?.indexOf('--familiar-run') ?? -1;

  if (
    !argv ||
    !familiarArgv(argv, prefix, runtime) ||
    named < 0 ||
    own![named + 1] !== run
  )
    throw new Error(
      `The detached process is not a ${familiarRuntimeLabels[runtime]} familiar of this session.`,
    );

  const identity = { pid, started: row[3]! };

  // a pid reused between the two reads would pair one process's arguments with another's identity
  if (
    !(await lookedUp("rechecking the familiar's identity", () =>
      runs(identity, lookupOptions),
    ))
  )
    throw new Error('The detached familiar exited during its inspection.');

  return identity;
}

const unanswered =
  'its process lookup did not answer before the 5 s cleanup deadline';

/** whether the wrapper still runs, or undefined when `deadline` passes first. an exited wrapper its parent hasn't reaped is gone. */
async function wrapperRunsBefore(
  wrapper: ProcessIdentity,
  deadline: number,
): Promise<boolean | undefined> {
  const left = deadline - performance.now();

  if (left <= 0) return;

  const rows = await settleBefore(
    ps('pid=,stat=,lstart=', [wrapper.pid], { timeout: Math.ceil(left) }),
    deadline,
  );

  return rows?.some((line) => {
    const row = /^\s*(\d+)\s+(\S+)\s+(.+?)\s*$/.exec(line);

    return (
      Number(row?.[1]) === wrapper.pid &&
      row![3] === wrapper.started &&
      !row![2]!.startsWith('Z')
    );
  });
}

/**
 * stops the accepted child once its wrapper is gone, within one 5 s deadline from the first lookup through the exit, cut
 * short by `cutoff`, and returns why Witch could not confirm the child ended, if it couldn't. a live wrapper keeps its own
 * cleanup.
 */
export async function stopOrphan(
  processes: FamiliarProcesses,
  cutoff = Infinity,
): Promise<string | undefined> {
  const deadline = Math.min(performance.now() + cleanupMs, cutoff);

  try {
    const wrapper = await wrapperRunsBefore(processes.wrapper, deadline);

    if (wrapper === undefined) return unanswered;

    if (wrapper) return;

    const child = await runsBefore(processes.child, deadline);

    if (child === undefined) return unanswered;

    if (!child) return;

    if (!(await terminateBefore(processes.child, deadline)))
      return `its native process ${processes.child.pid} was still running at the 5 s cleanup deadline`;
  } catch (error) {
    return errorMessage(error);
  }
}

const watchMs = 1000;

interface Watch {
  name: string;
  processes: FamiliarProcesses;
  timer?: NodeJS.Timeout;
  stop?: Promise<void>;
  reported?: true;
}

/**
 * watches each accepted pair until its wrapper is gone, then stops the child, whatever became of the command and session
 * that carried it. a stop Witch couldn't confirm leaves a notice in `take()` until its owner can post it.
 */
export class FamiliarCleanup {
  private readonly watches = new Set<Watch>();
  private readonly pending: string[] = [];
  private cutoff?: number;
  private finished = false;

  /** `posted` runs whenever a notice is waiting. */
  constructor(private readonly posted: () => void) {}

  watch(name: string, processes: FamiliarProcesses): void {
    if (this.cutoff !== undefined) return;

    const watch: Watch = { name, processes };
    this.watches.add(watch);
    this.schedule(watch);
  }

  /** the notices waiting to be posted, which the caller now owns. */
  take(): string[] {
    return this.pending.splice(0);
  }

  /**
   * shutdown's last look, within one 5 s deadline: a wrapper still running keeps its own cleanup, and the stops of those
   * that are gone are awaited. nothing is signalled or reported once it returns.
   */
  async join(): Promise<void> {
    const deadline = performance.now() + cleanupMs;
    this.cutoff = deadline;

    await Promise.all(
      [...this.watches].map(async (watch) => {
        clearTimeout(watch.timer);

        if (!watch.stop) {
          const running = await wrapperRunsBefore(
            watch.processes.wrapper,
            deadline,
          ).catch(() => undefined);

          if (running === undefined) this.report(watch, unanswered);

          if (running !== false) return;

          this.stop(watch);
        }

        await settleBefore(watch.stop!, deadline);
        this.report(watch, unanswered);
      }),
    );

    this.finished = true;
    this.watches.clear();
  }

  private schedule(watch: Watch): void {
    watch.timer = setTimeout(() => void this.check(watch), watchMs).unref();
  }

  private async check(watch: Watch): Promise<void> {
    const running = await wrapperRunsBefore(
      watch.processes.wrapper,
      performance.now() + watchMs,
    ).catch(() => undefined);

    // shutdown's join has taken the watch over
    if (this.cutoff !== undefined) return;

    if (running === false) this.stop(watch);
    else this.schedule(watch);
  }

  private stop(watch: Watch): void {
    watch.stop = stopOrphan(watch.processes, this.cutoff).then((reason) => {
      if (reason === undefined) watch.reported = true;
      else this.report(watch, reason);

      this.watches.delete(watch);
    });
  }

  /** each watch reports once, so a stop settling as shutdown's deadline passes isn't counted twice. */
  private report(watch: Watch, reason: string): void {
    if (this.finished || watch.reported) return;

    watch.reported = true;

    this.pending.push(
      `Witch could not confirm cleanup of ${watch.name}: ${reason}`,
    );

    this.posted();
  }
}
