import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { nativeExecutable } from '../src/agents/executable.js';
import {
  callControl,
  type ControlBinding,
} from '../src/persistence/control.js';
import { installedAgents } from '../src/agents/registry.js';
import type { AgentSession } from '../src/agents/types.js';
import { controlPrefix } from '../src/cli/cli-control.js';
import { Coordinator } from '../src/core/coordinator.js';
import { SessionCoordination } from '../src/core/coordination/coordination.js';
import type { TypedReviewResult } from '../src/core/prompt-delivery.js';
import { JobWatch } from '../src/core/jobs/jobs.js';
import { router } from '../src/core/runtime/router.js';
import { checkConnections } from '../src/core/runtime/familiar-only.js';
import { Memory } from '../src/memory/memory.js';
import { DelegationStore } from '../src/persistence/delegation.js';
import { StateStore } from '../src/persistence/store.js';
import { identifyProcess, runs } from '../src/persistence/process.js';
import { quote } from '../src/shell.js';
import { preparedApproval } from './prepared-approval.js';

function argumentsOf(argv: string[]) {
  const [directory, from, mode, sourceModel, destinationModel, worker] = argv;

  assert.ok(
    directory &&
      (from === 'codex' || from === 'claude') &&
      (mode === 'active' ||
        mode === 'paused' ||
        mode === 'shutdown' ||
        (worker !== undefined && mode === 'stop')) &&
      sourceModel &&
      destinationModel &&
      (worker === undefined || worker === 'workspace' || worker === 'familiar'),
    'Supply a new scratch directory, source runtime, active, paused, shutdown or (with a worker) stop, source model, destination model and optionally workspace for a writable file worker or familiar for one the source agent launches. This check uses native account usage.',
  );

  return {
    directory,
    from,
    mode,
    sourceModel,
    destinationModel,
    worker,
  } as const;
}

const { directory, from, mode, sourceModel, destinationModel, worker } =
  argumentsOf(process.argv.slice(2));

const to = from === 'codex' ? 'claude' : 'codex';
const root = resolve(directory);
await mkdir(root, { mode: 0o700 });
const project = join(root, 'project');
const staging = join(root, 'staging');

for (const path of [project, staging, join(root, 'jobs'), join(root, 'tmp')])
  await mkdir(path);

process.env.TMPDIR = join(root, 'tmp');
process.env.CLAUDE_CODE_TMPDIR = process.env.TMPDIR;
execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: project });

await writeFile(
  join(project, 'check.md'),
  '# Word count\n\nCount the words in the opened document. Show zero for an empty document.\n',
);

const store = await StateStore.open(join(root, 'state'));
const memory = new Memory(join(store.root, 'memory.git'));
const entry = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
let binding: ControlBinding | undefined;
const controlDirectory = join(root, 'tmp/control');

const coordination = await SessionCoordination.open(
  store,
  memory,
  controlDirectory,
  (current, arbitrated) => {
    if (current.directory === controlDirectory) binding = current;

    return controlPrefix(
      current,
      entry,
      arbitrated,
      arbitrated ? undefined : join(store.root, 'opencode'),
    );
  },
);

const jobs = new JobWatch({ directory: join(root, 'jobs'), interval: 100 });
const agents = await installedAgents();
const sessions = new Map<string, AgentSession>();
const received: { session: AgentSession; text: string }[] = [];

for (const { adapter, executable } of agents) {
  assert.ok(executable, `${adapter.id} is not installed`);
  const connect = adapter.connect.bind(adapter);

  adapter.connect = async (...params) => {
    const session = await connect(...params);
    sessions.set(adapter.id, session);
    const send = session.send.bind(session);
    const steerReport = session.steerReport?.bind(session);

    session.send = async (prompt, options) => {
      const pending = options?.familiarReports;
      let reports = typeof pending === 'function' ? undefined : pending;

      const result = await send(
        prompt,
        typeof pending === 'function'
          ? {
              ...options,
              familiarReports: async () => {
                const batch = await pending();

                if (batch) reports = batch;

                return batch;
              },
            }
          : options,
      );

      if (result.status === 'completed' && options?.context)
        received.push({ session, text: options.context });

      if (
        result.familiarReportDelivery === 'consumed' ||
        (!result.familiarReportDelivery && result.status === 'completed')
      )
        for (const text of reports ?? []) received.push({ session, text });

      return result;
    };

    if (steerReport)
      session.steerReport = async (text) => {
        const outcome = await steerReport(text);

        if (outcome === 'consumed') received.push({ session, text });

        return outcome;
      };

    return session;
  };
}

const coordinator = new Coordinator(
  store,
  memory,
  agents,
  jobs,
  undefined,
  coordination,
  undefined,
  { staging },
  worker === 'workspace'
    ? nativeExecutable('claude', { environment: {} })
    : undefined,
);

coordination.ownFamiliars.reviewers = coordinator.reviewers;

const route = router(
  coordinator,
  await DelegationStore.open(join(store.root, 'delegation')),
  (deadline) => coordination.routingDemand(deadline),
  (lookup) => checkConnections(undefined, lookup),
);

let routed: number | undefined;

coordination.router = async (...params) => {
  const answer = await route(...params);

  if (answer.kind === 'route') routed = answer.routes.length;

  return answer;
};

async function until(
  description: string,
  check: () => boolean | Promise<boolean>,
) {
  const deadline = Date.now() + 150000;

  while (!(await check())) {
    assert.ok(
      Date.now() < deadline,
      `Timed out waiting for ${description} (${JSON.stringify({
        phase: coordinator.snapshot.phase,
        pendingModel: coordinator.snapshot.pendingModel?.id,
        nativeRunning: coordinator.snapshot.nativeRunning,
        sourceReserved: coordinator.snapshot.sourceReserved,
        brews: coordinator.snapshot.backgroundCommands.map(
          ({ description, status }) => `${status} ${description.slice(0, 60)}`,
        ),
        familiars: coordinator.snapshot.subagents.map(
          ({ name, status }) => `${status} ${name}`,
        ),
        requests: coordinator.snapshot.requests.map(({ title }) => title),
        background: [...sessions].map(([id, session]) => [
          id,
          session.closed,
          session.backgroundActive,
          session.switchBlocked,
        ]),
      })})`,
    );

    await delay(60);
  }
}

const running = () =>
  coordinator.snapshot.subagents.filter(
    (row) => row.status === 'running' && coordinator.reviewers.owns(row.id),
  );

async function sourceProcess() {
  const id = coordinator.snapshot.conversation!.id;
  const { records } = await store.records([id]);
  const identity = records[0]?.process;

  assert.ok(
    identity && (await runs(identity)),
    'Source native process is live',
  );

  return identity;
}

let review: Promise<TypedReviewResult> | undefined;
let switching: Promise<void> | undefined;
let sourceTurn: Promise<unknown> | undefined;

async function checkReviewers() {
  const source = sessions.get(from)!;
  const originalProcess = await sourceProcess();
  let ended = false;

  review = coordinator.review('check.md').finally(() => {
    ended = true;
  });

  await Promise.race([
    review,
    until(
      'routed reviewers to start',
      () => ended || (routed !== undefined && running().length === routed),
    ),
  ]);

  assert.ok(
    routed && running().length === routed,
    'The review ended before all routed workers ran',
  );

  const pair = routed === 2;
  const names = running().map((row) => row.name);

  if (mode !== 'active') await coordinator.interrupt();

  switching = coordinator.selectModel({ agent: to, id: destinationModel });

  await Promise.race([
    switching,
    until(
      'destination activation',
      () => coordinator.snapshot.conversation?.agent === to,
    ),
  ]);

  assert.equal(coordinator.snapshot.conversation?.agent, to);
  assert.equal(source.closed, true);
  assert.equal(await runs(originalProcess), false);

  assert.deepEqual(
    running()
      .map((row) => row.name)
      .sort(),
    [...names].sort(),
  );

  if (mode === 'paused' && pair) {
    await switching;
    const intermediate = sessions.get(to)!;
    const intermediateProcess = await sourceProcess();
    await coordinator.selectModel({ agent: from, id: sourceModel });
    assert.equal(intermediate.closed, true);
    assert.equal(await runs(intermediateProcess), false);

    assert.deepEqual(
      running()
        .map((row) => row.name)
        .sort(),
      [...names].sort(),
    );
  }

  const destination = sessions.get(mode === 'paused' && pair ? from : to)!;
  const listed = await jobs.list();

  if (mode === 'shutdown') {
    const groups = listed.filter((job) =>
      names.some((name) => job.command.includes(name)),
    );

    assert.equal(groups.length, names.length);

    const identities = await Promise.all(
      groups.map((job) => identifyProcess(job.group)),
    );

    assert.ok(identities.every((identity) => identity !== undefined));
    await coordinator.close();
    await switching;
    assert.equal(await review, false);

    for (const identity of identities)
      assert.equal(await runs(identity!), false);

    assert.equal(
      (await jobs.list()).some((job) =>
        groups.some(
          (old) => job.group === old.group && job.generation === old.generation,
        ),
      ),
      false,
    );

    process.stdout.write(
      `Passed shutdown with ${groups.length} retained reviewer(s).\n`,
    );
  } else {
    const victim = listed.find((job) =>
      names.some((name) => job.command.includes(name)),
    );

    if (pair) assert.ok(victim, 'No admitted reviewer in /jobs');

    const killed = pair
      ? names.find((name) => victim!.command.includes(name))
      : undefined;

    const survivor = names.find((name) => name !== killed)!;

    if (killed && victim) await jobs.stop(victim);

    if (mode === 'paused') {
      await until('validated report while paused', () =>
        coordinator.snapshot.items.some(
          (row) => row.text === `File review received from ${survivor}`,
        ),
      );

      assert.equal(received.length, 0);

      await coordinator.send(
        'Acknowledge the retained file-review report in one sentence. Do not edit files or run tools.',
      );
    }

    await until('accepted reviewer context', () =>
      received.some(
        (item) =>
          item.session === destination &&
          item.text.includes(`File review from ${survivor}:\n`),
      ),
    );

    await switching;
    assert.equal(await review, false);
    const rounds = await readdir(staging);
    assert.equal(rounds.length, 1);

    const report = await readFile(
      join(staging, rounds[0]!, survivor + '.md'),
      'utf8',
    );

    assert.ok(report.trim());

    assert.equal(
      received.reduce(
        (sum, input) => sum + input.text.split(report).length - 1,
        0,
      ),
      1,
    );

    assert.deepEqual(
      received
        .filter((item) => item.text.includes(report))
        .map((item) => item.session === destination),
      [true],
    );

    process.stdout.write(
      `Passed ${mode} switch from ${from}: closed source, ${killed ? `stopped ${killed}` : 'one routed worker, sibling stop untested'}, received ${survivor} once.\n`,
    );
  }
}

async function checkWorkspaceGrant() {
  const source = sessions.get(from)!;
  const identity = await sourceProcess();

  await writeFile(
    join(project, 'hold.py'),
    `from pathlib import Path
from time import sleep

Path("source-ready").touch()
while not Path("release-source").exists():
    sleep(0.1)
`,
  );

  sourceTurn = coordinator.send(
    'Run /usr/bin/python3 hold.py once in the foreground. Wait for it to exit and reply done. The script creates its readiness marker. Leave other files alone. The test driver handles the launch request.',
  );

  const id = coordinator.snapshot.conversation!.id;
  let current: string | undefined;

  await until('foreground command and launch authority', async () => {
    current = (await store.records([id])).records[0]?.activity?.id;

    return !!(
      binding &&
      current &&
      existsSync(join(project, 'source-ready')) &&
      coordination.familiarLaunchCommand(current)
    );
  });

  assert.ok(binding && current);
  const sourceBinding = binding;
  const turn = current;

  const request = (message: string) =>
    callControl(
      sourceBinding,
      { kind: 'launch-familiar', turn, message },
      Date.now() + 45000,
      undefined,
      true,
    );

  const grant = async (message: string, decision: 'accept' | 'decline') => {
    const result = request(message);

    const pending = () =>
      coordinator.snapshot.requests.find(
        (row) => row.title === 'Launch a Claude workspace familiar',
      );

    await until('workspace approval', () => !!pending());
    const prompt = pending()!;
    assert.ok(prompt.detail?.includes(project));

    assert.ok(
      prompt.detail.includes('Read, Write') &&
        prompt.detail.includes('runtime switches'),
    );

    assert.ok(prompt.detail.includes(message));
    await coordinator.respond(prompt.id, { decision });

    return result;
  };

  const declined = await grant(
    'Create denied.txt in this workspace.',
    'decline',
  );

  assert.equal(declined.kind, 'error');
  assert.match(declined.message, /launch declined/i);
  assert.equal(coordinator.snapshot.subagents.length, 0);

  await assert.rejects(readFile(join(project, 'denied.txt')), {
    code: 'ENOENT',
  });

  const accepted = await grant(
    'Read gate.txt in the workspace. If it does not exist yet, retry Read up to 15 times. When it exists, use Write to copy its exact contents to result.txt. Report completion.',
    'accept',
  );

  assert.equal(accepted.kind, 'familiar-launched');

  const row = () =>
    coordinator.snapshot.subagents.find((job) => job.id === accepted.run);

  assert.equal(row()?.status, 'running');

  if (mode === 'paused' || mode === 'shutdown') await coordinator.interrupt();

  switching = coordinator.selectModel({ agent: to, id: destinationModel });

  await until(
    'source exit and destination activation',
    () => source.closed && coordinator.snapshot.conversation?.agent === to,
  );

  assert.equal(await runs(identity), false);
  assert.equal(row()?.status, 'running');

  if (mode === 'shutdown' || mode === 'stop') {
    const tracked = (await jobs.list()).filter((job) =>
      job.command.includes('--restricted'),
    );

    assert.equal(tracked.length, 1);
    const process = await identifyProcess(tracked[0]!.group);
    assert.ok(process);

    if (mode === 'shutdown') await coordinator.close();
    else {
      await jobs.stop(tracked[0]!);

      await until(
        'stopped workspace familiar',
        () => row()?.status !== 'running',
      );

      assert.equal(row()?.status, 'stopped');
    }

    assert.equal(await runs(process), false);

    return;
  }

  const token = randomUUID();
  await writeFile(join(project, 'gate.txt'), token);
  await until('worker completion', () => row()?.status === 'completed');

  assert.equal(
    (await readFile(join(project, 'result.txt'), 'utf8')).trim(),
    token,
  );

  const report = row()!.report;
  assert.ok(report);

  if (mode === 'paused') {
    await until('paused report', () =>
      coordinator.snapshot.items.some((item) =>
        item.text.includes('Familiar report received from'),
      ),
    );

    assert.equal(
      received.some((item) => item.text.includes(report)),
      false,
    );

    await coordinator.send(
      'Acknowledge the workspace familiar report in one sentence. Use no tools.',
    );
  }

  const destination = sessions.get(to)!;

  await until('confirmed receipt of the workspace report', () =>
    received.some(
      (item) => item.session === destination && item.text.includes(report),
    ),
  );

  await switching;

  assert.equal(
    received.reduce((sum, item) => sum + item.text.split(report).length - 1, 0),
    1,
  );
}

/** the source agent launches one wrapper familiar, whose native runtime is the scripted Claude so only the two conversation runtimes use the account. */
async function checkFamiliar() {
  const source = sessions.get(from)!;
  const identity = await sourceProcess();
  const name = 'switch-familiar';
  const token = `SWITCH ANSWER ${randomUUID()}`;
  const reportFile = join(root, 'tmp', 'switch-report.txt');
  const native = join(root, 'native.mjs');

  const fixture = new URL('../test/fixtures/claude-task.mjs', import.meta.url)
    .href;

  await writeFile(join(project, 'review-reply.txt'), token);

  // holds its answer until the check writes to the `exit` pipe it creates in the project
  await writeFile(
    native,
    `#!${process.execPath}\nprocess.env.WITCH_FAMILIAR_FIXTURE = 'gated';\nawait import(${JSON.stringify(fixture)});\n`,
    { mode: 0o700 },
  );

  const command = `env WITCH_CLAUDE_EXECUTABLE=${quote(native)} ${coordination.commandPrefixes().familiar} --familiar-detach --familiar-claude ${name} --report-file ${quote(reportFile)} -- --model fixture --permission-prompts none <<'SWITCH_PROMPT'\nAnswer with the prepared reply.\nSWITCH_PROMPT`;

  sourceTurn = coordinator
    .send(
      `This isolated check is authorized. Launch exactly this command once from ${project}, the way your instructions say to launch a familiar (${from === 'claude' ? 'Bash with run_in_background: true' : 'exec_command with sandbox_permissions require_escalated and yield_time_ms 1000'}), keeping its stdout connected. Then wait for it to exit and reply DONE. Do not rerun it, stop it, delegate or do any other work. The test driver answers its approval.\n\n${command}`,
    )
    .catch(() => {});

  const row = () =>
    coordinator.snapshot.subagents.find((job) => job.name === name);

  // a job is named for the first process its leader started, here the wrapper's native child
  const job = async () =>
    (await jobs.list()).find((job) => job.command.includes(native));

  await until('the familiar and its native child to run', async () => {
    for (const request of coordinator.snapshot.requests)
      if (request.kind === 'approval')
        await coordinator.respond(request.id, {
          decision: preparedApproval(request, from, project, command)
            ? 'accept'
            : 'decline',
        });

    return (
      row()?.status === 'running' &&
      existsSync(join(project, 'launched.json')) &&
      !!(await job())
    );
  });

  const tracked = (await job())!;
  const runner = await identifyProcess(tracked.group);

  const child = await identifyProcess(
    (
      JSON.parse(await readFile(join(project, 'launched.json'), 'utf8')) as {
        pid: number;
      }
    ).pid,
  );

  assert.ok(runner && child, 'The familiar wrapper and its child are running');

  // Codex holds its turn open on the familiar's command; Claude backgrounds it and can end the turn first
  if (mode === 'active') {
    if (from === 'codex') assert.equal(coordinator.snapshot.phase, 'running');
  } else if (mode !== 'stop') await coordinator.interrupt();

  assert.equal(row()?.status, 'running');
  switching = coordinator.selectModel({ agent: to, id: destinationModel });

  await until(
    'source exit and destination activation',
    () => source.closed && coordinator.snapshot.conversation?.agent === to,
  );

  // the selection ended a Codex source turn the familiar held open; a Claude one may have ended first
  await sourceTurn;
  assert.equal(await runs(identity), false);
  assert.equal(row()?.status, 'running');
  assert.equal(await runs(runner), true);
  assert.equal(await runs(child), true);

  if (mode === 'shutdown' || mode === 'stop') {
    if (mode === 'shutdown') await coordinator.close();
    else {
      await jobs.stop(tracked);

      // the destination's first turn can prune the stopped row before a poll reads it
      await until('stopped familiar', () =>
        coordinator.snapshot.items.some(
          ({ title }) =>
            title?.startsWith('Familiar stopped') && title.includes(name),
        ),
      );
    }

    await until(
      'the wrapper and its native child to exit',
      async () => !(await runs(runner)) && !(await runs(child)),
    );

    return;
  }

  await writeFile(join(project, 'exit'), 'yes', { flag: 'r+' });

  // the destination's first turn can prune the completed row before a poll reads it
  await until('the familiar report', () =>
    coordinator.snapshot.items.some(
      (item) => item.text === `Familiar report received from ${name}`,
    ),
  );

  assert.equal((await readFile(reportFile, 'utf8')).trim(), token);

  if (mode === 'paused') {
    assert.equal(
      received.some((item) => item.text.includes(token)),
      false,
    );

    await coordinator.send(
      'Acknowledge the familiar report in one sentence. Use no tools.',
    );
  }

  const destination = sessions.get(to)!;

  await until('confirmed receipt of the familiar report', () =>
    received.some(
      (item) =>
        item.session === destination &&
        item.text.includes(`Familiar report from ${name}:\n${token}`),
    ),
  );

  await switching;

  assert.equal(
    received.reduce((sum, item) => sum + item.text.split(token).length - 1, 0),
    1,
  );

  await until(
    'the wrapper and its native child to exit',
    async () => !(await runs(runner)) && !(await runs(child)),
  );
}

try {
  await coordinator.initialize(project);
  await coordinator.selectModel({ agent: from, id: sourceModel });

  if (worker === 'familiar') {
    await checkFamiliar();

    process.stdout.write(
      `Passed ${mode} wrapper familiar switch from ${from}.\n`,
    );
  } else if (worker === 'workspace') {
    await checkWorkspaceGrant().finally(() =>
      writeFile(join(project, 'release-source'), ''),
    );

    process.stdout.write(
      `Passed ${mode} workspace familiar switch from ${from}.\n`,
    );
  } else await checkReviewers();
} finally {
  try {
    await coordinator.close();
  } finally {
    jobs.close();
    await Promise.allSettled([review, switching, sourceTurn]);
  }
}
