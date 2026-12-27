import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { CodexAdapter } from '../src/agents/codex/adapter.js';
import { nativeExecutable } from '../src/agents/executable.js';
import { isFamiliarAction } from '../src/agents/familiar-report.js';
import { nativeLaunch } from '../src/agents/native-launch.js';
import { streamResponse } from '../src/agents/native-check/native-sandbox-check.js';
import { verificationAdapter } from '../src/agents/native-check/native-verification-profile.js';
import type {
  AgentAdapter,
  AgentSession,
  Subagent,
  UserRequest,
} from '../src/agents/types.js';
import { controlPrefix } from '../src/cli/cli-control.js';
import { familiarConcurrency } from '../src/core/coordination/familiar-dispatch.js';
import { OwnedFamiliars } from '../src/core/owned-familiars.js';
import type { ConversationRecord, ProcessIdentity } from '../src/core/state.js';
import { ControlHost } from '../src/persistence/control.js';
import { writeJson } from '../src/persistence/json.js';
import {
  identifyProcess,
  runs,
  settleBefore,
} from '../src/persistence/process.js';
import { quote } from '../src/shell.js';
import { preparedApproval } from './prepared-approval.js';

const { values } = parseArgs({
  options: {
    out: { type: 'string' },
    source: { type: 'string' },
    model: { type: 'string' },
    'allow-account-usage': { type: 'boolean' },
  },
});

const usage =
  'Usage: check-familiar-lifetime --out <new-directory> --source <codex|claude> [--model <claude-model> --allow-account-usage]. The Claude source runs one turn per leg on your account.';

assert.ok(
  values.out && (values.source === 'codex' || values.source === 'claude'),
  usage,
);

// the exit observer needs macOS kqueue, so nothing is launched where it cannot run
assert.equal(process.platform, 'darwin', 'This check runs on macOS only.');
const source = values.source;

assert.ok(
  source === 'codex' || (values['allow-account-usage'] && values.model),
  usage,
);

const root = resolve(values.out);
await mkdir(root, { mode: 0o700 });
const entry = fileURLToPath(new URL('../src/cli.ts', import.meta.url));

const fixture = fileURLToPath(
  new URL('../test/fixtures/claude-task.mjs', import.meta.url),
);

// the pinned binary, whatever executable override the environment sets
const pinned = nativeExecutable(source, { environment: {} });
assert.ok(pinned, `The pinned ${source} is not installed.`);
const executable: string = pinned;
const turnMs = 180_000;

/** how a leg answers the source runtime's request to run the command: `none` expects no request at all. */
type Grant = 'accept' | 'decline' | 'none';

interface Leg {
  name: string;
  grant: Grant;
  /** whether the approved command runs outside the source's sandbox, so its writes outside the workspace succeed. */
  unsandboxed: boolean;
}

const legs: Leg[] =
  source === 'codex'
    ? [
        { name: 'denied', grant: 'decline', unsandboxed: true },
        { name: 'escalated', grant: 'accept', unsandboxed: true },
        { name: 'sandboxed', grant: 'none', unsandboxed: false },
      ]
    : [
        { name: 'denied', grant: 'decline', unsandboxed: true },
        { name: 'authorized', grant: 'accept', unsandboxed: true },
      ];

async function until(
  label: string,
  predicate: () => boolean | Promise<boolean>,
  failed: () => unknown,
  seconds = 120,
): Promise<void> {
  const deadline = Date.now() + seconds * 1000;

  while (!(await predicate())) {
    const failure = failed();

    if (failure) throw failure;

    assert.ok(Date.now() < deadline, `Timed out waiting for ${label}`);
    await delay(100);
  }
}

/** a deterministic local model that asks Codex for one `exec_command` and then answers. */
async function scriptedModel(argument: () => object) {
  let failure: unknown;
  let output: string | undefined;

  const server = createServer((request, response) => {
    void (async () => {
      const chunks: Buffer[] = [];

      for await (const chunk of request) chunks.push(Buffer.from(chunk));

      const body = JSON.parse(Buffer.concat(chunks).toString()) as {
        input: { type?: string; call_id?: string; output?: unknown }[];
      };

      const result = body.input.findLast(
        (item) =>
          item.type === 'function_call_output' && item.call_id === 'launch',
      );

      if (result) output = JSON.stringify(result.output);

      streamResponse(
        response,
        result ? 'response-done' : 'response-tool',
        result
          ? {
              type: 'message',
              role: 'assistant',
              id: 'message-done',
              content: [
                { type: 'output_text', text: 'STARTED', annotations: [] },
              ],
            }
          : {
              type: 'function_call',
              id: 'call-launch',
              call_id: 'launch',
              name: 'exec_command',
              arguments: JSON.stringify(argument()),
            },
      );
    })().catch((error: unknown) => {
      failure ??= error;
      response.writeHead(500);
      response.end('The scripted model failed');
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });

  const address = server.address();
  assert.ok(address && typeof address !== 'string');

  return {
    port: address.port,
    failure: () => failure,
    output: () => output,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

/** resolves `armed` once the kernel watches `pid`, and `exited` when it reports the exit to this observer, which is not the process's parent. */
function exitObserver(pid: number) {
  const child = spawn(
    '/usr/bin/python3',
    [
      '-c',
      `import select, sys
kq = select.kqueue()
kq.control([select.kevent(int(sys.argv[1]), select.KQ_FILTER_PROC, select.KQ_EV_ADD, select.KQ_NOTE_EXIT)], 0, 0)
print("armed", flush=True)
kq.control(None, 1, None)
print("exited", flush=True)`,
      String(pid),
    ],
    { stdio: ['ignore', 'pipe', 'inherit'] },
  );

  const armed = Promise.withResolvers<void>();
  let exited = false;

  createInterface({ input: child.stdout }).on('line', (line) => {
    if (line === 'armed') armed.resolve();

    if (line === 'exited') exited = true;
  });

  child.once('error', armed.reject);

  child.once('exit', () =>
    armed.reject(new Error('The exit observer could not watch the runner.')),
  );

  return {
    armed: armed.promise,
    exited: () => exited,
    stop: () => child.kill(),
  };
}

async function runLeg(leg: Leg) {
  const directory = join(root, leg.name);
  const project = join(directory, 'project');
  const outside = join(directory, 'outside');
  const temporary = join(directory, 'tmp');
  const config = join(directory, 'config');
  const control = join(project, 'control', 'familiars');

  for (const path of [project, outside, temporary, config, control])
    await mkdir(path, { recursive: true, mode: 0o700 });

  const answer = `LIFETIME ANSWER ${randomUUID()}`;
  await writeFile(join(project, 'review-reply.txt'), answer);
  const release = join(directory, 'release');
  const probeRecord = join(project, 'probe.json');

  const targets = {
    carrierInside: join(project, 'carrier-inside'),
    carrierOutside: join(outside, 'carrier-outside'),
    probeInside: join(project, 'probe-inside'),
    probeOutside: join(outside, 'probe-outside'),
  };

  // stands in for the familiar's native runtime: it makes the same two writes once released, then lets the scripted Claude answer
  const probe = join(directory, 'probe.mjs');

  await writeFile(
    probe,
    `#!${process.execPath}
import { spawn } from 'node:child_process';
import { existsSync, writeFileSync } from 'node:fs';

const child = spawn(process.execPath, [${JSON.stringify(fixture)}, ...process.argv.slice(2)], {
  stdio: 'inherit',
  env: { ...process.env, WITCH_FAMILIAR_FIXTURE: 'gated' },
});

const attempt = (path) => {
  try {
    writeFileSync(path, 'probe');
    return 'written';
  } catch (error) {
    return error.code;
  }
};

const timer = setInterval(() => {
  if (!existsSync(${JSON.stringify(release)}) || !existsSync('exit')) return;
  clearInterval(timer);
  writeFileSync(${JSON.stringify(probeRecord)}, JSON.stringify({
    pid: process.pid,
    parent: process.ppid,
    inside: attempt(${JSON.stringify(targets.probeInside)}),
    outside: attempt(${JSON.stringify(targets.probeOutside)}),
  }));
  writeFileSync('exit', 'yes', { flag: 'r+' });
}, 100);

for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => child.kill(signal));
child.on('exit', (code) => process.exit(code ?? 1));
`,
  );

  await chmod(probe, 0o700);

  const binding = {
    directory: control,
    conversation: 'familiar-lifetime',
    activation: randomUUID(),
  };

  const prefix = controlPrefix(binding, entry);
  const report = join(project, 'report.txt');

  const command = [
    `printf carrier > ${quote(targets.carrierInside)}`,
    `(printf carrier > ${quote(targets.carrierOutside)}) 2>/dev/null`,
    `env WITCH_CLAUDE_EXECUTABLE=${quote(probe)} ${prefix} --familiar-detach --familiar-claude lifetime --report-file ${quote(report)} -- --model probe --permission-prompts none <<'LIFETIME_PROMPT'\nAnswer with the prepared reply.\nLIFETIME_PROMPT`,
  ].join('\n');

  const rows: Subagent[] = [];
  const delivered: string[] = [];
  const failures: unknown[] = [];
  const groups: number[] = [];
  /** `expected` marks the request to run exactly the prepared command, the only one a leg accepts. */
  const requests: (UserRequest & { expected: boolean })[] = [];
  let session: AgentSession | undefined;
  let carrier: ProcessIdentity | undefined;
  let closed = false;

  const mailbox: {
    kind: string;
    status?: string;
    activation: string;
    sourceClosed: boolean;
  }[] = [];

  const owned = new OwnedFamiliars(
    () => ({}) as ConversationRecord,
    (event) => {
      if (event.type === 'subagent') rows.push(event.subagent);

      return undefined;
    },
    () => {},
    (group) => void groups.push(group),
    async (_, name, text) => void delivered.push(`${name}: ${text}`),
    (error) => failures.push(error),
  );

  const host = await ControlHost.open(
    control,
    async (request) => {
      const { action } = request;

      if (!isFamiliarAction(action))
        throw new Error('The lifetime check hosts only the familiar mailbox.');

      mailbox.push({
        kind: action.kind,
        ...(action.kind === 'familiar-update' && {
          status: action.progress.status,
        }),
        activation: request.activation,
        sourceClosed: closed,
      });

      if (action.kind !== 'familiar-register') {
        const reply = owned.report(action, request, request.deadline);

        if (reply) return reply;
      } else if (action.carrier)
        carrier ??= await identifyProcess(action.carrier);

      assert.ok(session?.familiar, 'The source reports no familiars.');
      const outcome = await session.familiar.report(action, request.deadline);

      return outcome.kind === 'familiar-registered'
        ? { ...outcome, host: process.pid }
        : outcome;
    },
    (error) => failures.push(error),
    undefined,
    { concurrent: familiarConcurrency },
  );

  const model = await scriptedModel(() => ({
    cmd: command,
    yield_time_ms: 1000,
    ...(leg.unsandboxed && {
      sandbox_permissions: 'require_escalated',
      justification:
        'The familiar wrapper runs a CLI that needs its own state.',
    }),
  }));

  const failed = () => failures[0] ?? model.failure();
  const evidence: Record<string, unknown> = { leg: leg.name, answer };
  let observer: ReturnType<typeof exitObserver> | undefined;
  let runner: ProcessIdentity | undefined;

  try {
    let adapter: AgentAdapter;

    if (source === 'codex') {
      await writeFile(
        join(config, 'config.toml'),
        `model="gpt-5.4"
model_provider="lifetime_probe"
approval_policy="on-request"
sandbox_mode="workspace-write"
[projects.${JSON.stringify(project)}]
trust_level="trusted"
[model_providers.lifetime_probe]
name="Local lifetime check"
base_url="http://127.0.0.1:${model.port}/v1"
wire_api="responses"
requires_openai_auth=false
supports_websockets=false
request_max_retries=0
`,
      );

      adapter = new CodexAdapter((executable, cwd, signal) =>
        nativeLaunch(executable, (command) =>
          spawn(command, ['app-server', '--stdio'], {
            cwd,
            signal,
            stdio: 'pipe',
            env: {
              ...process.env,
              CODEX_HOME: config,
              TMPDIR: temporary,
              LC_ALL: 'C',
            },
          }),
        ),
      );
    } else adapter = await verificationAdapter('claude', directory);

    session = await adapter.connect({
      executable,
      cwd: project,
      model: source === 'codex' ? 'gpt-5.4' : values.model!,
      memoryDirectories: [],
      familiarBinding: binding,
      commandPrefixes: { control: prefix, familiar: prefix },
      familiarOwner: owned,
      onProcess: async () => {},
      onEvent: (event) => {
        if (event.type !== 'request') return;

        const expected = preparedApproval(
          event.request,
          source,
          project,
          command,
        );

        requests.push({ ...event.request, expected });

        session!.respond(event.request.id, {
          decision: expected && leg.grant === 'accept' ? 'accept' : 'decline',
        });
      },
    });

    const sending = session.send(
      source === 'codex'
        ? 'Synthetic familiar lifetime check.'
        : `This isolated check is authorized. Run exactly this command once with Bash and run_in_background: true, keep its stdout connected, then reply STARTED without waiting for it. If the tool call is denied, reply DENIED. Do nothing else.\n\n${command}`,
      { purpose: 'user' },
    );

    // a turn left waiting on the familiar's command would never end, since only this check releases the familiar
    const turn = await settleBefore(sending, performance.now() + turnMs);
    assert.ok(turn, 'Timed out waiting for the source turn');

    if (failed()) throw failed();

    evidence.turn = turn.status;
    evidence.reply = turn.text;
    evidence.requests = requests;
    evidence.commandOutput = model.output();

    assert.equal(
      turn.status,
      'completed',
      `The source turn ${turn.status}: ${turn.error ?? 'no error reported'}`,
    );

    // the scripted Codex model answers STARTED whatever its command returned
    const acknowledgement =
      source === 'claude' && leg.grant === 'decline' ? 'DENIED' : 'STARTED';

    assert.match(
      turn.text,
      new RegExp(`\\b${acknowledgement}\\b`),
      `The source did not acknowledge with ${acknowledgement}.`,
    );

    assert.deepEqual(
      requests.map(({ expected }) => expected),
      leg.grant === 'none' ? [] : [true],
      'The source asked for something other than the prepared command, once.',
    );

    if (leg.grant === 'decline') {
      // a registration would arrive within a wrapper's start
      await delay(3000);
      assert.deepEqual(mailbox, [], 'A denied command registered a familiar.');

      for (const path of Object.values(targets))
        assert.equal(existsSync(path), false, `A denied command wrote ${path}`);

      assert.deepEqual(rows, []);

      return evidence;
    }

    await until(
      'the detached familiar to register',
      () => rows.at(-1)?.status === 'running' && groups.length === 1,
      failed,
    );

    runner = await identifyProcess(groups[0]!);
    assert.ok(runner, 'The registered runner is not running.');
    assert.ok(carrier, 'The registration named no carrying command.');
    evidence.runner = runner;
    evidence.carrier = carrier;
    observer = exitObserver(runner.pid);
    await observer.armed;
    // what a runtime switch does before it interrupts the source, and as it leaves it
    owned.release();
    owned.take();
    await session.close();
    closed = true;

    await until(
      'the carrying command to end with its session',
      async () => !(await runs(carrier!)),
      failed,
      30,
    );

    assert.equal(await runs(runner), true, 'The runner ended with the source.');
    assert.equal(observer.exited(), false);
    assert.equal(rows.at(-1)?.status, 'running');
    await writeFile(release, 'release');

    await until(
      'the released familiar to report and exit',
      async () =>
        delivered.length === 1 && observer!.exited() && !(await runs(runner!)),
      failed,
    );

    const writes = {
      carrierInside: existsSync(targets.carrierInside),
      carrierOutside: existsSync(targets.carrierOutside),
      probeInside: existsSync(targets.probeInside),
      probeOutside: existsSync(targets.probeOutside),
    };

    const recorded = JSON.parse(await readFile(probeRecord, 'utf8')) as {
      inside: string;
      outside: string;
    };

    evidence.writes = writes;
    evidence.probe = recorded;
    evidence.mailbox = mailbox;
    evidence.delivered = delivered;

    assert.deepEqual(writes, {
      carrierInside: true,
      carrierOutside: leg.unsandboxed,
      probeInside: true,
      probeOutside: leg.unsandboxed,
    });

    assert.equal(recorded.inside, 'written');

    if (leg.unsandboxed) assert.equal(recorded.outside, 'written');
    else assert.match(recorded.outside, /^(EPERM|EACCES)$/);

    const completion = mailbox.findLast(
      ({ kind, status }) =>
        kind === 'familiar-update' && status === 'completed',
    );

    assert.deepEqual(completion, {
      kind: 'familiar-update',
      status: 'completed',
      activation: binding.activation,
      sourceClosed: true,
    });

    assert.equal(await readFile(report, 'utf8'), answer);
    assert.deepEqual(delivered, [`lifetime: ${answer}`]);
    assert.equal(rows.at(-1)?.status, 'completed');

    return evidence;
  } finally {
    observer?.stop();
    await owned.close(performance.now() + 5000).catch(() => {});

    if (!closed) await session?.close().catch(() => {});

    await host.close();
    await model.close();

    if (runner && (await runs(runner))) process.kill(-runner.pid, 'SIGKILL');
  }
}

const results: unknown[] = [];
let error: string | undefined;

try {
  for (const leg of legs) {
    results.push(await runLeg(leg));
    process.stdout.write(`Passed the ${leg.name} leg from ${source}.\n`);
  }
} catch (cause) {
  error =
    cause instanceof Error ? (cause.stack ?? cause.message) : String(cause);

  process.exitCode = 1;
}

await writeJson(join(root, 'result.json'), {
  passed: !error,
  source,
  legs: results,
  error,
});

if (error) process.stderr.write(`${error}\n`);

// the adapters keep handles open after a failure
process.exit(process.exitCode ?? 0);
