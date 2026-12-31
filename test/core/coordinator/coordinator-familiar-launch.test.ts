import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import {
  mkdir,
  readFile,
  readdir,
  realpath,
  writeFile,
} from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import stringWidth from 'string-width';
import { test, vi, type TestContext } from 'vitest';
import * as shutdown from '../../../src/agents/shutdown.js';
import { FamiliarLaunches } from '../../../src/core/familiar-launches.js';
import { JobWatch } from '../../../src/core/jobs/jobs.js';
import { callControl } from '../../../src/persistence/control.js';
import { tryOpenLocked } from '../../../src/persistence/lock.js';
import { identifyProcess, runs } from '../../../src/persistence/process.js';
import { App } from '../../../src/ui/App.js';
import { sidebarWidth } from '../../../src/ui/status/sidebar-layout.js';
import { TurnGate } from '../../fixtures/agent.js';
import { orderedCleanup } from '../../fixtures/cleanup.js';
import { unitCoordinationFixture } from '../../fixtures/coordination.js';
import { unitFixture, when } from '../../fixtures/coordinator.js';
import { launch } from '../../fixtures/coordinator-familiar.js';
import { scratch } from '../../fixtures/scratch.js';
import { DOWN, requestReady, settle, show } from '../../fixtures/ui.js';
import { eventually, within } from '../../fixtures/within.js';

const receipt = 'Finished the workspace task.';

async function fixture(t: TestContext, enabled = true, workspace = 'A') {
  const root = await scratch('witch-launch-grant-');
  const directory = join(root, 'started');
  const inputs = join(root, 'inputs');
  const executable = join(root, 'claude.mjs');
  const release = join(root, 'finish');
  await Promise.all([mkdir(directory), mkdir(inputs)]);

  await writeFile(
    executable,
    String.raw`#!${process.execPath}
import { watch, writeFileSync } from 'node:fs';
import { rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
await writeFile(join(${JSON.stringify(directory)}, String(process.pid)), '');
let input = '';
for await (const chunk of process.stdin) input += chunk;
const { message } = JSON.parse(input.split('\n')[0]);
const witness = join(${JSON.stringify(inputs)}, String(process.pid) + '.pending');
await writeFile(witness, JSON.stringify({
  cwd: process.cwd(), args: process.argv.slice(2), prompt: message.content,
}));
await rename(witness, join(${JSON.stringify(inputs)}, String(process.pid)));
const session_id = 'workspace-session';
const result = JSON.stringify({type: 'result', subtype: 'success', session_id,
  is_error: false, permission_denials: [], result: message.content.startsWith('Report:') ? message.content : ${JSON.stringify(receipt)},
});
process.on('exit', code => writeFileSync(join(${JSON.stringify(inputs)}, process.pid + '.exit'), String(code)));
process.on('SIGTERM', () => process.stdout.write(result + '\n', () => process.exit(143)));
const gate = ${JSON.stringify(release)} + '.' + process.pid;
await writeFile(gate, '');
const released = new Promise(resolve => {
  const watcher = watch(gate, () => {
    watcher.close();
    resolve();
  });
});
console.log(JSON.stringify({type: 'system', subtype: 'init', session_id, model: message.content === 'wrong model' ? 'claude-other' : 'claude-sonnet',
  cwd: process.cwd(), tools: message.content === 'invalid preset' ? ['Read'] : ['Read', 'Write'], mcp_servers: [], permissionMode: 'dontAsk',
}));
await released;
if (message.content === 'malformed stream') {
  console.log('invalid JSON');
  watch(gate, () => {});
  await new Promise(() => {});
}
console.log(result);
`,
    { mode: 0o700 },
  );

  const jobs = new JobWatch({ directory: root, interval: 50 });
  const cleanup = orderedCleanup(t.onTestFinished);

  const {
    start,
    store,
    root: workspaces,
  } = await unitCoordinationFixture(cleanup, undefined, {
    jobs,
    workspaceFamiliarExecutable: enabled ? executable : undefined,
  });

  cleanup(() => jobs.close());
  await mkdir(join(workspaces, workspace), { recursive: true });
  const { coordinator, coordination, binding, a, b } = await start(workspace);

  coordination.router = async (request) => {
    assert.equal(request.work, 'implementation');
    assert.deepEqual(request.named, { runtime: 'claude', model: 'sonnet' });

    return {
      kind: 'route',
      routes: [
        {
          runtime: 'claude',
          model: 'claude-sonnet',
          effort: 'medium',
          reason: 'test preset',
        },
      ],
    };
  };

  const bound = await binding();
  const state = () => coordinator.snapshot;
  const pending = () => state().requests[0];

  const approval = async () => {
    await when(coordinator, () => !!pending());

    return pending()!;
  };

  async function activeTurn() {
    const { records } = await store.records([bound.conversation]);
    const turn = records[0]?.activity?.id;
    assert.ok(turn);

    return turn;
  }

  async function userTurn() {
    a.gate = new TurnGate();
    const sending = coordinator.send('Delegate a workspace file task');
    await a.gate.entered;

    return { sending, turn: await activeTurn() };
  }

  const request = (turn: string, message: string, deadline?: number) =>
    callControl(
      bound,
      { kind: 'launch-familiar', turn, message },
      deadline,
      undefined,
      true,
    );

  async function launch(turn: string, message: string) {
    const reply = request(turn, message);
    await coordinator.respond((await approval()).id, { decision: 'accept' });
    const result = await reply;
    assert.equal(result.kind, 'familiar-launched', JSON.stringify(result));

    return result.run;
  }

  return {
    coordinator,
    coordination,
    a,
    b,
    jobs,
    approval,
    activeTurn,
    userTurn,
    request,
    launch,
    bound,
    executable,
    started: () => readdir(directory),
    exitCode: (pid: number) => readFile(join(inputs, `${pid}.exit`), 'utf8'),
    inputs: async (pid: number) => {
      const path = join(inputs, String(pid));

      return JSON.parse(await readFile(path, 'utf8')) as {
        cwd: string;
        args: string[];
        prompt: string;
      };
    },
    finish: async (pid?: string) => {
      const targets = pid ? [pid] : await readdir(directory);

      await Promise.all(
        targets.map((id) => writeFile(release + '.' + id, 'go')),
      );
    },
  };
}

test('launch requires protocol version 2, a current user turn and an affirmative decision', async (t) => {
  const f = await fixture(t);
  const { coordinator } = f;
  const absent = await f.request(randomUUID(), 'Write absent.txt');
  assert.equal(absent.kind, 'error');
  assert.match(absent.message, /requires the current user turn/);
  const { sending, turn } = await f.userTurn();

  assert.ok(
    f.a.inputs[0]!.context!.includes(`--launch-familiar ${turn} --message`),
  );

  const legacy = await callControl(f.bound, {
    kind: 'launch-familiar',
    turn,
    message: 'Write legacy.txt',
  });

  assert.equal(legacy.kind, 'error');
  assert.match(legacy.message, /launches are unavailable/);
  assert.deepEqual(coordinator.snapshot.requests, []);
  assert.deepEqual(await f.started(), []);

  const stale = await callControl(
    { ...f.bound, activation: randomUUID() },
    { kind: 'launch-familiar', turn, message: 'Write stale.txt' },
    undefined,
    undefined,
    true,
  );

  assert.equal(stale.kind, 'error');
  assert.match(stale.message, /activation is no longer current/);
  const wrongTurn = await f.request(randomUUID(), 'Write wrong-turn.txt');
  assert.equal(wrongTurn.kind, 'error');
  assert.match(wrongTurn.message, /requires the current user turn/);

  const suppliedConfig = {
    kind: 'launch-familiar' as const,
    turn,
    message: 'Write configured.txt',
    args: ['--dangerously-skip-permissions'],
  };

  await assert.rejects(
    callControl(f.bound, suppliedConfig),
    /Unrecognized key/,
  );

  const denying = f.request(turn, 'Write declined.txt');
  const denied = await f.approval();
  await coordinator.respond(denied.id, { decision: 'decline' });
  const denial = await denying;
  assert.equal(denial.kind, 'error');
  assert.match(denial.message, /declined/i);
  const ending = f.request(turn, 'Write after-stop.txt');
  const stopped = await f.approval();
  await coordinator.interrupt();
  await sending;
  const outcome = await ending;
  assert.equal(outcome.kind, 'error');
  assert.match(outcome.message, /no longer belongs to the current turn/);
  await coordinator.respond(stopped.id, { decision: 'accept' });
  assert.deepEqual(await f.started(), []);
});

test('unanswered workspace launches wait in the mailbox while peer reads continue', async (t) => {
  const f = await fixture(t);
  const { sending, turn } = await f.userTurn();
  const first = f.request(turn, 'First launch.');
  const approval = await f.approval();
  const inbox = join(f.bound.directory, 'inbox');
  const second = f.request(turn, 'Second launch.');
  const waiting = new AbortController();

  await Promise.race([
    eventually(
      AbortSignal.any([t.signal, waiting.signal]),
      'both launch requests in the inbox',
      async () =>
        (await readdir(inbox)).filter((name) => name.endsWith('.json'))
          .length === 2,
    ),
    second.then(() => assert.fail('second launch settled before approval')),
  ]).finally(() => waiting.abort());

  const peers = await callControl(
    f.bound,
    { kind: 'peers' },
    undefined,
    undefined,
    true,
  );

  assert.equal(peers.kind, 'peers');

  assert.deepEqual(
    f.coordinator.snapshot.requests.map((r) => r.id),
    [approval.id],
  );

  await f.coordinator.respond(approval.id, { decision: 'decline' });
  assert.equal((await first).kind, 'error');
  const next = await f.approval();
  assert.notEqual(next.id, approval.id);
  await f.coordinator.respond(next.id, { decision: 'decline' });
  assert.equal((await second).kind, 'error');
  f.a.gate!.open();
  await sending;
});

test('a pending runtime choice withdraws an unanswered launch approval', async (t) => {
  const f = await fixture(t);
  const { sending, turn } = await f.userTurn();
  const launching = f.request(turn, 'Read the fixture.');
  const approval = await f.approval();
  const switching = f.coordinator.selectModel({ agent: 'b', id: 'b-model' });

  try {
    const refusal = await within(launching, 3000, 'launch revoked');
    assert.equal(refusal.kind, 'error');
    assert.match(refusal.message, /no longer belongs/);
    await f.coordinator.respond(approval.id, { decision: 'accept' });
    assert.deepEqual(await f.started(), []);
  } finally {
    f.a.gate!.open();
    await Promise.all([sending, switching]);
  }
});

test('a running native task holds a model switch even with an admitted workspace worker', async (t) => {
  const f = await fixture(t);
  const { sending, turn } = await f.userTurn();
  await f.launch(turn, 'Read the fixture.');
  const [pid] = (await f.started()).map(Number);
  const source = f.a.sessions[0]!;
  let active = true;

  Object.defineProperty(source.session, 'backgroundActive', {
    get: () => active,
  });

  const switching = f.coordinator.selectModel({ agent: 'b', id: 'b-model' });

  try {
    await when(f.coordinator, () => !!f.coordinator.snapshot.pendingModel);
    f.a.gate!.open();
    await sending;
    assert.equal(source.session.closed, false);
    assert.equal(f.b.sessions.length, 0);
    active = false;
    source.options.onEvent({ type: 'running', running: false });
    await within(switching, 3000, 'handoff after native work');
    assert.equal(f.coordinator.snapshot.conversation?.agent, 'b');
    assert.ok(await identifyProcess(pid!));
    await f.coordinator.newConversation();
    assert.equal(await identifyProcess(pid!), undefined);
  } finally {
    active = false;
    f.a.gate!.open();
    source.options.onEvent({ type: 'running', running: false });
    await Promise.allSettled([sending, switching]);
  }
});

test('an unanswered approval expires and a late acceptance starts no worker', async (t) => {
  const f = await fixture(t);
  const { sending, turn } = await f.userTurn();
  vi.useFakeTimers({ toFake: ['Date'] });
  const approvalWindow = 900;
  const deadline = Date.now() + approvalWindow;
  const expires = new AbortController();
  const nativeTimeout = AbortSignal.timeout;

  vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) =>
    ms === approvalWindow ? expires.signal : nativeTimeout(ms),
  );

  const launching = f.request(turn, 'Write expired.txt', deadline);
  const approval = await f.approval();
  vi.setSystemTime(deadline);
  expires.abort(new DOMException('Approval expired.', 'TimeoutError'));
  const outcome = await launching;
  assert.equal(outcome.kind, 'error');
  assert.match(outcome.message, /expired/);
  assert.deepEqual(f.coordinator.snapshot.requests, []);
  await f.coordinator.respond(approval.id, { decision: 'accept' });
  assert.deepEqual(await f.started(), []);
  vi.useRealTimers();
  f.a.gate!.open();
  await sending;
});

test('routing errors and routes without a workspace preset are refused before approval or launch', async (t) => {
  const f = await fixture(t);
  const { sending, turn } = await f.userTurn();

  const refusal = async () => {
    const result = await f.request(turn, 'Write output.txt');
    assert.equal(result.kind, 'error');
    assert.deepEqual(f.coordinator.snapshot.requests, []);
    assert.deepEqual(await f.started(), []);

    return result.message;
  };

  f.coordination.router = async () => ({
    kind: 'error',
    message: 'route refused for this worker',
  });

  assert.equal(await refusal(), 'route refused for this worker');

  f.coordination.router = async () => ({
    kind: 'route',
    routes: [
      { runtime: 'codex', model: 'codex-fixture', reason: 'test route' },
    ],
  });

  assert.match(await refusal(), /no conversation-owned workspace preset/);
  await f.coordinator.interrupt();
  await sending;
});

test('a workspace inside private state is refused before approval or launch', async (t) => {
  const f = await fixture(t, true, 'state/project');
  const { sending, turn } = await f.userTurn();
  const result = await f.request(turn, 'Inspect the fixture.');
  assert.equal(result.kind, 'error');
  assert.match(result.message, /inside its private state/);
  assert.deepEqual(f.coordinator.snapshot.requests, []);
  assert.deepEqual(await f.started(), []);
  await f.coordinator.interrupt();
  await sending;
});

test('the launch grant protects the running installation and rejects unsupported exclusions', async () => {
  const installation = await realpath(
    fileURLToPath(new URL('../../../', import.meta.url)),
  );

  const workspace = await scratch('witch-workspace-paths-');
  const privatePath = join(workspace, 'private state ');
  await mkdir(privatePath);
  const details: string[] = [];

  const launches = new FamiliarLaunches(
    process.execPath,
    (event) => {
      if (event.type === 'request') {
        details.push(event.request.detail);
        launches.respond(event.request.id, 'decline');
      }
    },
    () => assert.fail('a refused grant started a worker'),
    (error) => assert.fail(String(error)),
  );

  const authority = {
    deadline: Date.now() + 10_000,
    privateDirectories: [privatePath],
    route: { model: 'claude-sonnet' },
    signal: new AbortController().signal,
    verify() {},
  };

  const request = (cwd: string, granted = authority) =>
    launches.request(cwd, 'Inspect the fixture.', granted, async () => {});

  await assert.rejects(request(installation), /inside.*installation/);

  await assert.rejects(
    request(workspace),
    /cannot enforce the workspace file preset/,
  );

  assert.equal(details.length, 0);

  // the unsupported exclusion would fall inside the installation's parent when scratch is its sibling.
  await assert.rejects(
    request(dirname(installation), { ...authority, privateDirectories: [] }),
    /declined/,
  );

  assert.ok(details[0]?.split('\n').includes(`Excluded: ${installation}`));
});

test.for(['invalid preset', 'wrong model'] as const)(
  'a child with %s exits before the control reply',
  async (reason, t) => {
    const f = await fixture(t);
    const { sending, turn } = await f.userTurn();
    const reply = f.request(turn, reason);

    await f.coordinator.respond((await f.approval()).id, {
      decision: 'accept',
    });

    const result = await reply;
    assert.equal(result.kind, 'error');
    assert.match(result.message, /did not confirm/);
    const pids = (await f.started()).map(Number);
    assert.equal(pids.length, 1);
    assert.equal(await identifyProcess(pids[0]!), undefined);
    await f.coordinator.interrupt();
    await sending;
  },
);

test('the launch refusal includes the native spawn diagnostic', async (t) => {
  const f = await fixture(t);
  await writeFile(f.executable, '#!/no-such-fixture-interpreter\n');
  const { sending, turn } = await f.userTurn();
  const reply = f.request(turn, 'Inspect the fixture.');
  await f.coordinator.respond((await f.approval()).id, { decision: 'accept' });
  const result = await reply;
  assert.equal(result.kind, 'error');
  assert.ok(result.message.includes(f.executable));
  assert.match(result.message, /ENOENT/);
  assert.deepEqual(await f.started(), []);
  await f.coordinator.interrupt();
  await sending;
});

test('a failed stop reports the stream error and leaves the worker tracked until exit', async (t) => {
  const f = await fixture(t);
  const { coordinator, jobs } = f;
  const { sending, turn } = await f.userTurn();
  const run = await f.launch(turn, 'malformed stream');
  const [pid] = (await f.started()).map(Number);
  assert.ok(pid);
  const identity = await identifyProcess(pid);
  assert.ok(identity);

  vi.spyOn(shutdown, 'terminateChild').mockRejectedValueOnce(
    new shutdown.NativeStopTimeout(),
  );

  // the familiar's own notices name the task too
  const diagnostic = () =>
    coordinator.snapshot.items.find(
      ({ kind, text }) =>
        kind === 'notice' &&
        text.includes(`Could not stop Workspace task ${run.slice(0, 8)}`),
    );

  await f.finish();
  await when(coordinator, () => !!diagnostic());
  const warning = diagnostic()!;
  assert.equal(warning.warning, true);
  assert.match(warning.text, /JSON/);
  assert.match(warning.text, /Native agent shutdown timed out/);
  assert.ok((await jobs.list()).some(({ group }) => group === pid));
  assert.equal(await runs(identity), true);
  await coordinator.close();
  await sending;
  assert.equal(await runs(identity), false);
});

test('the default coordinator offers no authority to launch a workspace familiar', async (t) => {
  const f = await fixture(t, false);
  const { sending, turn } = await f.userTurn();
  const outcome = await f.request(turn, 'Write unavailable.txt');
  assert.equal(outcome.kind, 'error');
  assert.match(outcome.message, /launches are unavailable/);
  assert.doesNotMatch(f.a.inputs[0]!.context!, /--launch-familiar/);
  assert.deepEqual(f.coordinator.snapshot.requests, []);
  assert.deepEqual(await f.started(), []);
  f.a.gate!.open();
  await sending;
});

test('the request view grants the fixed workspace preset and its report reaches the destination once', async (t) => {
  const f = await fixture(t, true, '.');
  const { coordinator } = f;
  const { sending, turn } = await f.userTurn();
  const source = f.a.sessions[0]!.session;
  const { id, cwd } = coordinator.snapshot.conversation!;
  const exclusions = [join(cwd, 'state'), f.bound.directory];

  const columns = Math.max(
    140,
    ...exclusions.map(
      (path) => sidebarWidth + stringWidth(`Excluded: ${path}`) + 2,
    ),
  );

  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

  t.onTestFinished(() => {
    vi.useRealTimers();
  });

  const ui = show(
    createElement(App, { coordinator, onExit() {} }),
    columns,
    36,
  );

  t.onTestFinished(() => ui.unmount());

  const message =
    'Write inside the workspace. Keep the literal string $(not a host command).';

  const launching = f.request(turn, message);
  await f.approval();
  await vi.advanceTimersByTimeAsync(40);
  await settle();
  assert.ok(ui.text().includes('Launch a Claude workspace familiar'));
  assert.ok(ui.text().includes(`Workspace: ${cwd}`));

  for (const path of exclusions)
    assert.ok(ui.text().includes(`Excluded: ${path}`));

  assert.match(ui.text(), /Model: claude-sonnet/);
  assert.match(ui.text(), /Native tools: Read, Write/);

  assert.match(
    ui.text(),
    /Lifetime: Until the task finishes or this conversation closes/,
  );

  assert.deepEqual(await f.started(), []);
  await requestReady();
  ui.stdin.write(DOWN + DOWN);
  await settle();
  assert.ok(ui.text().includes('› Cancel turn'));
  ui.stdin.write('y');
  vi.useRealTimers();
  const launched = await launching;
  assert.equal(launched.kind, 'familiar-launched');
  assert.equal((await f.started()).length, 1);
  const [pid] = (await f.started()).map(Number);
  assert.ok(pid);
  const identity = await identifyProcess(pid);
  assert.ok(identity);
  const input = await f.inputs(pid);
  assert.equal(input.prompt, message);
  assert.equal(input.cwd, cwd);
  const option = (flag: string) => input.args[input.args.indexOf(flag) + 1];
  assert.equal(option('--model'), 'claude-sonnet');
  assert.equal(option('--effort'), 'medium');
  assert.equal(option('--tools'), 'Read,Write');
  assert.equal(option('--allowedTools'), 'Read,Write');
  assert.equal(option('--permission-mode'), 'dontAsk');
  const settings = JSON.parse(option('--settings')!);

  assert.deepEqual(settings.env, {
    CLAUDE_CODE_DISABLE_LEGACY_MODEL_REMAP: '1',
    CLAUDE_CODE_NO_MODEL_FALLBACK: '1',
    CLAUDE_CODE_PROMPT_CACHE_TTL: '5m',
    CLAUDE_CODE_SILENT_TURN_REMINDER: '0',
  });

  assert.deepEqual(settings.permissions, {
    blockReadsOutsideWorkingDirectories: true,
    blockWritesOutsideWorkingDirectories: true,
    blockFileToolReadsOutsideWorkingDirectories: true,
    workingDirectoriesAsGiven: [cwd],
    workingDirectoriesExclude: [join(cwd, 'state'), f.bound.directory],
  });

  assert.ok(input.args.includes('--restricted'));
  assert.ok(input.args.includes('--strict-mcp-config'));
  await coordinator.selectModel({ agent: 'b', id: 'b-model' });
  await sending;
  assert.equal(source.closed, true);
  assert.equal(coordinator.snapshot.conversation?.id, id);
  assert.deepEqual(coordinator.snapshot.requests, []);
  assert.equal(await runs(identity), true);

  assert.equal(
    coordinator.snapshot.subagents.find(({ id }) => id === launched.run)
      ?.status,
    'running',
  );

  assert.ok((await f.jobs.list()).some(({ group }) => group === pid));
  await f.finish();

  await when(coordinator, () =>
    f.b.inputs.some(({ familiarReports }) =>
      familiarReports?.some((text) => text.includes(receipt)),
    ),
  );

  const delivered = f.b.inputs.flatMap(({ familiarReports }) =>
    (familiarReports ?? []).flatMap((text) => [
      ...text.matchAll(/Finished the workspace task\./g),
    ]),
  );

  assert.equal(delivered.length, 1);

  assert.equal(
    f.a.inputs.some(({ familiarReports }) =>
      familiarReports?.some((text) => text.includes(receipt)),
    ),
    false,
  );

  assert.equal(await runs(identity), false);
});

test.for(['unread', 'unconfirmed'] as const)(
  'a late %s receipt stays in the conversation that launched the worker',
  async (outcome, t) => {
    const f = await fixture(t);
    const { coordinator } = f;
    const { sending, turn } = await f.userTurn();
    const steered = Promise.withResolvers<string>();
    const reply = Promise.withResolvers<typeof outcome>();

    f.a.sessions[0]!.session.steerReport = (text) => {
      steered.resolve(text);

      return reply.promise;
    };

    const run = await f.launch(turn, 'Inspect the fixture.');

    const name = coordinator.snapshot.subagents.find(
      ({ id }) => id === run,
    )?.name;

    assert.ok(name);
    await f.finish();
    const report = await steered.promise;
    assert.equal(report, `Familiar report from ${name}:\n${receipt}`);
    f.a.gate!.open();
    await sending;

    await within(
      coordinator.newConversation('b'),
      10_000,
      'opening another conversation with an outstanding receipt',
    ).finally(() => reply.resolve(outcome));

    assert.notEqual(
      coordinator.snapshot.conversation?.id,
      f.bound.conversation,
    );

    await coordinator.send('Separate task');

    assert.deepEqual(
      f.b.inputs.map(({ familiarReports }) => familiarReports),
      [undefined],
    );

    assert.ok(
      !coordinator.snapshot.items.some(
        ({ text }) => text.includes(name) || text.includes(receipt),
      ),
    );

    await coordinator.selectConversation(f.bound.conversation);
    await coordinator.send('Continue the original task');

    await when(
      coordinator,
      () =>
        f.a.inputs.length > 1 &&
        coordinator.snapshot.phase === 'idle' &&
        !coordinator.snapshot.queue.length,
    );

    assert.deepEqual(
      f.a.inputs.flatMap(({ familiarReports }) => familiarReports ?? []),
      outcome === 'unread' ? [report] : [],
    );

    const warnings = coordinator.snapshot.items.filter(
      ({ kind, text }) =>
        kind === 'notice' &&
        text.includes('Could not confirm delivery') &&
        text.includes(name) &&
        text.includes(receipt),
    );

    assert.equal(warnings.length, outcome === 'unconfirmed' ? 1 : 0);
  },
);

test('automatic report turns refuse new launches and drain a second completion', async (t) => {
  const f = await fixture(t);
  const { sending, turn } = await f.userTurn();
  const workers: { pid: string; report: string }[] = [];

  for (const report of ['Report: ' + randomUUID(), 'Report: ' + randomUUID()]) {
    await f.launch(turn, report);

    const pid = (await f.started()).find(
      (pid) => !workers.some((worker) => worker.pid === pid),
    );

    assert.ok(pid);
    workers.push({ pid, report });
  }

  f.a.gate!.open();
  await sending;
  const first = workers[0]!;
  const second = workers[1]!;
  const gate = new TurnGate();
  f.a.gate = gate;
  await f.finish(first.pid);
  await gate.entered;
  const reportTurn = await f.activeTurn();
  assert.notEqual(reportTurn, turn);
  const input = f.a.inputs.at(-1)!;
  assert.ok(input.familiarReports?.some((text) => text.includes(first.report)));

  assert.doesNotMatch(
    [input.context, input.prompt].join('\n'),
    /--launch-familiar/,
  );

  const refused = await f.request(reportTurn, 'Write unsolicited.txt');
  assert.equal(refused.kind, 'error');
  assert.match(refused.message, /requires the current user turn/);
  assert.deepEqual(f.coordinator.snapshot.requests, []);
  assert.equal((await f.started()).length, workers.length);
  await f.finish(second.pid);

  await when(f.coordinator, () =>
    f.coordinator.snapshot.items.some((item) => item.text === second.report),
  );

  gate.open();

  await when(f.coordinator, () =>
    workers.every((worker) =>
      f.a.inputs.some((input) =>
        input.familiarReports?.some((text) => text.includes(worker.report)),
      ),
    ),
  );

  for (const worker of workers)
    assert.equal(
      f.a.inputs.filter((input) =>
        input.familiarReports?.some((text) => text.includes(worker.report)),
      ).length,
      1,
    );
});

test('restart waits for every worker and reports each stop failure alongside an interrupt failure', async (t) => {
  const f = await fixture(t);
  const { sending, turn } = await f.userTurn();
  const first = await f.launch(turn, 'First worker.');
  const second = await f.launch(turn, 'Second worker.');

  const workers = await Promise.all(
    (await f.started()).map((pid) => identifyProcess(Number(pid))),
  );

  const stop = shutdown.terminateChild;

  vi.spyOn(shutdown, 'terminateChild').mockImplementation(async (...args) => {
    await stop(...args);

    throw new Error('Fixture stop diagnostic.');
  });

  f.a.failInterrupt = true;

  await assert.rejects(
    f.coordinator.close({ restart: true }),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /Interrupt failed/);

      assert.ok(
        error.message.includes(first) && error.message.includes(second),
      );

      return true;
    },
  );

  await sending;

  for (const worker of workers) {
    assert.ok(worker);
    assert.equal(await runs(worker), false);
  }
});

test('jobs stop a granted worker after switching and conversation close reaps the remaining worker', async (t) => {
  const f = await fixture(t);
  const { coordinator, jobs } = f;
  const { sending, turn } = await within(f.userTurn(), 10_000, 'source turn');

  for (const message of ['First workspace task', 'Second workspace task']) {
    const launching = f.request(turn, message);
    await coordinator.respond((await f.approval()).id, { decision: 'accept' });
    const launched = await within(launching, 10_000, 'familiar launch reply');
    assert.equal(launched.kind, 'familiar-launched');
  }

  const groups = (await f.started()).map(Number);
  assert.equal(groups.length, 2);

  const identities = await Promise.all(
    groups.map((pid) => identifyProcess(pid)),
  );

  const [first, second] = identities;
  assert.ok(first && second);

  await within(
    coordinator.selectModel({ agent: 'b', id: 'b-model' }),
    10_000,
    'destination activation',
  );

  await sending;
  const cwd = coordinator.snapshot.conversation!.cwd;
  const writer = () => tryOpenLocked(cwd, constants.O_RDONLY);
  assert.equal(await writer(), undefined);
  const listing = await jobs.list();
  await jobs.stop(listing.find(({ group }) => group === first.pid)!);

  const stops = () =>
    coordinator.snapshot.items.filter(
      (item) =>
        item.kind === 'tool' && item.title?.startsWith('Familiar stopped'),
    );

  await when(coordinator, () => stops().length === 1);
  assert.equal(await f.exitCode(first.pid), '143');
  assert.equal(await runs(first), false);
  assert.equal(await runs(second), true);
  assert.equal(await writer(), undefined);

  assert.equal(
    f.b.inputs.some(({ familiarReports }) =>
      familiarReports?.some((text) => text.includes(receipt)),
    ),
    false,
  );

  await within(coordinator.close(), 10_000, 'conversation shutdown');
  assert.equal(await runs(second), false);
  assert.equal(stops().length, 2);
  const available = await writer();
  assert.ok(available);
  await available.close();
});

test('a detached registration with no further poll releases admission at its deadline', async (t) => {
  const fixture = await unitFixture();
  t.onTestFinished(() => fixture.coordinator.close());
  const f = await launch(t, fixture);
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });

  try {
    const publish = f.owner.registration(f.slot.run, Date.now() + 100);
    publish({ kind: 'familiar-pending' });
    vi.advanceTimersByTime(99);
    assert.equal(f.owner.admitting, true);
    vi.advanceTimersByTime(1);
    assert.equal(f.owner.admitting, false);
  } finally {
    vi.useRealTimers();
  }

  f.a.gate!.open();
  await f.sending;
});
