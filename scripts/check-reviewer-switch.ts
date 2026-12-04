import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { installedAgents } from '../src/agents/registry.js';
import type { AgentSession } from '../src/agents/types.js';
import { controlPrefix } from '../src/cli/cli-control.js';
import { Coordinator } from '../src/core/coordinator.js';
import { SessionCoordination } from '../src/core/coordination/coordination.js';
import { JobWatch } from '../src/core/jobs/jobs.js';
import { router } from '../src/core/runtime/router.js';
import { Memory } from '../src/memory/memory.js';
import { DelegationStore } from '../src/persistence/delegation.js';
import { StateStore } from '../src/persistence/store.js';
import { identifyProcess, runs } from '../src/persistence/process.js';

const [directory, from, mode, sourceModel, destinationModel] =
  process.argv.slice(2);

assert.ok(
  directory &&
    (from === 'codex' || from === 'claude') &&
    (mode === 'active' || mode === 'paused' || mode === 'shutdown') &&
    sourceModel &&
    destinationModel,
  'Supply a new scratch directory, source runtime, active, paused or shutdown, source model and destination model. This check uses native account usage.',
);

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

const coordination = await SessionCoordination.open(
  store,
  memory,
  join(root, 'tmp/control'),
  (binding, arbitrated) => controlPrefix(binding, entry, arbitrated),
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
      const result = await send(prompt, options);

      if (result.status === 'completed')
        received.push({ session, text: options?.context ?? '' });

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
  staging,
);

coordination.ownFamiliars = coordinator.reviewers;

const route = router(
  coordinator,
  await DelegationStore.open(join(store.root, 'delegation')),
  (deadline) => coordination.routingDemand(deadline),
);

let routed: number | undefined;

coordination.router = async (...params) => {
  const answer = await route(...params);

  if (answer.kind === 'route') routed = answer.routes.length;

  return answer;
};

async function until(description: string, check: () => boolean) {
  const deadline = Date.now() + 150000;

  while (!check()) {
    assert.ok(
      Date.now() < deadline,
      `Timed out waiting for ${description} (${coordinator.snapshot.phase})`,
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

let review: Promise<boolean> | undefined;
let switching: Promise<void> | undefined;

try {
  await coordinator.initialize(project);
  await coordinator.selectModel({ agent: from, id: sourceModel });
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
} finally {
  try {
    await coordinator.close();
  } finally {
    jobs.close();
    await Promise.allSettled([review, switching]);
  }
}
