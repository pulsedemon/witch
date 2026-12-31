import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import {
  mkdir,
  readdir,
  readFile,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { dirname, join, parse } from 'node:path';
import { promisify } from 'node:util';
import { onTestFinished, test } from 'vitest';
import { openLocked, tryOpenLocked } from '../../src/persistence/lock.js';
import { ps } from '../../src/persistence/process.js';
import { scratch } from '../fixtures/scratch.js';
import { gone, hostLossBound, standInHost } from '../fixtures/stand-in-host.js';
import { exists, within, written } from '../fixtures/within.js';
import { testWait } from '../fixtures/probe-clock.js';
import {
  fixture,
  localModel,
  model,
  withoutGit,
} from '../fixtures/opencode-familiar.js';

test('an opencode familiar runs its prompt on a read-only agent at the routed model and variant and saves the final answer', async () => {
  const f = await fixture();
  assert.equal(await f.closed, 0, f.output());
  assert.equal(await readFile(f.report, 'utf8'), 'The probe word is ember.');
  assert.ok(await exists(join(f.work, 'opencode-started')));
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

  const { env, home, lockFile } = await f.launch();
  // in the directory Witch named, which an agent that writes scratch can't reach, not under the wrapper's TMPDIR
  assert.equal(dirname(env.XDG_CONFIG_HOME!), f.homes);
  assert.equal(home, true);
  // the server inherited the lock file's descriptor; the orphaned server test shows the lock stays held
  assert.equal(lockFile, true);
  assert.deepEqual(await readdir(f.homes), ['usage.jsonl']);
  assert.equal((await stat(join(f.homes, 'usage.jsonl'))).mode & 0o777, 0o600);
  assert.equal((await usage(f.homes)).requests, 0);

  assert.deepEqual(
    Object.keys(env)
      .filter((name) => /^(OPENCODE|XDG|OPENROUTER)_/.test(name))
      .sort(),
    [
      'OPENCODE_CONFIG_CONTENT',
      'OPENCODE_DISABLE_AUTOUPDATE',
      'OPENCODE_DISABLE_PROJECT_CONFIG',
      'OPENCODE_PASSWORD',
      'OPENROUTER_API_KEY',
      'XDG_CONFIG_HOME',
      'XDG_DATA_HOME',
    ],
  );

  assert.equal(JSON.parse(env.OPENCODE_CONFIG_CONTENT!).mcp, undefined);
  assert.equal(env.OPENROUTER_API_KEY, 'stored-key');
  // a data directory of the launch's own, where no stored automation waits for the server to run it
  assert.equal(env.XDG_DATA_HOME, join(env.XDG_CONFIG_HOME!, 'data'));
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

test('the opencode server inherits WITCH_FAMILIAR_RUN from its wrapper', async () => {
  const run = randomUUID();
  const f = await fixture({ env: { WITCH_FAMILIAR_RUN: run } });
  assert.equal(await f.closed, 0, f.output());
  assert.equal((await f.launch()).env.WITCH_FAMILIAR_RUN, run);
});

test('a local familiar uses the model defaults without a key or effort', async () => {
  // no stored key, which a local launch never reads
  const f = await fixture({ local: true, mode: 'no-key' });
  assert.equal(await f.closed, 0, f.output());
  assert.equal(await readFile(f.report, 'utf8'), 'The probe word is ember.');
  assert.equal(f.actions('familiar-register')[0]!.runtime, 'local');

  // the fixture's two steps for this session: input 7 and 3, cache read 5 and 3, cache write 2 and 0, output 3 and 1, reasoning 1 and 0
  assert.deepEqual(await usage(f.homes), {
    runtime: 'local',
    model: localModel,
    requests: 2,
    uncached: 10,
    read: 8,
    write: 2,
    output: 5,
    thinking: 1,
    unmeasured: 0,
  });

  assert.equal(await exists(join(dirname(f.homes), 'delegation')), false);

  assert.deepEqual(await f.studioCalls(), [
    'GET /api/v1/models',
    'POST /api/v1/chat',
    'GET /api/v1/models',
  ]);

  assert.deepEqual((await f.served())[1], {
    path: '/api/session/ses_fixture/model',
    body: { model: { id: localModel, providerID: 'lmstudio' } },
  });

  const { env } = await f.launch();
  assert.equal(env.OPENROUTER_API_KEY, undefined);
  const config = JSON.parse(env.OPENCODE_CONFIG_CONTENT!);
  assert.equal(config.model, `lmstudio/${localModel}`);
  assert.deepEqual(config.agents.title, { model: `lmstudio/${localModel}` });

  assert.deepEqual(config.providers, {
    lmstudio: {
      body: {
        temperature: 1,
        top_p: 0.95,
        top_k: 20,
        repeat_penalty: 1,
        max_completion_tokens: 8192,
      },
    },
  });

  assert.match(config.agents.witch.system, /read-only/);

  assert.deepEqual(config.agents.witch.permissions, [
    { action: '*', resource: '*', effect: 'deny' },
    { action: 'read', resource: '*', effect: 'allow' },
    { action: 'grep', resource: '*', effect: 'allow' },
    { action: 'glob', resource: '*', effect: 'allow' },
  ]);

  assert.deepEqual(f.actions('familiar-update').at(-1)!.progress, {
    status: 'completed',
    model: localModel,
    tools: 1,
    activity: 'read  ./notes.txt',
    report: 'The probe word is ember.',
  });
});

async function localPolicy(homes: string) {
  const directory = join(dirname(homes), 'delegation');
  await mkdir(directory);

  await writeFile(
    join(directory, 'local.json'),
    JSON.stringify({
      [localModel]: {
        temperature: 0.65,
        top_p: 0.87,
        top_k: 23,
        repeat: 1.08,
        tokens: 7,
        seconds: 73,
      },
    }),
  );
}

test('a truncated local response fails even when opencode continues to success', async () => {
  const f = await fixture({
    local: true,
    mode: 'local-length',
    homes: localPolicy,
  });

  assert.equal(await f.closed, 1, f.output());
  const { env } = await f.launch();

  assert.deepEqual(
    JSON.parse(env.OPENCODE_CONFIG_CONTENT!).providers.lmstudio.body,
    {
      temperature: 0.65,
      top_p: 0.87,
      top_k: 23,
      repeat_penalty: 1.08,
      max_completion_tokens: 7,
    },
  );

  const { progress } = f.actions('familiar-update').at(-1)!;
  assert.equal(progress.status, 'failed');
  assert.match(progress.report!, /7-token response limit/);
  assert.equal(await readFile(f.report, 'utf8'), progress.report);
});

test.for(['partial-length', 'partial-output', 'partial-reasoning'])(
  'a length finish or an over-cap counter fails with incomplete token counts (%s)',
  async (mode) => {
    const f = await fixture({ local: true, mode });
    assert.equal(await f.closed, 1, f.output());
    assert.match(await readFile(f.report, 'utf8'), /8192-token response limit/);
  },
);

test('a local findings resend counts reasoning toward its own response limit', async () => {
  const f = await fixture({
    local: true,
    homes: localPolicy,
    reviewTargets: ['plan.md'],
    files: {
      'review-reply.txt': 'No findings block.',
      'review-resend.txt': '```json\n{"findings":[]}\n```',
    },
  });

  assert.equal(await f.closed, 1, f.output());

  assert.equal(
    (await f.served()).filter(({ path }) => path.endsWith('/prompt')).length,
    2,
  );

  assert.match(await readFile(f.report, 'utf8'), /7-token response limit/);
});

test('the saved local run deadline stops an unresponsive server with a failed report', async ({
  signal,
}) => {
  const f = await fixture({ local: true, mode: 'hang', homes: localPolicy });
  await f.prompted(signal);
  await writeFile(join(f.work, 'deadline-gate'), 'expire');
  assert.equal(await f.closed, 1, f.output());
  const { progress } = f.actions('familiar-update').at(-1)!;
  assert.equal(progress.status, 'failed');
  assert.match(progress.report!, /73-second run limit/);
  assert.equal(await readFile(f.report, 'utf8'), progress.report);
  assert.ok(gone((await f.launch()).pid));
});

test.for([
  'late-succeeded',
  'late-failed',
  'late-interrupted',
  'late-refused-prompt',
])(
  'a local result past the cutoff reports the deadline before the timer runs (%s)',
  async (mode) => {
    const f = await fixture({ local: true, mode, homes: localPolicy });
    assert.equal(await f.closed, 1, f.output());
    assert.match(await readFile(f.report, 'utf8'), /73-second run limit/);
  },
);

test('an expired instance cannot silently produce a local review with a replacement model', async () => {
  for (const jit of [true, false]) {
    const f = await fixture({
      local: true,
      jit,
      mode: 'local-expired',
      reviewTargets: ['plan.md'],
      files: { 'review-reply.txt': '```json\n{"findings":[]}\n```' },
    });

    assert.equal(await f.closed, 1, f.output());

    if (jit) {
      assert.match(f.output(), /Just.in.Time Model Loading/i);
      assert.equal(await exists(join(f.work, 'opencode-started')), false);
    } else {
      assert.deepEqual(await f.studioCalls(), [
        'GET /api/v1/models',
        'POST /api/v1/chat',
        'GET /api/v1/models',
      ]);

      const calls = await f.served();

      assert.equal(
        calls.filter(({ path }) => path.endsWith('/prompt')).length,
        1,
      );

      assert.match(f.output(), /model is no longer loaded/);
    }

    assert.equal(
      f.actions('familiar-update').at(-1)?.progress.status,
      'failed',
    );

    assert.doesNotMatch(await readFile(f.report, 'utf8'), /"findings"/);
  }
});

test('a stopped LM Studio prevents the local server from starting', async () => {
  const f = await fixture({
    local: true,
    env: { WITCH_TEST_STUDIO: 'stopped' },
  });

  assert.equal(await f.closed, 1, f.output());
  assert.match(f.output(), /LM Studio is not answering/);
  assert.deepEqual(await f.studioCalls(), ['GET /api/v1/models']);
  assert.equal(await exists(join(f.work, 'opencode-started')), false);
});

for (const shortAt of [2, 3]) {
  const resend = shortAt === 3;

  test(`a shortened local context stops the ${resend ? 'resend' : 'first prompt'} after model selection`, async () => {
    const f = await fixture({
      local: true,
      env: { WITCH_TEST_STUDIO: String(shortAt) },
      ...(resend && {
        reviewTargets: ['plan.md'],
        files: { 'review-reply.txt': 'No findings block.' },
      }),
    });

    assert.equal(await f.closed, 1, f.output());
    assert.match(f.output(), /8192.*131072/);
    const calls = await f.served();
    assert.equal(calls[1]?.path, '/api/session/ses_fixture/model');

    assert.equal(
      calls.filter(({ path }) => path.endsWith('/prompt')).length,
      resend ? 1 : 0,
    );

    assert.deepEqual(await f.studioCalls(), [
      'GET /api/v1/models',
      'POST /api/v1/chat',
      ...Array(shortAt - 1).fill('GET /api/v1/models'),
    ]);

    assert.ok(await exists(join(f.work, 'opencode-stopped')));
  });
}

test('overlapping local wrappers serialize through verification and load once', async () => {
  const sharedHomes = join(await scratch('studio-homes-'), 'opencode');

  const start = () =>
    fixture({ local: true, sharedHomes, env: { WITCH_TEST_STUDIO: 'shared' } });

  const first = await start();

  const listing = (loaded: boolean) => ({
    models: [
      {
        type: 'llm',
        key: localModel,
        max_context_length: 262144,
        loaded_instances: loaded
          ? [{ id: localModel, config: { context_length: 131072 } }]
          : [],
      },
    ],
  });

  const list = 'GET /api/v1/models';
  const refresh = 'POST /api/v1/chat';
  const endpoint = '--host 127.0.0.1 --port 1234';
  const inventory = `lms ls ${endpoint} --json`;
  const path = 'vendor/local-mlx-4bit';
  const load = `lms load ${endpoint} --exact --context-length 131072 --identifier ${localModel} --ttl 600 -- ${path}`;
  const status = `lms ps ${endpoint} --json`;
  assert.equal(await first.nextStudio(), list);
  first.child.send(listing(false));
  assert.equal(await first.nextStudio(), inventory);
  first.child.send([{ type: 'llm', modelKey: localModel, path }]);
  assert.equal(await first.nextStudio(), list);
  const second = await start();
  assert.equal(await second.nextStudio(), 'contended');
  first.child.send(listing(false));
  assert.equal(await first.nextStudio(), load);
  second.child.send('retry');
  assert.equal(await second.nextStudio(), 'contended');
  first.child.send('loaded');
  assert.equal(await first.nextStudio(), status);

  first.child.send([
    { modelKey: localModel, identifier: localModel, ttlMs: 600000 },
  ]);

  assert.equal(await first.nextStudio(), list);
  // the lock must still protect the read that verifies the load result.
  second.child.send('retry');
  assert.equal(await second.nextStudio(), 'contended');
  first.child.send(listing(true));
  // the next GET follows model selection, outside the lock.
  assert.equal(await first.nextStudio(), list);

  assert.equal(
    (await first.served())[1]?.path,
    '/api/session/ses_fixture/model',
  );

  second.child.send('retry');
  assert.equal(await second.nextStudio(), list);
  second.child.send(listing(true));
  // the instance the first wrapper loaded is warm for the second, which restarts its idle timer.
  assert.equal(await second.nextStudio(), refresh);
  second.child.send({ output: [] });
  assert.equal(await second.nextStudio(), list);
  second.child.send(listing(true));
  first.child.send(listing(true));

  for (const f of [first, second]) assert.equal(await f.closed, 0, f.output());

  assert.deepEqual(await first.studioCalls(), [
    list,
    inventory,
    list,
    load,
    status,
    list,
    list,
  ]);

  assert.deepEqual(await second.studioCalls(), [list, refresh, list]);
});

async function usage(homes: string) {
  const { at, ...record } = JSON.parse(
    await readFile(join(homes, 'usage.jsonl'), 'utf8'),
  );

  assert.ok(Number.isFinite(Date.parse(at)));

  return record;
}

test('partial step telemetry preserves independent costs and ignores malformed counters', async () => {
  const f = await fixture({ mode: 'partial' });
  assert.equal(await f.closed, 0, f.output());
  assert.equal(await readFile(f.report, 'utf8'), 'The probe word is ember.');

  assert.deepEqual(await usage(f.homes), {
    runtime: 'opencode',
    model,
    requests: 1,
    uncached: 0,
    read: 0,
    write: 0,
    output: 6,
    thinking: 2,
    unmeasured: 3,
    missingCosts: 2,
    usd: 0.001,
  });
});

test('a stopped familiar retains the measured step before the tool call', async () => {
  const f = await fixture({ mode: 'stop-after-step' });
  await f.tool;
  f.child.kill('SIGTERM');
  assert.equal(await f.closed, 130, f.output());
  assert.equal((await usage(f.homes)).read, 5);
});

test('a rejected first usage save leaves the published familiar answer intact', async () => {
  const f = await fixture({ mode: 'reject-usage' });
  assert.equal(await f.closed, 0, f.output());

  assert.match(
    f.output(),
    /Could not save opencode usage: usage write refused/,
  );

  assert.ok(
    f.output().includes('usage write refused after "The probe word is ember."'),
    f.output(),
  );

  assert.equal(await readFile(f.report, 'utf8'), 'The probe word is ember.');

  assert.equal(
    f.actions('familiar-update').at(-1)?.progress.status,
    'completed',
  );
});

test('a rejected usage append leaves the published familiar answer and the ledger intact', async () => {
  const ledger = `\n${JSON.stringify({ at: '2026-11-20T23:59:00.000Z', runtime: 'local', model: 'model', requests: 0, uncached: 0, read: 0, write: 0, output: 0, thinking: 0, unmeasured: 0 })}`;

  const f = await fixture({
    mode: 'reject-usage',
    homes: async (homes) => {
      await mkdir(homes, { recursive: true });
      await writeFile(join(homes, 'usage.jsonl'), ledger);
    },
  });

  assert.equal(await f.closed, 0, f.output());

  assert.match(
    f.output(),
    /Could not save opencode usage: usage write refused/,
  );

  assert.equal(await readFile(f.report, 'utf8'), 'The probe word is ember.');
  assert.equal(await readFile(join(f.homes, 'usage.jsonl'), 'utf8'), ledger);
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
    mode: 'usage',
    reviewTargets: ['plan.md'],
    files: {
      'review-reply.txt': `Full review.\n${block({ file: 'plan.md', line: 1, blocking: true, issue: 'what is wrong', suggestion: 'the minimal fix' })}`,
      'review-resend.txt': valid,
    },
  });

  assert.equal(await f.closed, 0, f.output());
  assert.equal(await readFile(f.report, 'utf8'), valid);

  assert.deepEqual(await usage(f.homes), {
    runtime: 'opencode',
    model,
    requests: 3,
    uncached: 15,
    write: 5,
    read: 20,
    output: 13,
    thinking: 3,
    unmeasured: 0,
    missingCosts: 0,
    usd: 0.04,
  });

  const [, request, ...more] = (await f.served())
    .filter(({ path }) => path.endsWith('/prompt'))
    .map(({ body }) => (body as { text: string }).text);

  assert.deepEqual(more, []);
  assert.match(request!, /findings\.0\.summary/);
});

const finding = { file: 'plan.md', line: 1, blocking: true, summary: 'a' };
const findingsCall = { findings: [{ ...finding, correction: 'b' }] };
const fenced = ['```json', JSON.stringify(findingsCall), '```'].join('\n');

for (const [name, resend] of [
  ['saves its accepted findings call and sends no resend', false],
  ['draws one resend whose run can use the findings tool', true],
] as const)
  test(`an opencode file reviewer that ${name}`, async () => {
    const f = await fixture({
      reviewTargets: ['plan.md'],
      files: {
        'review-reply.txt': 'No structured findings.',
        [resend ? 'review-resend-tool-calls.json' : 'review-tool-calls.json']:
          JSON.stringify([findingsCall]),
      },
    });

    assert.equal(await f.closed, 0, f.output());
    assert.equal(await readFile(f.report, 'utf8'), fenced);
    // the full report shows the reviewer's own message beside the accepted block
    assert.match(f.output(), /No structured findings\./);
    assert.ok(f.output().includes(fenced));

    assert.equal(
      (await f.served()).filter(({ path }) => path.endsWith('/prompt')).length,
      resend ? 2 : 1,
    );
  });

test('a completed resend supplies the final answer while its POST response stays open', async () => {
  const valid = '```json\n{"findings":[]}\n```';

  const f = await fixture({
    mode: 'pending-resend',
    reviewTargets: ['plan.md'],
    files: { 'review-resend.txt': valid },
  });

  assert.equal(await f.closed, 0, f.output());
  assert.equal(await readFile(f.report, 'utf8'), valid);
  assert.ok(await exists(join(f.work, 'opencode-stopped')));
});

test.for(['prompt', 'resend'])(
  'a refused %s fails the review before any execution result',
  async (stage) => {
    const f = await fixture({
      mode: `refused-${stage}`,
      reviewTargets: ['plan.md'],
    });

    assert.equal(await f.closed, 1, f.output());

    assert.ok(
      (await readFile(f.report, 'utf8')).includes(`503: ${stage} refused`),
      f.output(),
    );
  },
);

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

  assert.equal(await f.closed, 0, f.output());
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
  assert.equal(await f.closed, 1);
  assert.match(f.output(), /Rate limited by the provider/);
  assert.equal((await usage(f.homes)).usd, 0.01);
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
  async ([stallResponse, endpoint, prompts], { signal }) => {
    const f = await fixture({
      mode: `stall-${stallResponse}`,
      reviewTargets: ['plan.md'],
      files: {
        'review-reply.txt': 'no findings block',
        'event-stream-ended': '',
      },
    });

    const ended = join(f.work, 'event-stream-ended');
    const closed = f.closed.then((code) => ({ code, at: Date.now() }));

    await written(
      ended,
      async () => (await readFile(ended, 'utf8')) === stallResponse,
      signal,
    );

    const { code, at } = await testWait(closed, 'the familiar exit');
    const elapsed = at - (await stat(ended)).mtimeMs;
    assert.ok(elapsed < 5000, `exit after EOF took ${elapsed} ms`);
    assert.equal(code, 1, f.output());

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
  },
);

test('a refusal for credits that requests in flight hold marks opencode with no reset, whatever retry time it gives', async () => {
  const f = await fixture({ mode: 'quota-in-flight' });
  assert.equal(await f.closed, 1);
  const { progress } = f.actions('familiar-update').at(-1)!;
  assert.equal(progress.status, 'failed');
  assert.deepEqual(progress.exhausted, {});
});

test('an insufficient-credits refusal marks opencode with no reset', async () => {
  const f = await fixture({ mode: 'quota' });
  assert.equal(await f.closed, 1);
  const { progress } = f.actions('familiar-update').at(-1)!;
  assert.deepEqual(progress.exhausted, {});
});

test('an upstream quota answer relayed as 429 marks nothing', async () => {
  const f = await fixture({ mode: 'quota-429' });
  assert.equal(await f.closed, 1);
  const { progress } = f.actions('familiar-update').at(-1)!;
  assert.equal(progress.status, 'failed');
  assert.equal(progress.report, 'Quota exceeded');
  assert.equal(progress.exhausted, undefined);
});

test('a completed run saves the answer verbatim while the first prompt response stays open', async () => {
  const reply = '  The probe word is ember.\n';

  const f = await fixture({
    mode: 'pending-prompt',
    files: { 'review-reply.txt': reply },
  });

  assert.equal(await f.closed, 0, f.output());
  assert.equal(await readFile(f.report, 'utf8'), reply);
});

test("a run whose last message holds only reasoning fails without taking an earlier message's text as its answer", async () => {
  const f = await fixture({ mode: 'reasoning-only' });
  assert.equal(await f.closed, 1);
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

    assert.equal(await f.closed, 1, f.output());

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

test('teardown stops a running opencode familiar and its server', async ({
  signal,
}) => {
  const f = await fixture({ mode: 'hang' });
  await f.prompted(signal);

  f.afterTeardown(async () => {
    assert.equal(f.child.exitCode, 130, f.output());
    assert.ok(await exists(join(f.work, 'opencode-stopped')));
    assert.ok(gone((await f.launch()).pid));

    assert.equal(
      f.actions('familiar-update').at(-1)!.progress.status,
      'stopped',
    );
  });
});

test.for(['hang', 'stop-timeout'])(
  'the server retains its home when it outlives the wrapper (%s)',
  async (mode, { signal }) => {
    const f = await fixture({ mode });
    await f.prompted(signal);
    const { pid, env } = await f.launch();

    // a Linux container's pid 1 can leave an exited orphan in the process table
    const live = async () =>
      (await ps('stat=', [pid])).some((state) => !state.trim().startsWith('Z'));

    if (mode === 'hang') {
      assert.ok(f.child.kill('SIGKILL'));
      await f.closed;
      assert.equal(f.child.signalCode, 'SIGKILL');
    } else {
      assert.equal(await f.closed, 1, f.output());

      assert.match(
        await readFile(f.report, 'utf8'),
        /Could not stop opencode: Native agent shutdown timed out/,
      );
    }

    assert.ok(await live());
    assert.ok(await exists(env.XDG_CONFIG_HOME!));

    // the server holds its home's lock on its own, so a later launch leaves the home until the server is gone too
    const [file] = (await readdir(f.homes)).filter((name) =>
      name.endsWith('.lock'),
    );

    const unheld = () =>
      tryOpenLocked(join(f.homes, file!), constants.O_RDWR).then((lock) =>
        lock?.close().then(() => true),
      );

    assert.equal(await unheld(), undefined);

    f.afterTeardown(async () => {
      assert.equal(await live(), false);
      assert.equal(await unheld(), true);
    });
  },
);

test('a server that announces its address on stderr as it starts still gets the prompt', async () => {
  const f = await fixture({ mode: 'stderr' });
  assert.equal(await f.closed, 0, f.output());
  assert.equal(await readFile(f.report, 'utf8'), 'The probe word is ember.');
});

test('an opencode familiar whose Witch exits stops its server and exits with the reason, though its report goes unanswered', async ({
  signal,
}) => {
  const witch = await standInHost();
  const f = await fixture({ mode: 'hang', witch });
  await f.prompted(signal);
  await witch.held('familiar-update', signal);
  const { pid } = await f.launch();
  await witch.kill();
  f.child.kill('SIGUSR2');
  assert.equal(await within(f.closed, hostLossBound, 'wrapper exit'), 1);

  assert.equal(
    (await readFile(f.report, 'utf8')).match(/Witch exited/g)?.length,
    1,
  );

  assert.ok(gone(pid));
});

test('an opencode familiar stopped while its terminal report waits on a Witch that then exits records the stop', async ({
  signal,
}) => {
  const witch = await standInHost();
  const f = await fixture({ witch, holdTerminal: true });
  await witch.held('familiar-update', signal);

  assert.equal(
    f.actions('familiar-update').at(-1)!.progress.status,
    'completed',
  );

  f.child.kill('SIGTERM');
  await witch.kill();
  f.child.kill('SIGUSR2');
  assert.equal(await within(f.closed, hostLossBound, 'wrapper exit'), 130);
  assert.match(await readFile(f.report, 'utf8'), /Witch exited/);
});

test('a server spawn error reaches the failed report and releases the home and lock', async () => {
  const f = await fixture({ mode: 'spawn-error' });
  assert.equal(await f.closed, 1, f.output());
  assert.match(await readFile(f.report, 'utf8'), /spawn .* ENOENT/);
  assert.equal(f.actions('familiar-update').at(-1)?.progress.status, 'failed');
  assert.deepEqual(await readdir(f.homes), []);
});

test('a server that never announces its address fails the familiar at the startup deadline and is stopped', async () => {
  const f = await fixture({ mode: 'silent' });
  assert.equal(await f.closed, 1);
  assert.match(f.output(), /opencode startup did not complete within/);
  assert.ok(await exists(join(f.work, 'opencode-stopped')));
});

test("a familiar whose working directory holds Witch's control directory is refused before opencode starts", async () => {
  const f = await fixture({ inControl: true });
  assert.equal(await f.closed, 1);

  assert.match(
    f.output(),
    /can't keep grep and glob out of Witch's control directory/,
  );

  // the launcher writes its marker in its working directory, here the control directory
  assert.equal(
    await exists(join(f.root, 'control', 'opencode-started')),
    false,
  );
});

/** the launcher records entry before the stand-in checks the key. */
async function refusedBeforeLaunch(
  f: Awaited<ReturnType<typeof fixture>>,
  message: RegExp,
) {
  assert.equal(await f.closed, 1);
  assert.match(f.output(), message);
  assert.equal(await exists(join(f.work, 'opencode-started')), false);
}

test('a missing OpenRouter key fails the familiar before the server starts', async () => {
  const f = await fixture({ mode: 'no-key' });
  await refusedBeforeLaunch(f, /OpenRouter has no stored key/);

  assert.equal(
    await readFile(f.report, 'utf8'),
    'OpenRouter has no stored key',
  );
});

test('a familiar command that names no directory for the server home is refused before opencode starts', async () => {
  await refusedBeforeLaunch(
    await fixture({ withoutHomes: true }),
    /names no directory for opencode's server\. \/restart Witch/,
  );
});

test('a launch removes the homes whose lock nothing holds and keeps the rest', async () => {
  const [abandoned, held] = [randomUUID(), randomUUID()];
  let holder: FileHandle | undefined;
  onTestFinished(() => holder?.close());

  const f = await fixture({
    homes: async (homes) => {
      for (const name of [abandoned, held, '41-unrelated'])
        await mkdir(join(homes, name), { recursive: true });

      await writeFile(join(homes, `${abandoned}.lock`), '');
      // a launch that died after creating its lock file and before its home
      await writeFile(join(homes, `${randomUUID()}.lock`), '');
      await writeFile(join(homes, 'unrelated.lock'), '');

      holder = await openLocked(
        join(homes, `${held}.lock`),
        constants.O_RDWR | constants.O_CREAT,
      );
    },
  });

  assert.equal(await f.closed, 0, f.output());

  assert.deepEqual(
    (await readdir(f.homes)).sort(),
    [
      '41-unrelated',
      held,
      `${held}.lock`,
      'unrelated.lock',
      'usage.jsonl',
    ].sort(),
  );
});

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

  assert.equal(await f.closed, 1);
  assert.match(f.output(), overlapRefusal);
  assert.deepEqual(await f.served(), []);
});

const onMac = process.platform === 'darwin';

test.runIf(onMac)(
  "a familiar's server can't read Witch's control directory through a symlink in its working directory",
  async () => {
    const f = await fixture({
      prepare: async (root, work) => {
        const control = join(root, 'control');
        const direct = join(control, 'token');
        await mkdir(control);
        await writeFile(direct, 'held by Witch\n');
        await symlink(control, join(work, 'alias'));

        await writeFile(
          join(work, 'opencode-reads.json'),
          JSON.stringify(['alias/token', direct, 'notes.txt']),
        );
      },
    });

    assert.equal(await f.closed, 0);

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

  assert.equal(await f.closed, 1);
  assert.match(f.output(), /opencode answered \/api\/location with 500/);
  assert.deepEqual(await f.served(), []);
});

test('the wrapper validates the process report reply before requesting the server location', async ({
  signal,
}) => {
  const f = await fixture({
    processReport: true,
    files: { 'opencode-location.json': JSON.stringify({ pending: true }) },
  });

  const startup = () => readFile(f.startup, 'utf8');

  await written(
    f.startup,
    async () => (await startup()).includes('location\n'),
    signal,
  );

  assert.equal(await startup(), 'validated\nrequest\nlocation\n');
});

for (const [field, location, path] of [
  ['working directory', { directory: '' }, ['directory']],
  [
    'project directory',
    { project: 'relative/project' },
    ['project', 'directory'],
  ],
] as const)
  test(`a familiar whose opencode reports a ${field} that is no absolute path fails before it has a session`, async () => {
    const f = await fixture({
      files: { 'opencode-location.json': JSON.stringify(location) },
    });

    assert.equal(await f.closed, 1);
    const [issue] = JSON.parse(await readFile(f.report, 'utf8'));
    assert.equal(issue.code, 'custom');
    assert.deepEqual(issue.path, path);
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

  assert.equal(await f.closed, 0, f.output());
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

  assert.equal(await f.closed, 0, f.output());
});

test('a familiar that inherits a GIT_DIR opencode never sees still launches outside a repository', async () => {
  const f = await fixture({ env: { GIT_DIR: 'no-such-repository' } });
  assert.equal(await f.closed, 0, f.output());
});

test.for([
  ['selection-first', 'selection\nresponse'],
  ['selection-last', 'response\nselection'],
] as const)(
  'the prompt waits for both the model response and selection (%s)',
  async ([mode, order]) => {
    const f = await fixture({ mode });
    assert.equal(await f.closed, 0, f.output());

    assert.equal(
      await readFile(f.startup, 'utf8'),
      `location\n${order}\nprompt\n`,
    );

    assert.equal(await readFile(f.report, 'utf8'), 'The probe word is ember.');
  },
);

test.for([
  [
    'selection-provider',
    `selected opencode/${model} in place of openrouter/${model}`,
  ],
  [
    'selection-model',
    `selected openrouter/other in place of openrouter/${model}`,
  ],
  ['selection-effort', 'selected low effort in place of high'],
  ['selection-session', 'opencode startup did not complete within'],
] as const)(
  'a late selection with the wrong model, provider, effort or session cannot release the prompt (%s)',
  async ([mode, reason]) => {
    const f = await fixture({ mode });
    assert.equal(await f.closed, 1, f.output());
    assert.ok(f.output().includes(reason), f.output());
    assert.ok((await readFile(f.report, 'utf8')).includes(reason), f.output());

    assert.equal(
      await readFile(f.startup, 'utf8'),
      'location\nresponse\nselection\n',
    );

    assert.deepEqual(
      (await f.served()).map(({ path }) => path),
      ['/api/session', '/api/session/ses_fixture/model'],
    );
  },
);

test('the server is reported as the native child when Witch offers a process report', async () => {
  const f = await fixture({ processReport: true });
  assert.equal(await f.closed, 0, f.output());
  const [reported] = f.actions('familiar-process');
  assert.equal(reported!.child, (await f.launch()).pid);
  assert.equal(reported!.wrapper, f.child.pid);
});
