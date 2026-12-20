import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { writeFile, readFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import type {
  AgentAdapter,
  AgentEvent,
  AgentSession,
  SessionOptions,
  TurnResult,
  UserRequest,
  UserResponse,
} from '../types.js';
import { setImmediate, setTimeout as delay } from 'node:timers/promises';
import { familiarMarker } from '../familiar-report.js';
import { skillCall } from '../../core/prompts.js';
import type { ProcessIdentity } from '../../core/state.js';
import {
  identifyProcesses,
  processArguments,
  processTable,
  sameProcess,
} from '../../persistence/process.js';
import { errorMessage } from '../../errors.js';

export type NativeScenario =
  'basic' | 'control' | 'background' | 'spell' | 'idle-run';

interface ScenarioRun {
  adapter: AgentAdapter;
  options: Omit<SessionOptions, 'onEvent' | 'onProcess'>;
  events: AgentEvent[];
  session: AgentSession;
  connect(resume?: string): Promise<AgentSession>;

  waitFor(
    what: string,
    predicate: () => boolean | Promise<boolean>,
    attempts?: number,
  ): Promise<void>;

  probeStarted(count: number): Promise<void>;

  watchTurn(turn: Promise<TurnResult>): void;

  writeProbe(source: string): Promise<void>;

  live: boolean;
  binding: NonNullable<SessionOptions['familiarBinding']>;
  runId: string;
  waitForEvent(
    from: number,
    what: string,
    matches: (event: AgentEvent) => boolean,
    timeout: number,
  ): Promise<void>;

  backgroundRunning(): Promise<void>;
}

const scenarios: Record<NativeScenario, (run: ScenarioRun) => Promise<void>> = {
  basic,
  control,
  background,
  spell,
  'idle-run': idleRun,
};

export function probeApproval(request: UserRequest): UserResponse {
  assert.equal(request.kind, 'approval', request.detail);
  const { command } = JSON.parse(request.detail) as { command?: string };

  assert.ok(
    command &&
      ['node probe.mjs', "/bin/zsh -lc 'node probe.mjs'"].includes(command),
    `Unexpected capture command: ${request.detail}`,
  );

  return { decision: 'accept' };
}

export async function nativeScenario(
  adapter: AgentAdapter,
  options: Omit<SessionOptions, 'onEvent' | 'onProcess'>,
  scenario: NativeScenario,
  report: (event: AgentEvent) => void = () => {},
  live = false,
) {
  const events: AgentEvent[] = [];

  const writeProbe = (source: string) =>
    writeFile(join(options.cwd, 'probe.mjs'), source);

  const probes = new Map<string, ProcessIdentity>();
  let nativeProcess: ProcessIdentity | undefined;
  const failures: unknown[] = [];
  let finished = false;
  const abort = new AbortController();
  const received = new EventEmitter();

  const signal = options.signal
    ? AbortSignal.any([options.signal, abort.signal])
    : abort.signal;

  const watchTurn = (turn: Promise<TurnResult>) => {
    void turn.then(
      (result) => {
        if (result.status === 'failed')
          abort.abort(new Error(result.error ?? 'Native turn failed'));
      },
      (error: unknown) => {
        abort.abort(error);
      },
    );
  };

  const waitFor = (
    what: string,
    predicate: () => boolean | Promise<boolean>,
    attempts = 150,
    detail?: () => string,
  ) =>
    until(
      what,
      () => {
        signal.throwIfAborted();

        return predicate();
      },
      attempts,
      detail,
    );

  const probeStarted = (count: number) => {
    const polls = new ProbePolls();
    const waiting = performance.now();

    return waitFor(
      'native probe process',
      async () => {
        const observation =
          nativeProcess && (await probeProcesses(nativeProcess, options.cwd));

        polls.record(performance.now() - waiting, observation);

        if (observation?.state === 'matched')
          for (const probe of observation.probes)
            probes.set(`${probe.pid}:${probe.started}`, probe);

        return probes.size >= count;
      },
      4500,
      () => polls.report(),
    );
  };

  const onEvent = (event: AgentEvent) => {
    events.push(event);
    report(event);

    if (event.type === 'request') {
      try {
        run.session.respond(event.request.id, probeApproval(event.request));
      } catch (error) {
        abort.abort(error);
      }
    }

    received.emit('event');
  };

  const binding = {
    directory: join(options.cwd, 'control'),
    conversation: 'native-protocol',
    activation: '00000000-0000-4000-8000-000000000309',
  };

  const connect = (resume?: string) =>
    adapter.connect({
      ...options,
      signal,
      resume,
      onEvent,
      onProcess: async (pid) => {
        if (live)
          nativeProcess =
            pid === undefined
              ? undefined
              : (await identifyProcesses([pid])).get(pid);
      },
      familiarBinding: binding,
    });

  const run: ScenarioRun = {
    adapter,
    options,
    events,
    session: await connect(),
    connect,
    waitFor,
    probeStarted,
    watchTurn,
    writeProbe,
    live,
    binding,
    runId: '00000000-0000-4000-8000-000000000310',
    async waitForEvent(from, what, matches, timeout) {
      const ready = () => events.slice(from).some(matches);

      if (live) return waitFor(what, ready, 4500);

      const deadline = setTimeout(
        () => abort.abort(new Error(`Timed out waiting for ${what}`)),
        timeout,
      );

      try {
        while (!ready()) {
          from = events.length;
          await once(received, 'event', { signal });
        }

        signal.throwIfAborted();
      } finally {
        clearTimeout(deadline);
      }
    },
    backgroundRunning: () =>
      waitFor(
        'native background membership',
        () =>
          events.some(
            (event) =>
              event.type === 'command' && event.command.status === 'running',
          ),
        1500,
      ),
  };

  try {
    await scenarios[scenario](run);
    finished = true;
  } catch (error) {
    // a failed approval aborts the session, so the turn's own failure only says it was aborted
    failures.push(abort.signal.aborted ? abort.signal.reason : error);
  } finally {
    try {
      await run.session.close();
    } catch (error) {
      failures.push(error);
    }

    if (live) {
      try {
        if (
          finished &&
          ['control', 'background', 'idle-run'].includes(scenario)
        )
          assert.ok(
            probes.size > 0,
            'Native probe process identity was not observed',
          );

        if (probes.size) await confirmProbeExit([...probes.values()]);
      } catch (error) {
        failures.push(error);
      }
    }
  }

  if (failures.length === 1) throw failures[0];

  if (failures.length)
    throw new AggregateError(failures, failures.map(errorMessage).join('\n'));

  return events;
}

/** what one probe poll found under `native`. */
export type ProbeObservation = {
  native: ProcessIdentity;
  /** milliseconds spent reading the process table and arguments. */
  read: number;
} & (
  | {
      state: 'matched';
      /** `args` is absent when the process's arguments couldn't be read. */
      descendants: (ProcessIdentity & { ppid: number; args?: string[] })[];
      /** the `node probe.mjs` descendants. */
      probes: ProcessIdentity[];
    }
  | { state: 'missing' }
  /** `started` is the start time of the process now holding the native pid. */
  | { state: 'replaced'; started: string }
);

export async function probeProcesses(
  native: ProcessIdentity,
  cwd: string,
): Promise<ProbeObservation> {
  const reading = performance.now();
  const rows = await processTable();
  const row = rows.find(({ pid }) => pid === native.pid);

  if (!sameProcess(row, native))
    return {
      native,
      read: performance.now() - reading,
      ...(row
        ? { state: 'replaced' as const, started: row.started }
        : { state: 'missing' as const }),
    };

  const owned = new Set([native.pid]);
  let added = true;

  while (added) {
    added = false;

    for (const row of rows)
      if (owned.has(row.ppid) && !owned.has(row.pid)) {
        owned.add(row.pid);
        added = true;
      }
  }

  owned.delete(native.pid);
  const argumentsByPid = await processArguments([...owned]);

  const descendants = rows
    .filter(({ pid }) => owned.has(pid))
    .map(({ pid, started, ppid }) => ({
      pid,
      started,
      ppid,
      ...(argumentsByPid.has(pid) && { args: argumentsByPid.get(pid) }),
    }));

  return {
    native,
    state: 'matched',
    descendants,
    probes: descendants.flatMap(({ pid, started, args }) =>
      args &&
      basename(args[0] ?? '') === 'node' &&
      (args[1] === 'probe.mjs' || args[1] === join(cwd, 'probe.mjs'))
        ? [{ pid, started }]
        : [],
    ),
    read: performance.now() - reading,
  };
}

const keptRuns = 30;

/** consecutive probe polls that saw the same thing, for a timeout report that names what each poll saw. */
export class ProbePolls {
  private readonly runs: {
    seen: string;
    count: number;
    first: number;
    last: number;
    longestRead: number;
  }[] = [];

  private dropped = 0;

  /** `at` is the poll's milliseconds since the wait began; no observation means no native process was known. */
  record(at: number, observation?: ProbeObservation): void {
    const seen = describePoll(observation);
    const read = observation?.read ?? 0;
    const run = this.runs.at(-1);

    if (run?.seen === seen) {
      run.count++;
      run.last = at;
      run.longestRead = Math.max(run.longestRead, read);

      return;
    }

    this.runs.push({ seen, count: 1, first: at, last: at, longestRead: read });

    if (this.runs.length > keptRuns) {
      this.runs.shift();
      this.dropped++;
    }
  }

  report(): string {
    const seconds = (milliseconds: number) =>
      `${(milliseconds / 1000).toFixed(1)} s`;

    return [
      ...(this.dropped
        ? [`(${this.dropped} earlier runs of polls dropped)`]
        : []),
      ...this.runs.map(
        ({ seen, count, first, last, longestRead }) =>
          `${count === 1 ? `${seconds(first)}, 1 poll` : `${seconds(first)} to ${seconds(last)}, ${count} polls`}, longest read ${Math.round(longestRead)} ms: ${seen}`,
      ),
    ].join('\n');
  }
}

function describePoll(observation: ProbeObservation | undefined): string {
  if (!observation) return 'no native process';

  const identity = `native ${observation.native.pid} started ${observation.native.started}`;

  if (observation.state === 'missing') return `${identity} is gone`;

  if (observation.state === 'replaced')
    return `${identity} was replaced by a process started ${observation.started}`;

  if (!observation.descendants.length) return `${identity}, no descendants`;

  return `${identity}, descendants ${observation.descendants
    .map(
      ({ pid, ppid, args }) =>
        `${pid} (ppid ${ppid}) ${args ? JSON.stringify(args) : 'arguments unreadable'}`,
    )
    .join(', ')}`;
}

async function basic(run: ScenarioRun): Promise<void> {
  const { adapter, options, events, connect, writeProbe, live } = run;

  const selected = (await run.session.models()).find(
    ({ id }) => id === options.model,
  );

  assert.ok(selected);
  await run.session.skills();
  await run.session.selectModel(options.model!, 'medium');
  assert.equal(run.session.info.model, selected.resolved ?? selected.id);
  assert.equal(run.session.info.effort, 'medium');

  const answer = await run.session.send(
    'Reply with only the marker in the supplied context. Do not use tools, spells or delegation.',
    { context: 'The protocol check marker is WITCH_CONTEXT_309.' },
  );

  assert.equal(answer.status, 'completed', answer.error);
  assert.equal(answer.text.trim(), 'WITCH_CONTEXT_309');

  if (adapter.id === 'codex') {
    const shell = await run.session.shell('printf WITCH_SHELL_309');
    assert.equal(shell.status, 'completed', shell.error);

    assert.ok(
      events.some(
        (event) =>
          event.type === 'tool' && event.text.includes('WITCH_SHELL_309'),
      ),
    );
  }

  await writeProbe(
    "import {writeFileSync} from 'node:fs'; writeFileSync('probe-result', 'WITCH_TOOL_309'); console.log('WITCH_TOOL_309');\n",
  );

  const tool = await run.session.send(
    adapter.id === 'codex'
      ? 'Run exactly `node probe.mjs` in this directory once, requesting native permission first if the sandbox is read-only. Do not read other files, load spells or delegate. Then reply only WITCH_TOOL_DONE_309.'
      : 'Run exactly `node probe.mjs` in this directory once. Do not read other files, load spells or delegate. Then reply only WITCH_TOOL_DONE_309.',
  );

  assert.equal(tool.status, 'completed', tool.error);
  assert.match(tool.text.trim(), /(?:^|\n)WITCH_TOOL_DONE_309$/);

  if (live)
    assert.equal(
      await readFile(join(options.cwd, 'probe-result'), 'utf8'),
      'WITCH_TOOL_309',
    );

  const compact = await run.session.compact();
  assert.equal(compact.status, 'completed', compact.error);
  assert.ok(events.some(({ type }) => type === 'compacted'));
  const id = run.session.info.id;
  await run.session.close();
  run.session = await connect(id);
  assert.equal(run.session.info.id, id);

  const resumed = await run.session.send(
    'Reply only WITCH_RESUMED_309. Do not use tools, spells or delegation.',
  );

  assert.equal(resumed.status, 'completed', resumed.error);
  assert.equal(resumed.text.trim(), 'WITCH_RESUMED_309');
}

async function control(run: ScenarioRun): Promise<void> {
  const { events, probeStarted, watchTurn, writeProbe, live, waitForEvent } =
    run;

  // a Claude replay keeps recorded order, which answers the approval before the steer or interrupt
  const probeRunning = async (from: number, what: string, count: number) => {
    await waitForEvent(
      from,
      what,
      (event) => event.type === 'tool' && !event.done,
      90_000,
    );

    if (live) await probeStarted(count);
    else if (run.adapter.id === 'claude') {
      await waitForEvent(
        from,
        `${what} approval`,
        (event) => event.type === 'request',
        3000,
      );

      // onEvent answered the request, but the SDK writes that reply only after its callback settles
      await setImmediate();
    }
  };

  await writeProbe(
    "console.log('WITCH_WAIT_309'); setTimeout(() => {}, 15000);\n",
  );

  const prompt =
    'Run exactly `node probe.mjs` in the foreground. Do not use other tools, spells or delegation. When it ends reply only WITCH_CONTROL_309.';

  const started = events.length;
  const sending = run.session.send(prompt);
  watchTurn(sending);
  await probeRunning(started, 'native tool start', 1);

  assert.equal(
    await run.session.steer('Also include STEER_309 in the final reply.'),
    true,
  );

  const steered = await within(sending, 120000, 'steered native turn');
  assert.equal(steered.status, 'completed', steered.error);
  assert.match(steered.text, /STEER_309/);
  const before = events.length;
  const interrupted = run.session.send(prompt);
  watchTurn(interrupted);
  await probeRunning(before, 'interrupt tool start', 2);
  await run.session.interrupt();
  const stopped = await interrupted;
  assert.equal(stopped.status, 'interrupted');

  // Codex can attach a native error to an interrupted turn
  if (run.adapter.id === 'claude') assert.equal(stopped.error, undefined);
}

async function spell(run: ScenarioRun): Promise<void> {
  const { events } = run;
  const skills = await run.session.skills();

  const cast = (from: number) =>
    events
      .slice(from)
      .some(
        (event) => event.type === 'spell' && event.cast.name === 'probe-spell',
      );

  let from = events.length;

  const agent = await run.session.send(
    'Run the probe spell with argument hi. Do not use a subagent.',
  );

  assert.equal(agent.status, 'completed', agent.error);
  assert.match(agent.text, /PROBE CAST hi/);
  assert.ok(cast(from), 'the agent casts the probe spell');
  from = events.length;

  const familiar = await run.session.send(
    'Launch exactly one subagent. Its task: run the relay spell with argument fam and report what it said. Wait for it, then repeat its report.',
  );

  assert.equal(familiar.status, 'completed', familiar.error);

  assert.ok(
    events
      .slice(from)
      .some(
        (event) =>
          event.type === 'subagent' &&
          event.subagent.spells?.some(({ name }) => name === 'relay-spell'),
      ),
    'a familiar casts the relay spell',
  );

  from = events.length;
  const prompt = '/probe-spell hello';
  const call = skillCall(prompt, skills);
  assert.ok(call, 'the probe spell is listed');
  const user = await run.session.send(prompt, { skill: call });
  assert.equal(user.status, 'completed', user.error);
  assert.match(user.text, /PROBE CAST hello/);
  assert.ok(cast(from), 'the user casts the probe spell');
}

async function idleRun(run: ScenarioRun): Promise<void> {
  const {
    options,
    events,
    waitFor,
    probeStarted,
    writeProbe,
    live,
    backgroundRunning,
  } = run;

  // the second run, started by Claude Code after the brew ends, sleeps so a prompt lands inside it
  await writeProbe(
    "import {existsSync} from 'node:fs'; if (existsSync('emit')) setTimeout(() => console.log('WITCH_SLOW_505'), 8000); else { const timer = setInterval(() => { if (existsSync('emit')) { clearInterval(timer); console.log('WITCH_DONE_505'); } }, 20); }\n",
  );

  const started = await run.session.send(
    'Run exactly `node probe.mjs` with Bash run_in_background=true. Do not read files, load spells or delegate. Reply only WITCH_BACKGROUND_505 after starting it. When it finishes, run exactly `node probe.mjs` once more in the foreground, then reply only WITCH_NATIVE_505.',
  );

  assert.equal(started.status, 'completed', started.error);
  await backgroundRunning();

  if (live) await probeStarted(1);

  const from = events.length;
  await writeFile(join(options.cwd, 'emit'), 'emit');

  // the approval comes from the run Claude Code starts once the brew ends, and is answered as it arrives, so the
  // prompt follows it on the wire
  await waitFor(
    'native tool approval',
    () => events.slice(from).some((event) => event.type === 'request'),
    3000,
  );

  // Claude Code takes the prompt into its own run at the next tool boundary, and that run's result names it
  if (live) await probeStarted(2);

  const prompted = await run.session.send(
    'Reply only WITCH_PROMPT_505. Do not use tools, spells or delegation.',
  );

  assert.equal(prompted.status, 'completed', prompted.error);
  assert.equal(prompted.text.trim(), 'WITCH_PROMPT_505');

  await waitFor(
    'native idle',
    () =>
      events.findLast((event) => event.type === 'running')?.running === false,
    3000,
  );
}

async function background(run: ScenarioRun): Promise<void> {
  const {
    adapter,
    options,
    events,
    waitFor,
    probeStarted,
    writeProbe,
    live,
    binding,
    runId,
    backgroundRunning,
  } = run;

  await writeProbe(
    `import {existsSync} from 'node:fs'; const timer = setInterval(() => { if (existsSync('emit')) { process.stdout.write(${JSON.stringify(familiarMarker({ version: 1, conversation: binding.conversation, activation: binding.activation, run: runId }))}); clearInterval(timer); } }, 20); setTimeout(() => {}, 120000);\n`,
  );

  const result = await run.session.send(
    adapter.id === 'claude'
      ? 'Run exactly `node probe.mjs` with Bash run_in_background=true. Do not read files, load spells or delegate. Reply only WITCH_BACKGROUND_309 after starting it. Do not wait for it or stop it.'
      : 'Run exactly `node probe.mjs` with exec_command yield_time_ms=1000. Request native permission if needed. Do not read files, load spells or delegate. Reply only WITCH_BACKGROUND_309 after starting it. Do not wait for it or stop it.',
  );

  assert.equal(result.status, 'completed', result.error);
  assert.match(result.text, /WITCH_BACKGROUND_309/);
  await backgroundRunning();

  if (live) await probeStarted(1);

  await writeFile(join(options.cwd, 'emit'), 'emit');

  await waitFor(
    'native output marker',
    async () =>
      (
        await run.session.familiar!.report(
          {
            kind: 'familiar-register',
            run: runId,
            name: 'protocol probe',
            runtime: 'codex',
          },
          Date.now() + 10000,
        )
      ).kind === 'familiar-registered',
    100,
  );

  assert.ok(
    events.some(
      (event) =>
        event.type === 'subagent' && event.subagent.name === 'protocol probe',
    ),
  );

  await run.session.familiar!.report(
    {
      kind: 'familiar-update',
      run: runId,
      sequence: 1,
      progress: { status: 'completed', report: 'WITCH_BACKGROUND_309' },
    },
    Date.now() + 10000,
  );

  assert.ok(
    events.some(
      (event) =>
        event.type === 'subagent' &&
        event.subagent.status === 'completed' &&
        event.subagent.report === 'WITCH_BACKGROUND_309',
    ),
  );
}

async function within(
  promise: Promise<TurnResult>,
  milliseconds: number,
  what: string,
): Promise<TurnResult> {
  let timer: ReturnType<typeof setTimeout> | undefined;

  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`${what} timed out`)),
          milliseconds,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function until(
  what: string,
  predicate: () => boolean | Promise<boolean>,
  attempts = 150,
  detail?: () => string,
): Promise<void> {
  for (let attempt = 0; attempt < attempts; attempt++) {
    if (await predicate()) return;

    await delay(20);
  }

  throw new Error(
    `Timed out waiting for ${what}${detail ? `\n${detail()}` : ''}`,
  );
}

async function confirmProbeExit(processes: ProcessIdentity[]): Promise<void> {
  const remaining = async () => {
    const actual = await identifyProcesses(
      processes.map((identity) => identity.pid),
    );

    return processes.filter((identity) =>
      sameProcess(actual.get(identity.pid), identity),
    );
  };

  for (let attempt = 0; attempt < 100; attempt++) {
    if (!(await remaining()).length) return;

    await delay(20);
  }

  const leaked = await remaining();

  for (const identity of leaked) {
    if (
      !sameProcess(
        (await identifyProcesses([identity.pid])).get(identity.pid),
        identity,
      )
    )
      continue;

    try {
      process.kill(identity.pid, 'SIGKILL');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
    }
  }

  await until('probe process cleanup', async () => !(await remaining()).length);

  assert.equal(
    leaked.length,
    0,
    `Native cleanup left probe processes running: ${leaked.map((identity) => identity.pid).join(', ')}`,
  );
}
