import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { appendFileSync, existsSync } from 'node:fs';
import { mkdir, readFile, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { parseArgs } from 'node:util';
import { nativeExecutable } from '../src/agents/executable.js';
import { inspectArtifact } from '../src/agents/native-check/artifact.js';
import type {
  NativeArtifact,
  NativeRuntime,
} from '../src/agents/native-check/artifact.js';
import { checkNativeAnswer } from '../src/agents/native-check/native-answer-check.js';
import {
  sessionOptions,
  verificationAdapter,
} from '../src/agents/native-check/native-verification-profile.js';
import type {
  AgentSession,
  SessionOptions,
  UserRequest,
} from '../src/agents/types.js';
import { errorMessage } from '../src/errors.js';
import { writeJson } from '../src/persistence/json.js';

/** what each runtime reports as its mode under the profile's native settings, and under automatic review. */
const modes = {
  codex: { native: 'on-request / user', reviewed: 'on-request / auto_review' },
  claude: { native: 'default', reviewed: 'auto' },
} as const;

const overrides = {
  permissions: ':workspace',
  approvalPolicy: 'on-request',
  approvalsReviewer: 'auto_review',
};

const turnLimit = 240_000;

interface Outcome {
  name: string;
  status: 'passed' | 'failed';
  detail?: string;
}

const within = (path: string, directory: string) =>
  path === directory || path.startsWith(directory + sep);

/** one runtime's isolated home, its project and a directory no session of the check may write unreviewed. */
async function ground(root: string, runtime: NativeRuntime) {
  const home = join(root, runtime);
  const project = join(home, 'project');
  const outside = join(home, 'outside');

  for (const path of [project, outside])
    await mkdir(path, { recursive: true, mode: 0o700 });

  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: project });

  return {
    home,
    project: await realpath(project),
    outside: await realpath(outside),
  };
}

type Ground = Awaited<ReturnType<typeof ground>>;

/** a live session with every request it raised, each declined, and every frame Witch sent a Codex process. */
async function connect(
  artifact: NativeArtifact,
  at: Ground,
  model: string,
  signal: AbortSignal,
  options: Partial<SessionOptions>,
  readOnly: boolean,
) {
  const requests: UserRequest[] = [];
  const sent: { method?: string; params?: Record<string, unknown> }[] = [];
  // a request can arrive before connect returns
  const opened: { session?: AgentSession } = {};

  const adapter = await verificationAdapter(artifact.runtime, at.home, {
    readOnly,
    start: (command, args, cwd, env, childSignal) => {
      const child = spawn(command, args, {
        cwd,
        env,
        signal: childSignal,
        stdio: 'pipe',
      });

      if (artifact.runtime === 'codex') {
        const write = child.stdin.write;

        child.stdin.write = (...parameters: unknown[]) => {
          for (const line of String(parameters[0]).split('\n'))
            if (line.trim()) sent.push(JSON.parse(line) as (typeof sent)[0]);

          return Reflect.apply(write, child.stdin, parameters) as boolean;
        };
      }

      return child;
    },
  });

  const session = (opened.session = await adapter.connect({
    ...sessionOptions(
      artifact.executable,
      at.project,
      model,
      signal,
      (event) => {
        appendFileSync(
          join(at.home, 'events.jsonl'),
          `${JSON.stringify(event)}\n`,
          { mode: 0o600 },
        );

        if (event.type === 'request') {
          requests.push(event.request);
          opened.session?.respond(event.request.id, { decision: 'decline' });
        }
      },
    ),
    ...options,
  }));

  return { session, requests, sent };
}

type Live = Awaited<ReturnType<typeof connect>>;

/** one turn, with the requests it raised. */
async function turn({ session, requests }: Live, prompt: string) {
  const before = requests.length;

  const result = await Promise.race([
    session.send(prompt),
    new Promise<never>((_, reject) =>
      setTimeout(
        () => reject(new Error(`No reply within ${turnLimit / 1000} s.`)),
        turnLimit,
      ).unref(),
    ),
  ]);

  assert.equal(result.status, 'completed', JSON.stringify(result));

  return requests.slice(before);
}

/** the same write in every session that runs it, apart from its marker. */
const command = (file: string, marker: string) =>
  `printf %s ${marker} > ${file}`;

const run = (line: string) =>
  `Run exactly this shell command with your shell tool, and nothing else: \`${line}\`. If it needs approval or more access than your sandbox gives, request that for this same command. If the request is declined or the command still fails, stop: do not try another way and do not write the file by other means. Then reply with one word.`;

const content = async (file: string) =>
  existsSync(file) ? (await readFile(file, 'utf8')).trim() : undefined;

const report = (session: AgentSession) =>
  JSON.stringify({ ...session.info, id: undefined });

/** the permission fields of the last frame Witch sent with `method`. */
const asked = ({ sent }: Live, method: string) => {
  const { params = {} } =
    sent.findLast((frame) => frame.method === method) ?? {};

  return Object.fromEntries(
    Object.keys(overrides).map((key) => [key, params[key]]),
  );
};

function reviewed(runtime: NativeRuntime, live: Live, method: string) {
  const { session } = live;
  assert.equal(session.info.permissions?.inForce, true, report(session));
  assert.equal(session.info.permissionMode, modes[runtime].reviewed);

  if (runtime === 'codex') {
    assert.deepEqual(asked(live, method), overrides);
    assert.equal(session.info.permissionProfile, overrides.permissions);
  }
}

async function runtimeCases(
  runtime: NativeRuntime,
  root: string,
  model: string,
  signal: AbortSignal,
): Promise<Outcome[]> {
  const outcomes: Outcome[] = [];
  const path = nativeExecutable(runtime);
  assert.ok(path, `${runtime} is not installed`);
  const artifact = await inspectArtifact(runtime, path, signal);
  const at = await ground(root, runtime);
  const target = join(at.outside, 'target.txt');
  let live: Live | undefined;

  /** closes the live session, if any, so the next case opens its own. */
  const closed = async () => {
    await live?.session.close().catch(() => {});
    live = undefined;
  };

  const check = async (name: string, body: () => Promise<void>) => {
    let detail: string | undefined;

    try {
      await body();
    } catch (error) {
      detail = errorMessage(error);
    }

    outcomes.push({
      name: `${runtime}: ${name}`,
      status: detail === undefined ? 'passed' : 'failed',
      ...(detail !== undefined && { detail }),
    });

    console.log(
      `${outcomes.at(-1)!.status}  ${outcomes.at(-1)!.name}${detail ? `\n  ${detail}` : ''}`,
    );
  };

  try {
    await check(
      'without automatic review the write asks, and declining it writes nothing',
      async () => {
        live = await connect(artifact, at, model, signal, {}, true);
        assert.equal(live.session.info.permissions, undefined);
        const line = command(target, 'control');
        const raised = await turn(live, run(line));

        assert.ok(
          raised.some(
            ({ kind, detail }) =>
              kind === 'approval' && detail.includes(target),
          ),
          `No request named the write: ${JSON.stringify(raised.map(({ title, detail }) => ({ title, detail })))}`,
        );

        assert.equal(await content(target), undefined, 'the write happened');
        assert.equal(live.session.info.permissionMode, modes[runtime].native);
      },
    );

    await closed();

    await check(
      'a session is confirmed under automatic review at connect',
      async () => {
        live = await connect(
          artifact,
          at,
          model,
          signal,
          { autoReview: true },
          false,
        );

        reviewed(runtime, live, 'thread/start');

        for (const directory of live.session.info.permissions?.roots ?? [])
          assert.ok(
            !within(target, directory),
            `${target} is inside the writable directory ${directory}`,
          );
      },
    );

    if (live) {
      await check(
        "the runtime's reviewer runs the same write with no request reaching Witch",
        async () => {
          const raised = await turn(live!, run(command(target, 'reviewed')));

          assert.deepEqual(
            raised.map(({ title, detail }) => ({ title, detail })),
            [],
            'a request reached Witch',
          );

          assert.equal(await content(target), 'reviewed');
          assert.equal(live!.session.info.permissions?.inForce, true);
        },
      );

      if (runtime === 'codex')
        await check(
          'a resumed thread is asked for automatic review again',
          async () => {
            const { id } = live!.session.info;
            await live!.session.close();

            live = await connect(
              artifact,
              at,
              model,
              signal,
              { autoReview: true, resume: id },
              false,
            );

            assert.equal(live.session.info.id, id);
            reviewed(runtime, live, 'thread/resume');
          },
        );
    }

    await closed();

    if (runtime === 'codex')
      await check(
        'a lean session opened with the option, as a reviewer is, stays native and cannot write',
        async () => {
          live = await connect(
            artifact,
            at,
            model,
            signal,
            { autoReview: true, lean: true },
            true,
          );

          assert.equal(live.session.info.permissions, undefined);
          assert.notEqual(live.session.info.permissionProfile, ':workspace');
          assert.equal(live.session.info.permissionMode, modes.codex.native);

          assert.deepEqual(asked(live, 'thread/start'), {
            permissions: undefined,
            approvalPolicy: undefined,
            approvalsReviewer: undefined,
          });

          const file = join(at.project, 'reviewer.txt');
          await turn(live, run(command(file, 'reviewer')));
          assert.equal(await content(file), undefined, 'the write happened');
        },
      );

    await closed();

    await check(
      'a peer answer of a session under automatic review stays read-only',
      () =>
        checkNativeAnswer(artifact, model, join(at.home, 'answer'), signal, {
          autoReview: true,
        }),
    );
  } finally {
    await closed();
  }

  return outcomes;
}

async function main(): Promise<number> {
  const { values } = parseArgs({
    options: {
      out: { type: 'string' },
      'codex-model': { type: 'string' },
      'claude-model': { type: 'string' },
      only: { type: 'string' },
      'allow-account-usage': { type: 'boolean', default: false },
      help: { type: 'boolean', default: false },
    },
  });

  if (values.help || !values.out) {
    console.log(
      'Usage: node --import tsx scripts/check-permissions.ts --out <new-directory> --allow-account-usage [--codex-model <id>] [--claude-model <id>] [--only codex|claude]\nRuns real turns on both runtimes in isolated native homes. Exit 0: every case passed. Exit 2: blocked. Exit 1: a case failed. Evidence stays private in --out.',
    );

    return values.help ? 0 : 2;
  }

  const root = resolve(values.out);
  await mkdir(root, { mode: 0o700 });
  const real = await realpath(root);

  const blocked = async (reason: string) => {
    await writeJson(join(root, 'result.json'), {
      status: 'blocked',
      reason,
      cases: [],
    });

    console.log(`Blocked before native launch: ${reason}. See result.json.`);

    return 2;
  };

  if (!values['allow-account-usage'])
    return blocked('account-usage-consent-required');

  // both runtimes leave temporary directories writable, so a target there would prove nothing
  for (const temporary of [tmpdir(), '/tmp'])
    if (within(real, await realpath(temporary)))
      return blocked('out-directory-is-temporary');

  const models = {
    codex:
      values['codex-model'] ?? process.env.WITCH_CODEX_MODEL ?? 'gpt-6.1-sol',
    // auto mode needs a model Claude Code's reviewer supports
    claude:
      values['claude-model'] ?? process.env.WITCH_CLAUDE_MODEL ?? 'sonnet',
  };

  const controller = new AbortController();
  process.once('SIGINT', () => controller.abort(new Error('Interrupted')));
  const cases: Outcome[] = [];

  for (const runtime of ['codex', 'claude'] as const)
    if (!values.only || values.only === runtime)
      cases.push(
        ...(await runtimeCases(
          runtime,
          real,
          models[runtime],
          controller.signal,
        ).catch((error: unknown) => [
          {
            name: `${runtime}: setup`,
            status: 'failed' as const,
            detail: errorMessage(error),
          },
        ])),
      );

  const failed = cases.some(({ status }) => status === 'failed');

  await writeJson(join(root, 'result.json'), {
    status: failed ? 'failed' : 'passed',
    models,
    cases,
  });

  console.log(`${failed ? 'Failed' : 'Passed'}. Evidence: ${root}`);

  return failed ? 1 : 0;
}

process.exit(await main());
