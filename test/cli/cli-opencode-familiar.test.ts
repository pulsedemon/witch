import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import type { ChildProcessByStdio } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { chmod, mkdir, readFile, symlink, writeFile } from 'node:fs/promises';
import { join, parse } from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { promisify } from 'node:util';
import { test } from 'vitest';
import type { FamiliarAction } from '../../src/agents/familiar-report.js';
import { parseCommand } from '../../src/cli/cli-control.js';
import { startupDeadlineMs } from '../../src/cli/familiar-run.js';
import { ControlHost } from '../../src/persistence/control.js';
import type { ControlRequest } from '../../src/persistence/control.js';
import { unlessGone } from '../../src/persistence/json.js';
import { quote } from '../../src/shell.js';
import { compiledCli } from '../fixtures/compiled-cli.js';
import { scratch } from '../fixtures/scratch.js';
import {
  gone,
  hostLossBound,
  hostPollHook,
  standInHost,
} from '../fixtures/stand-in-host.js';
import { eventually, exists, within } from '../fixtures/within.js';

const model = 'z-ai/glm-5.3-flash';

const pendingResponse = {
  session: "request.url === '/api/session'",
  model: "request.url.endsWith('/model')",
  prompt: "request.url.endsWith('/prompt') && prompts === 0",
  resend: "request.url.endsWith('/prompt') && prompts === 1",
};

/** the runner's environment less the variables a Git hook sets, which would point Git at the runner's repository. */
const withoutGit = Object.fromEntries(
  Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_')),
);

/** a wrapper launched beside a host that registers it, with the stand-in server and a working directory apart from Witch's control directory. */
async function fixture(
  options: {
    mode?: string;
    processReport?: boolean;
    startupDeadline?: boolean;
    stallResponse?: keyof typeof pendingResponse;
    /** runs the familiar from the directory holding Witch's control directory. */
    inControl?: boolean;
    /** registers it as a Witch-launched file reviewer of these targets. */
    reviewTargets?: string[];
    verificationBlockers?: number;
    /** files written into the working directory before launch. */
    files?: Record<string, string>;
    /** lays out repositories around the working directory before launch; `root` holds it and the control directory. */
    prepare?: (root: string, work: string) => Promise<void>;
    /** variables the wrapper inherits on top of the fixture's. */
    env?: Record<string, string>;
    /** runs the wrapper inside a seatbelt sandbox that allows everything, as a native sandbox would hold it. */
    sandboxed?: boolean;
    /** registers it with this stand-in Witch, whose mailbox holds every progress update, or only the terminal one with `holdTerminal`. */
    witch?: Awaited<ReturnType<typeof standInHost>>;
    holdTerminal?: boolean;
  } = {},
) {
  const root = await scratch('opencode-familiar-');
  const work = join(root, 'work');
  await mkdir(work);
  await writeFile(join(work, 'notes.txt'), 'the probe word is ember\n');

  for (const [name, text] of Object.entries(options.files ?? {}))
    await writeFile(join(work, name), text);

  await options.prepare?.(root, work);

  const script = await readFile(
    new URL('../fixtures/opencode.mjs', import.meta.url),
    'utf8',
  );

  const server = options.stallResponse
    ? script.replace(
        "    if (request.url === '/api/session') {",
        `    if (${pendingResponse[options.stallResponse]}) {
      for (const stream of streams) stream.end();
      return;
    }

    if (request.url === '/api/session') {`,
      )
    : script;

  if (options.stallResponse) assert.notEqual(server, script);

  await writeFile(join(root, 'opencode.mjs'), server);
  const executable = join(root, 'opencode');

  await writeFile(
    executable,
    `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(join(root, 'opencode.mjs'))} ${options.mode ?? 'success'} "$@"\n`,
  );

  await chmod(executable, 0o700);
  const preload: string[] = options.witch ? [...hostPollHook] : [];

  if (options.startupDeadline) {
    const hook = join(root, 'startup-deadline.mjs');

    await writeFile(
      hook,
      `import { existsSync } from 'node:fs';
const timeout = globalThis.setTimeout;
globalThis.setTimeout = (callback, milliseconds, ...rest) => {
  if (milliseconds !== ${startupDeadlineMs}) return timeout(callback, milliseconds, ...rest);
  const gate = setInterval(() => {
    if (!existsSync('startup-stalled')) return;
    clearInterval(gate);
    callback(...rest);
  }, 20);
  return gate;
};
`,
    );

    preload.push('--import', hook);
  }

  const decoy = join(root, 'decoy.json');
  await writeFile(decoy, JSON.stringify({ mcp: {} }));
  const report = join(root, 'report.txt');

  const binding = {
    directory: join(root, 'control', 'familiars'),
    conversation: 'owner',
    activation: randomUUID(),
  };

  const requests: ControlRequest[] = [];
  const errors: unknown[] = [];
  const locationAsked = join(work, 'opencode-location-asked');
  let askedBeforeReport: boolean | undefined;

  const host = await ControlHost.open(
    binding.directory,
    async (request) => {
      requests.push(request);

      if (request.action.kind === 'familiar-process')
        askedBeforeReport = await exists(locationAsked);

      await options.witch?.answer(
        request,
        request.action.kind === 'familiar-update' &&
          (!options.holdTerminal ||
            request.action.progress.status !== 'running'),
      );

      return request.action.kind === 'familiar-register'
        ? {
            kind: 'familiar-registered',
            ...(options.witch && { host: options.witch.pid }),
            ...(options.processReport && { processReport: true as const }),
            ...(options.reviewTargets && {
              readOnlyReview: true as const,
              reviewTargets: options.reviewTargets,
              reviewModel: model,
              ...(options.verificationBlockers !== undefined && {
                verificationBlockers: options.verificationBlockers,
              }),
            }),
          }
        : { kind: 'familiar-updated' };
    },
    (error) => errors.push(error),
  );

  const cwd = options.inControl ? join(root, 'control') : work;

  const child = spawn(
    options.sandboxed ? '/usr/bin/sandbox-exec' : process.execPath,
    [
      ...(options.sandboxed
        ? ['-p', '(version 1)(allow default)', process.execPath]
        : []),
      ...preload,
      await compiledCli(),
      '--control-dir',
      binding.directory,
      '--control-conversation',
      binding.conversation,
      '--control-activation',
      binding.activation,
      '--familiar-opencode',
      'investigation',
      '--report-file',
      report,
      '--',
      '--model',
      model,
      '--effort',
      'high',
    ],
    {
      cwd,
      env: {
        ...withoutGit,
        WITCH_OPENCODE_EXECUTABLE: executable,
        OPENCODE_CONFIG: decoy,
        ...options.env,
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    },
  ) as ChildProcessByStdio<Writable, Readable, Readable>;

  let output = '';

  for (const stream of [child.stdout, child.stderr])
    stream.on('data', (chunk: Buffer) => (output += chunk.toString()));

  const closed = new Promise<number | null>((resolve) =>
    child.once('close', resolve),
  );

  child.stdin.end('Find the probe word.');

  const actions = <K extends FamiliarAction['kind']>(kind: K) =>
    requests.flatMap((request) =>
      request.action.kind === kind
        ? [request.action as Extract<FamiliarAction, { kind: K }>]
        : [],
    );

  return {
    root,
    work,
    report,
    child,
    actions,
    locationAsked,
    /** whether the server had been asked its location when Witch received its process report. */
    askedBeforeReport: () => askedBeforeReport,
    output: () => output,
    exit: async () => {
      const code = await closed;
      await host.close();
      assert.deepEqual(errors, []);

      return code;
    },
    launch: async () =>
      JSON.parse(
        await readFile(join(work, 'opencode-launch.json'), 'utf8'),
      ) as {
        pid: number;
        env: Record<string, string>;
        reads: string[];
      },
    /** the complete records so far; the stand-in ends each with a newline, and a read can land before one is whole. */
    served: async () =>
      (
        (await unlessGone(
          readFile(join(work, 'opencode-requests.jsonl'), 'utf8'),
        )) ?? ''
      )
        .split('\n')
        .slice(0, -1)
        .map((line) => JSON.parse(line) as { path: string; body: unknown }),
  };
}

test('an opencode familiar runs its prompt on a read-only agent at the routed model and variant and saves the final answer', async () => {
  const f = await fixture();
  assert.equal(await f.exit(), 0, f.output());
  assert.equal(await readFile(f.report, 'utf8'), 'The probe word is ember.');
  assert.equal(f.actions('familiar-register')[0]!.runtime, 'opencode');

  assert.deepEqual(await f.served(), [
    { path: '/api/session', body: { agent: 'witch' } },
    {
      path: '/api/session/ses_fixture/model',
      body: { model: { id: model, providerID: 'openrouter', variant: 'high' } },
    },
    {
      path: '/api/session/ses_fixture/prompt',
      body: { text: 'Find the probe word.' },
    },
  ]);

  const { env } = await f.launch();

  assert.deepEqual(
    Object.keys(env)
      .filter(
        (name) => name.startsWith('OPENCODE_') || name === 'XDG_CONFIG_HOME',
      )
      .sort(),
    [
      'OPENCODE_CONFIG_CONTENT',
      'OPENCODE_DISABLE_AUTOUPDATE',
      'OPENCODE_DISABLE_PROJECT_CONFIG',
      'OPENCODE_PASSWORD',
      'XDG_CONFIG_HOME',
    ],
  );

  assert.equal(env.WITCH_OPENCODE_EXECUTABLE, undefined);
  const config = JSON.parse(env.OPENCODE_CONFIG_CONTENT!);
  assert.equal(config.model, `openrouter/${model}`);
  assert.deepEqual(config.agents.title, { model: `openrouter/${model}` });

  assert.deepEqual(config.providers, {
    openrouter: { body: { provider: { zdr: true, data_collection: 'deny' } } },
  });

  assert.deepEqual(config.agents.witch.permissions, [
    { action: '*', resource: '*', effect: 'deny' },
    { action: 'read', resource: '*', effect: 'allow' },
    { action: 'grep', resource: '*', effect: 'allow' },
    { action: 'glob', resource: '*', effect: 'allow' },
  ]);

  assert.ok(await exists(join(f.work, 'opencode-stopped')));
  assert.equal(await exists(env.XDG_CONFIG_HOME!), false);

  assert.deepEqual(f.actions('familiar-update').at(-1)!.progress, {
    status: 'completed',
    model,
    effort: 'high',
    tools: 1,
    activity: 'read  ./notes.txt',
    report: 'The probe word is ember.',
  });
});

test('an opencode file reviewer that drifts from the finding keys saves valid findings after one resend request', async () => {
  const block = (finding: object) =>
    ['```json', JSON.stringify({ findings: [finding] }), '```'].join('\n');

  const valid = block({
    file: 'plan.md',
    line: 1,
    blocking: true,
    summary: 'what is wrong',
    correction: 'the minimal fix',
  });

  const f = await fixture({
    reviewTargets: ['plan.md'],
    files: {
      'review-reply.txt': `Full review.\n${block({ file: 'plan.md', line: 1, blocking: true, issue: 'what is wrong', suggestion: 'the minimal fix' })}`,
      'review-resend.txt': valid,
    },
  });

  assert.equal(await f.exit(), 0, f.output());
  assert.equal(await readFile(f.report, 'utf8'), valid);

  const [, request, ...more] = (await f.served())
    .filter(({ path }) => path.endsWith('/prompt'))
    .map(({ body }) => (body as { text: string }).text);

  assert.deepEqual(more, []);
  assert.match(request!, /findings\.0\.summary/);
});

test('an opencode verifier resends when its report has findings but omits verdicts', async () => {
  const valid = [
    '```json',
    JSON.stringify({
      findings: [],
      verdicts: [
        {
          blocker: 1,
          verdict: 'resolved',
          evidence: 'line 4 now uses the requested location',
        },
      ],
    }),
    '```',
  ].join('\n');

  const f = await fixture({
    reviewTargets: ['plan.md'],
    verificationBlockers: 1,
    files: {
      'review-reply.txt': '```json\n{"findings":[]}\n```',
      'review-resend.txt': valid,
    },
  });

  assert.equal(await f.exit(), 0, f.output());
  assert.equal(await readFile(f.report, 'utf8'), valid);

  const [, request, ...more] = (await f.served())
    .filter(({ path }) => path.endsWith('/prompt'))
    .map(({ body }) => (body as { text: string }).text);

  assert.deepEqual(more, []);

  assert.match(
    request!,
    /one verdict with evidence for each blocker from 1 to 1/,
  );
});

test("a failed opencode run fails the familiar with opencode's error", async () => {
  const f = await fixture({ mode: 'failed' });
  assert.equal(await f.exit(), 1);
  assert.match(f.output(), /Rate limited by the provider/);
  const { progress } = f.actions('familiar-update').at(-1)!;
  assert.equal(progress.status, 'failed');
  assert.equal(progress.exhausted, undefined);
});

test.for([
  ['session', '/session', 0],
  ['model', '/model', 0],
  ['prompt', '/prompt', 1],
  ['resend', '/prompt', 2],
] as const)(
  'a pending %s response fails when opencode closes its event stream',
  async ([stallResponse, endpoint, prompts]) => {
    const f = await fixture({
      reviewTargets: ['plan.md'],
      files: { 'review-reply.txt': 'no findings block' },
      stallResponse,
    });

    const exited = f.exit();

    try {
      assert.equal(await within(exited, 5000, 'the familiar exit'), 1);

      assert.match(
        await readFile(f.report, 'utf8'),
        /opencode closed its event stream during the run/,
      );

      const requests = await f.served();
      assert.ok(requests.at(-1)?.path.endsWith(endpoint));

      assert.equal(
        requests.filter(({ path }) => path.endsWith('/prompt')).length,
        prompts,
      );
    } finally {
      if (f.child.exitCode === null && f.child.signalCode === null)
        f.child.kill('SIGTERM');

      await exited;
    }
  },
);

test('out of credits marks all of opencode until the reset opencode gave', async () => {
  const before = Date.now();
  const f = await fixture({ mode: 'quota-reset' });
  assert.equal(await f.exit(), 1);
  const after = Date.now();
  const { progress } = f.actions('familiar-update').at(-1)!;
  assert.equal(progress.status, 'failed');
  assert.equal(progress.exhausted?.model, undefined);
  const resetsAt = progress.exhausted?.resetsAt ?? 0;
  assert.ok(resetsAt >= Math.ceil((before + 3_600_000) / 1000), `${resetsAt}`);
  assert.ok(resetsAt <= Math.ceil((after + 3_600_000) / 1000), `${resetsAt}`);
});

test('out of credits without a retry time marks opencode with no reset', async () => {
  const f = await fixture({ mode: 'quota' });
  assert.equal(await f.exit(), 1);
  const { progress } = f.actions('familiar-update').at(-1)!;
  assert.deepEqual(progress.exhausted, {});
});

test('an upstream quota answer relayed as 429 marks nothing', async () => {
  const f = await fixture({ mode: 'quota-429' });
  assert.equal(await f.exit(), 1);
  const { progress } = f.actions('familiar-update').at(-1)!;
  assert.equal(progress.status, 'failed');
  assert.equal(progress.exhausted, undefined);
});

test('a run that ends before its prompt request returns saves the answer verbatim', async () => {
  const reply = '  The probe word is ember.\n';

  const f = await fixture({
    mode: 'instant',
    files: { 'review-reply.txt': reply },
  });

  assert.equal(await f.exit(), 0, f.output());
  assert.equal(await readFile(f.report, 'utf8'), reply);
});

test("a run whose last message holds only reasoning fails without taking an earlier message's text as its answer", async () => {
  const f = await fixture({ mode: 'reasoning-only' });
  assert.equal(await f.exit(), 1);
  const { progress } = f.actions('familiar-update').at(-1)!;
  assert.equal(progress.status, 'failed');

  assert.equal(
    progress.report,
    "opencode completed without a final answer: the model's last message held only reasoning.",
  );
});

test.for(['', ' \t\n'])(
  'a review with blank final text %j fails without requesting a resend',
  async (text) => {
    const f = await fixture({
      reviewTargets: ['plan.md'],
      files: { 'review-reply.txt': text },
    });

    assert.equal(await f.exit(), 1, f.output());

    assert.equal(
      await readFile(f.report, 'utf8'),
      "opencode completed without a final answer: the text of the model's last message was blank.",
    );

    assert.equal(
      (await f.served()).filter(({ path }) => path.endsWith('/prompt')).length,
      1,
    );
  },
);

test('stopping an opencode familiar stops its server', async ({ signal }) => {
  const f = await fixture({ mode: 'hang' });
  let code: number | null;

  try {
    await eventually(signal, 'the prompt', async () =>
      (await f.served()).some(({ path }) => path.endsWith('/prompt')),
    );
  } finally {
    f.child.kill('SIGTERM');
    code = await f.exit();
  }

  assert.equal(code, 130);
  assert.ok(await exists(join(f.work, 'opencode-stopped')));
  assert.equal(f.actions('familiar-update').at(-1)!.progress.status, 'stopped');
});

test('an opencode familiar whose Witch exits stops its server and exits with the reason, though its report goes unanswered', async ({
  signal,
}) => {
  const witch = await standInHost();
  const f = await fixture({ mode: 'hang', witch });
  // exit also closes the control host, which waits on the held handlers
  const closed = once(f.child, 'close');

  try {
    await eventually(signal, 'the prompt', async () =>
      (await f.served()).some(({ path }) => path.endsWith('/prompt')),
    );

    await witch.held('familiar-update', signal);
    const { pid } = await f.launch();
    await witch.kill();
    f.child.kill('SIGUSR2');
    const [code] = await within(closed, hostLossBound, 'wrapper exit');
    assert.equal(code, 1);

    assert.equal(
      (await readFile(f.report, 'utf8')).match(/Witch exited/g)?.length,
      1,
    );

    assert.ok(gone(pid));
  } finally {
    witch.release();
    f.child.kill('SIGTERM');
    await f.exit();
  }
});

test('an opencode familiar stopped while its terminal report waits on a Witch that then exits records the stop', async ({
  signal,
}) => {
  const witch = await standInHost();
  const f = await fixture({ witch, holdTerminal: true });
  const closed = once(f.child, 'close');

  try {
    // only the terminal update is held, so this is the wrapper waiting on its terminal report
    await witch.held('familiar-update', signal);

    assert.equal(
      f.actions('familiar-update').at(-1)!.progress.status,
      'completed',
    );

    f.child.kill('SIGTERM');
    await witch.kill();
    f.child.kill('SIGUSR2');
    const [code] = await within(closed, hostLossBound, 'wrapper exit');
    assert.equal(code, 130);
    assert.match(await readFile(f.report, 'utf8'), /Witch exited/);
  } finally {
    witch.release();
    f.child.kill('SIGTERM');
    await f.exit();
  }
});

test('a server that never listens fails the familiar at the startup deadline and is stopped', async () => {
  const f = await fixture({ mode: 'silent', startupDeadline: true });
  assert.equal(await f.exit(), 1);
  assert.match(f.output(), /initial prompt request did not complete within/);
  assert.ok(await exists(join(f.work, 'opencode-stopped')));
});

test("a familiar whose working directory holds Witch's control directory is refused before opencode starts", async () => {
  const f = await fixture({ inControl: true });
  assert.equal(await f.exit(), 1);

  assert.match(
    f.output(),
    /can't keep grep and glob out of Witch's control directory/,
  );

  // the stand-in writes its launch marker into its cwd, which this fixture puts in the control directory
  assert.equal(
    await exists(join(f.root, 'control', 'opencode-launch.json')),
    false,
  );
});

/** a refusal that came before the stand-in server could write its launch marker. */
async function refusedBeforeLaunch(
  f: Awaited<ReturnType<typeof fixture>>,
  message: RegExp,
) {
  assert.equal(await f.exit(), 1);
  assert.match(f.output(), message);
  assert.equal(await exists(join(f.work, 'opencode-launch.json')), false);
}

const overlapRefusal =
  /can't keep grep and glob out of Witch's control directory/;

test('a familiar whose checkout lookup fails is refused before opencode starts', async () => {
  const f = await fixture({
    prepare: (_root, work) =>
      writeFile(join(work, '.git'), 'gitdir: /nonexistent/witch-test\n'),
  });

  await refusedBeforeLaunch(
    f,
    /Could not tell whether .* is in a Git checkout/,
  );
});

test("a familiar whose Git checkout holds Witch's control directory is refused before opencode starts", async () => {
  const f = await fixture({
    prepare: async (root) => {
      await promisify(execFile)('git', ['init', '--quiet', root], {
        env: withoutGit,
      });
    },
  });

  await refusedBeforeLaunch(f, overlapRefusal);
});

test("a familiar whose opencode project holds Witch's control directory is refused before it has a session", async () => {
  const f = await fixture({
    prepare: (root, work) =>
      writeFile(
        join(work, 'opencode-location.json'),
        JSON.stringify({ project: root }),
      ),
  });

  assert.equal(await f.exit(), 1);
  assert.match(f.output(), overlapRefusal);
  assert.deepEqual(await f.served(), []);
});

const onMac = process.platform === 'darwin';

test.runIf(onMac)(
  "a familiar's server can't read Witch's control directory through a symlink in its working directory",
  async () => {
    let direct = '';

    const f = await fixture({
      prepare: async (root, work) => {
        const control = join(root, 'control');
        direct = join(control, 'token');
        await mkdir(control);
        await writeFile(direct, 'held by Witch\n');
        await symlink(control, join(work, 'alias'));

        await writeFile(
          join(work, 'opencode-reads.json'),
          JSON.stringify(['alias/token', direct, 'notes.txt']),
        );
      },
    });

    assert.equal(await f.exit(), 0);

    assert.deepEqual((await f.launch()).reads, [
      'EPERM',
      'EPERM',
      'the probe word is ember\n',
    ]);
  },
);

test.runIf(onMac)(
  "a familiar launched inside a native sandbox fails before opencode starts, since the read denial can't apply",
  async () => {
    const f = await fixture({ sandboxed: true });

    await refusedBeforeLaunch(
      f,
      /couldn't deny opencode reads of its control directory.*Launch the familiar outside a native sandbox/,
    );
  },
);

test('a familiar whose opencode refuses to report its location fails before it has a session', async () => {
  const f = await fixture({
    files: { 'opencode-location.json': JSON.stringify({ status: 500 }) },
  });

  assert.equal(await f.exit(), 1);
  assert.match(f.output(), /opencode answered \/api\/location with 500/);
  assert.deepEqual(await f.served(), []);
});

test('the server is reported as the native child before its location is read', async ({
  signal,
}) => {
  const f = await fixture({
    processReport: true,
    files: { 'opencode-location.json': JSON.stringify({ pending: true }) },
  });

  try {
    await eventually(signal, 'the location read', () =>
      exists(f.locationAsked),
    );
  } finally {
    f.child.kill('SIGTERM');
    await f.exit();
  }

  assert.equal(f.askedBeforeReport(), false);
});

for (const [field, location] of [
  ['working directory', { directory: '' }],
  ['project directory', { project: 'relative/project' }],
] as const)
  test(`a familiar whose opencode reports a ${field} that is no absolute path fails before it has a session`, async () => {
    const f = await fixture({
      files: { 'opencode-location.json': JSON.stringify(location) },
    });

    assert.equal(await f.exit(), 1);
    assert.deepEqual(await f.served(), []);
  });

test('a familiar in a repository with no working tree still launches', async () => {
  const f = await fixture({
    prepare: async (_root, work) => {
      await promisify(execFile)('git', ['init', '--quiet', '--bare', work], {
        env: withoutGit,
      });
    },
  });

  assert.equal(await f.exit(), 0, f.output());
});

test("a familiar whose broken .git names Git's outside-a-repository answer after a line break is still refused", async () => {
  const f = await fixture({
    prepare: (_root, work) =>
      writeFile(
        join(work, '.git'),
        'gitdir: /nonexistent/witch-test\nfatal: not a git repository (or any of the parent directories): .git\n',
      ),
  });

  await refusedBeforeLaunch(
    f,
    /Could not tell whether .* is in a Git checkout/,
  );
});

test('a familiar whose opencode project is the filesystem root still runs', async () => {
  const f = await fixture({
    prepare: (root, work) =>
      writeFile(
        join(work, 'opencode-location.json'),
        JSON.stringify({ project: parse(root).root }),
      ),
  });

  assert.equal(await f.exit(), 0, f.output());
});

test('a familiar that inherits a GIT_DIR opencode never sees still launches outside a repository', async () => {
  const f = await fixture({ env: { GIT_DIR: 'no-such-repository' } });
  assert.equal(await f.exit(), 0, f.output());
});

test('opencode selecting the model on a provider other than OpenRouter fails the familiar', async () => {
  const f = await fixture({ mode: 'other-model' });
  assert.equal(await f.exit(), 1);

  assert.ok(
    f
      .output()
      .includes(`selected opencode/${model} in place of openrouter/${model}`),
    f.output(),
  );
});

test('the server is reported as the native child when Witch offers a process report', async () => {
  const f = await fixture({ processReport: true });
  assert.equal(await f.exit(), 0, f.output());
  const [reported] = f.actions('familiar-process');
  assert.equal(reported!.child, (await f.launch()).pid);
  assert.equal(reported!.wrapper, f.child.pid);
});

test('opencode familiar mode takes only an allowlisted model and one of its variants', () => {
  const parse = (...native: string[]) =>
    parseCommand([
      '--control-dir',
      '/tmp/control',
      '--control-conversation',
      'owner',
      '--control-activation',
      randomUUID(),
      '--familiar-opencode',
      'review',
      '--report-file',
      'report.txt',
      '--',
      ...native,
    ]).familiar;

  assert.deepEqual(parse('--model', model, '--effort=max')?.args, [
    '--model',
    model,
    '--effort=max',
  ]);

  for (const [native, refusal] of [
    [
      ['--model', 'qwen/qwen3.8-flash'],
      /runs only z-ai\/glm-5\.3-flash, deepseek\/deepseek-v4\.1-flash, z-ai\/glm-5\.3 and moonshotai\/kimi-k3\.1-pro,/,
    ],
    [['--effort', 'high'], /requires --model/],
    [['--effort', '--model', model], /option --effort requires a value/],
    [['--model', model, '--effort', 'medium'], /lists no medium effort/],
    [['--model', model, '--agent', 'build'], /cannot include --agent/],
  ] as const)
    assert.throws(() => parse(...native), { message: refusal });
});
