import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { test } from 'vitest';
import { scratch } from '../fixtures/scratch.js';

const execute = promisify(execFile);

const script = fileURLToPath(
  new URL('../../scripts/token-usage.ts', import.meta.url),
);

const inside = (hour: number) =>
  `2026-11-20T${String(hour).padStart(2, '0')}:00:00.000Z`;

const before = '2026-11-01T00:00:00.000Z';
const bootstrap = 'You are running inside Witch. Witch calls native skills';

async function jsonl(file: string, rows: readonly unknown[]): Promise<void> {
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, rows.map((row) => JSON.stringify(row)).join('\n'));
}

function assistant(
  id: string,
  model: string,
  usage: Record<string, unknown>,
): Record<string, unknown> {
  return {
    type: 'assistant',
    timestamp: inside(10),
    message: { id, model, usage },
  };
}

const meta = (id: string, source: unknown) => ({
  timestamp: inside(9),
  type: 'session_meta',
  payload: { id, cwd: '/work', originator: 'witch', source },
});

const context = (model: string) => ({
  timestamp: inside(9),
  type: 'turn_context',
  payload: { model },
});

const record = (
  timestamp: string,
  input: number,
  cached: number,
  output: number,
  reasoning = 0,
) => ({
  timestamp,
  type: 'token_usage_record',
  payload: {
    usage: {
      input_tokens: input,
      cached_input_tokens: cached,
      cache_write_input_tokens: 0,
      output_tokens: output,
      reasoning_output_tokens: reasoning,
    },
  },
});

const balance = (hour: number, value: string, limit = 'codex') => ({
  timestamp: inside(hour),
  type: 'event_msg',
  payload: {
    type: 'token_count',
    rate_limits: {
      limit_id: limit,
      credits: { has_credits: limit === 'codex', balance: value },
    },
  },
});

const user = (text: string) => ({
  timestamp: inside(9),
  type: 'response_item',
  payload: {
    type: 'message',
    role: 'user',
    content: [{ type: 'input_text', text }],
  },
});

/** one home holding every case, so the script runs once for all tests. */
async function home(): Promise<string> {
  const root = await scratch('token-usage-');
  const claude = join(root, '.claude', 'projects', '-work');
  const codex = join(root, '.codex', 'sessions');

  await jsonl(join(claude, 'main.jsonl'), [
    {
      type: 'user',
      entrypoint: 'sdk-ts',
      cwd: '/work',
      message: { role: 'user', content: '<command-name>/model</command-name>' },
    },
    {
      type: 'user',
      message: { role: 'user', content: [{ type: 'text', text: bootstrap }] },
    },
    // a streaming snapshot, then the response's final usage
    assistant('a1', 'claude-o', {
      input_tokens: 1,
      cache_creation_input_tokens: 100,
      cache_read_input_tokens: 1000,
      output_tokens: 8,
    }),
    assistant('a1', 'claude-o', {
      input_tokens: 1,
      cache_creation_input_tokens: 100,
      cache_read_input_tokens: 1000,
      output_tokens: 500,
      output_tokens_details: { thinking_tokens: 200 },
    }),
    {
      type: 'cost-state',
      startTime: Date.parse(inside(9)),
      totalCostUSD: 1.5,
      modelUsage: {
        'claude-o[1m]': {
          inputTokens: 1,
          cacheCreationInputTokens: 100,
          // a last response written after this cost-state
          cacheReadInputTokens: 900,
          outputTokens: 600,
        },
        'claude-h': { inputTokens: 3000, outputTokens: 70 },
      },
    },
  ]);

  await jsonl(join(claude, 'main', 'subagents', 'agent-1.jsonl'), [
    assistant('s1', 'claude-h', { input_tokens: 1000, output_tokens: 50 }),
  ]);

  await jsonl(join(claude, 'familiar.jsonl'), [
    {
      type: 'user',
      entrypoint: 'sdk-ts',
      message: { role: 'user', content: 'review this diff' },
    },
    assistant('f1', 'claude-o', { input_tokens: 2, output_tokens: 30 }),
  ]);

  // started before the window, so its directory is older than `--since`
  await jsonl(join(codex, '2026', '11', '01', 'rollout-main.jsonl'), [
    meta('codex-main', 'vscode'),
    user('# AGENTS.md instructions'),
    user(bootstrap),
    context('gpt-x'),
    record(before, 5000, 4000, 10),
    record(inside(10), 3000, 2000, 100, 40),
    balance(10, '100'),
    balance(11, '60'),
    balance(12, '50'),
    balance(13, '0', 'premium'),
  ]);

  await jsonl(join(codex, '2026', '11', '20', 'rollout-fork.jsonl'), [
    meta('codex-fork', { subagent: { thread_spawn: { depth: 1 } } }),
    meta('codex-main', 'vscode'),
    context('gpt-x'),
    record(inside(10), 700, 0, 7),
    // read before the main thread's 60, written after it
    { ...balance(11, '90'), timestamp: '2026-11-20T11:30:00.000Z' },
    balance(14, '55'),
  ]);

  await jsonl(join(codex, '2026', '11', '20', 'rollout-familiar.jsonl'), [
    meta('codex-familiar', 'vscode'),
    user('# AGENTS.md instructions'),
    user('# Reviewer persona: correctness'),
    context('gpt-x'),
    record(inside(10), 600, 500, 6),
  ]);

  await jsonl(join(codex, '2026', '11', '20', 'rollout-guardian.jsonl'), [
    meta('codex-guardian', { subagent: { other: 'guardian' } }),
    context('codex-auto-review'),
    record(inside(10), 400, 100, 4),
  ]);

  // written before Codex logged per-response usage records
  await jsonl(join(codex, '2026', '11', '20', 'rollout-legacy.jsonl'), [
    meta('codex-legacy', 'vscode'),
    {
      timestamp: inside(10),
      type: 'event_msg',
      payload: { type: 'token_count', info: { last_token_usage: {} } },
    },
  ]);

  return root;
}

let output: Promise<string> | undefined;

function report(): Promise<string> {
  return (output ??= home().then(async (root) => {
    const { stdout } = await execute(
      process.execPath,
      ['--import', import.meta.resolve('tsx'), script, '--since', '2026-11-10'],
      // days and `--since` are local; UTC keeps the fixture's hours on one day
      { env: { ...process.env, HOME: root, TZ: 'UTC' } },
    );

    return stdout;
  }));
}

/** the report's rows as whitespace-split cells, keyed by their label. */
async function table(title: string): Promise<Map<string, string[]>> {
  const [, section = ''] = (await report()).split(`\n${title}\n`);
  const rows = new Map<string, string[]>();

  for (const line of section.split('\n').slice(1)) {
    if (!line) break;

    const cells = line.split(/\s{2,}/);
    rows.set(cells[0]!, cells.slice(1));
  }

  return rows;
}

const byRole = () => table('by role');

test('a response split into rows counts once with its final output', async () => {
  // requests, uncached, cache write, cache read, output, thinking, hit
  assert.deepEqual((await byRole()).get('claude main'), [
    '1',
    '1',
    '100',
    '1K',
    '500',
    '40%',
    '91%',
  ]);
});

test("Codex cached input isn't counted as uncached too", async () => {
  assert.deepEqual((await byRole()).get('codex main'), [
    '1',
    '1K',
    '0',
    '2K',
    '100',
    '40%',
    '67%',
  ]);
});

test('a usage row is counted by its own time, not its rollout directory', async () => {
  const main = (await byRole()).get('codex main')!;
  assert.equal(main[0], '1');
});

test("a fork keeps its own role, not its copied parent's", async () => {
  assert.equal((await byRole()).get('codex native subagent')?.[1], '700');
});

test('a Codex rollout from Witch without the bootstrap is a familiar', async () => {
  assert.deepEqual((await byRole()).get('codex familiar'), [
    '1',
    '100',
    '0',
    '500',
    '6',
    '0%',
    '83%',
  ]);
});

test('guardians and Claude subagent files get their own roles', async () => {
  const roles = await byRole();
  assert.equal(roles.get('codex guardian')?.[1], '300');
  assert.equal(roles.get('claude native subagent')?.[1], '1K');
});

test('a main is found by its bootstrap prompt after other user messages, and other SDK sessions are familiars', async () => {
  const roles = await byRole();
  // the Claude main's bootstrap follows a slash command; the Codex main's follows AGENTS.md
  assert.equal(roles.get('claude main')?.[0], '1');
  assert.equal(roles.get('codex main')?.[0], '1');
  assert.equal(roles.get('claude familiar')?.[4], '30');
  // only the familiar's own request, not the main's
  assert.equal(roles.get('codex familiar')?.[0], '1');
});

test('usage outside transcripts subtracts the main file and its subagents per model', async () => {
  const residuals = await table(
    'Claude usage not in transcripts, cause unverified',
  );

  // sessions, uncached, write, read, output; the `[1m]` key matches `claude-o`, whose short read clamps to 0
  assert.deepEqual(
    [...residuals],
    [
      ['claude-h', ['1', '2K', '0', '0', '20']],
      ['claude-o', ['1', '0', '0', '0', '100']],
    ],
  );

  assert.match(await report(), /predates their last response \(1\)/);
});

test('credits spent ignore stale readings from concurrent sessions and premium rows', async () => {
  const credits = await table('Codex credits beyond plan quota, account-wide');
  assert.deepEqual(credits.get('last'), [inside(14), '55.00']);
  assert.deepEqual(credits.get('spent'), ['50.00']);
});

test('Claude USD comes from the whole session estimate', async () => {
  const usd = await table(
    "Claude USD, Claude Code's API-price estimate for whole sessions started in the window",
  );

  assert.deepEqual(usd.get('main'), ['1', '$1.50']);
});

test('Codex rollouts without per-response records are counted as skipped, not as zero', async () => {
  assert.match(await report(), /\n1 Codex rollouts from before September 2026/);

  assert.equal(
    (await table('top Codex sessions by tokens')).has('codex-legacy'),
    false,
  );
});

test('per-day totals bucket each request by its own day and leave out earlier ones', async () => {
  const days = await table('per local day');

  // requests, uncached, cache write, cache read, output, thinking, hit
  assert.deepEqual(
    [...days],
    [
      ['2026-11-20 claude', ['3', '1K', '100', '1K', '580', '34%', '48%']],
      ['2026-11-20 codex', ['4', '2.1K', '0', '2.6K', '117', '34%', '55%']],
    ],
  );
});

test("first-request input covers a session's first request only when it falls in the window", async () => {
  const firsts = await table(
    'first-request input, including instructions, memory and the task',
  );

  // sessions, median, p90; the Codex main's first request predates `--since`
  assert.deepEqual(firsts.get('claude main'), ['1', '1.1K', '1.1K']);
  assert.equal(firsts.has('codex main'), false);
  assert.deepEqual(firsts.get('codex familiar'), ['1', '600', '600']);
});

const answer = (at: string, runtime: string, model: string, output: number) =>
  JSON.stringify({
    at,
    conversation: 'owner',
    runtime,
    model,
    requests: 1,
    uncached: 10,
    write: 20,
    read: 70,
    output,
    thinking: 5,
  });

/** a home with no native logs, whose peer answer ledger sits in `state`, passed with `--state-dir` unless it's the default. */
async function answerTables(state?: string): Promise<string> {
  const root = await scratch('token-usage-answers-');
  const directory = join(root, state ?? '.witch');
  await mkdir(directory, { recursive: true });

  await writeFile(
    join(directory, 'peer-answer-usage.jsonl'),
    // each record starts with a newline, as Witch appends them; the cut-short one has no end
    [
      answer(inside(10), 'claude', 'claude-o', 40),
      answer(before, 'claude', 'claude-o', 1000),
      '{"at":"2026-11-20T11',
      answer(inside(11), 'codex', 'gpt-x', 60),
      answer(inside(12), 'claude', 'claude-o', 60),
    ]
      .map((line) => `\n${line}`)
      .join(''),
  );

  const { stdout } = await execute(
    process.execPath,
    [
      '--import',
      import.meta.resolve('tsx'),
      script,
      '--since',
      '2026-11-10',
      ...(state ? ['--state-dir', directory] : []),
    ],
    { env: { ...process.env, HOME: root, TZ: 'UTC' } },
  );

  return stdout;
}

test('peer answers from the ledger get their own role and join the model and day totals', async () => {
  for (const state of [undefined, 'custom-state']) {
    const output = await answerTables(state);

    const rows = (title: string) =>
      output
        .split(`\n${title}\n`)[1]!
        .split('\n\n')[0]!
        .split('\n')
        .slice(1)
        .map((line) => line.split(/\s{2,}/));

    // requests, uncached, cache write, cache read, output, thinking, hit; the earlier record and the cut line are left out
    assert.deepEqual(rows('by role'), [
      ['claude peer answer', '2', '20', '40', '140', '100', '10%', '70%'],
      ['codex peer answer', '1', '10', '20', '70', '60', '8%', '70%'],
    ]);

    assert.deepEqual(rows('by runtime and model'), [
      ['claude claude-o', '2', '20', '40', '140', '100', '10%', '70%'],
      ['codex gpt-x', '1', '10', '20', '70', '60', '8%', '70%'],
    ]);

    assert.deepEqual(rows('per local day'), [
      ['2026-11-20 claude', '2', '20', '40', '140', '100', '10%', '70%'],
      ['2026-11-20 codex', '1', '10', '20', '70', '60', '8%', '70%'],
    ]);
  }
});

test('opencode totals count measured steps by model and run end, with independent cost coverage', async () => {
  const root = await scratch('opencode-usage-');
  const state = join(root, 'custom');
  const directory = join(state, 'opencode');
  await mkdir(directory, { recursive: true });

  const row = {
    at: inside(10),
    model: 'alpha',
    requests: 3,
    uncached: 15,
    write: 5,
    read: 20,
    output: 13,
    thinking: 3,
    unmeasured: 0,
    missingCosts: 0,
    usd: 0.04,
  };

  const empty = {
    ...row,
    requests: 0,
    uncached: 0,
    write: 0,
    read: 0,
    output: 0,
    thinking: 0,
    usd: 0,
  };

  await writeFile(
    join(directory, 'usage.jsonl'),
    [
      JSON.stringify({ ...row, at: before }),
      JSON.stringify({ at: inside(9), model: 'bad' }),
      '{"at":"cut',
      JSON.stringify(row),
      JSON.stringify({ ...empty, unmeasured: 2, missingCosts: 1, usd: 0.01 }),
      JSON.stringify({
        ...empty,
        model: 'beta',
        requests: 1,
        uncached: 10,
        usd: 0.001,
      }),
      JSON.stringify({ ...empty, model: 'gamma', requests: 1, uncached: 5 }),
      JSON.stringify({ ...empty, model: 'none' }),
      JSON.stringify({ ...empty, model: 'delta', unmeasured: 1, usd: 0.009 }),
      JSON.stringify({ ...empty, model: 'delta', unmeasured: 1, usd: 0.001 }),
    ].join('\n'),
  );

  const { stdout } = await execute(
    process.execPath,
    [
      '--import',
      import.meta.resolve('tsx'),
      script,
      '--state-dir',
      state,
      '--since',
      '2026-11-10',
    ],
    { env: { ...process.env, HOME: root, TZ: 'UTC' } },
  );

  const rows = stdout
    .split('\n')
    .map((line) => line.trim().replace(/\s+/g, ' '));

  for (const expected of [
    'opencode alpha 3 15 5 20 13 23% 50%',
    'opencode beta 1 10 0 0 0 - 0%',
    'opencode familiar 5 30 5 20 13 23% 36%',
    '2026-11-20 opencode 5 30 5 20 13 23% 36%',
    'alpha $0.05 1 2 1',
    'beta <$0.01 0 0 0',
    'gamma $0.00 0 0 0',
    'none - 0 0 1',
    'delta $0.01 0 2 2',
  ])
    assert.ok(rows.includes(expected), stdout);

  assert.doesNotMatch(stdout, /bad/);
});

test('local runs join the token tables and price at the whole ledger rate of the reference model, left out of the OpenCode USD table', async () => {
  const glm = 'z-ai/glm-5.3-flash';
  const coder = 'qwen/qwen3-coder-next';

  const zeros = {
    requests: 0,
    uncached: 0,
    read: 0,
    write: 0,
    output: 0,
    thinking: 0,
    unmeasured: 0,
  };

  const hosted = {
    ...zeros,
    runtime: 'opencode',
    model: glm,
    missingCosts: 0,
    usd: 0,
  };

  const run = (state: string) =>
    execute(
      process.execPath,
      [
        '--import',
        import.meta.resolve('tsx'),
        script,
        '--state-dir',
        state,
        '--since',
        '2026-11-10',
      ],
      { env: { ...process.env, HOME: state, TZ: 'UTC' } },
    ).then(({ stdout }) => ({
      stdout,
      rows: stdout.split('\n').map((line) => line.trim().replace(/\s+/g, ' ')),
    }));

  // each row starts with a newline and its `at`, as the wrapper appends it
  const seed = async (state: string, rows: readonly unknown[]) => {
    await mkdir(join(state, 'opencode'), { recursive: true });

    await writeFile(
      join(state, 'opencode', 'usage.jsonl'),
      rows.map((row) => `\n${JSON.stringify(row)}`).join(''),
    );
  };

  // 3,400 millionths of a dollar over 5,500 tokens
  const reference = [
    {
      at: before,
      ...hosted,
      requests: 2,
      uncached: 1000,
      output: 100,
      usd: 0.0004,
    },
    {
      at: inside(9),
      ...hosted,
      requests: 3,
      uncached: 3000,
      read: 1000,
      output: 400,
      usd: 0.003,
    },
  ];

  const left = [
    {
      at: before,
      ...hosted,
      requests: 2,
      uncached: 900,
      missingCosts: 1,
      usd: 0.5,
    },
    {
      at: before,
      ...hosted,
      requests: 1,
      uncached: 900,
      unmeasured: 1,
      usd: 0.5,
    },
    { at: before, ...hosted, requests: 1, uncached: 900 },
    {
      at: before,
      ...hosted,
      model: 'moonshotai/kimi-k3.1-pro',
      requests: 1,
      uncached: 100,
      usd: 0.5,
    },
  ];

  const localRow = {
    ...zeros,
    runtime: 'local',
    model: coder,
  };

  const locals = [
    {
      at: inside(10),
      ...localRow,
      requests: 2,
      uncached: 6000,
      read: 2000,
      output: 600,
      unmeasured: 2,
    },
    { at: inside(11), ...localRow, requests: 1, uncached: 2000, output: 400 },
    { at: inside(12), ...localRow },
    { at: inside(12), ...localRow, model: 'qwen/qwen3.5-4b' },
    { at: before, ...localRow, requests: 1, uncached: 99999, output: 99999 },
  ];

  const priced = await scratch('local-usage-');
  await seed(priced, [...left, ...reference, ...locals]);
  const { stdout, rows } = await run(priced);

  for (const expected of [
    'local qwen/qwen3-coder-next 3 8K 0 2K 1K 0% 20%',
    'local familiar 3 8K 0 2K 1K 0% 20%',
    'qwen/qwen3-coder-next 3 10K 1K 2 1 $0.0068',
    'qwen/qwen3.5-4b 1 0 0 0 1 -',
    'z-ai/glm-5.3-flash <$0.01 0 0 0',
  ])
    assert.ok(rows.includes(expected), stdout);

  assert.equal(
    rows.filter((row) => row.startsWith('qwen/qwen3-coder-next ')).length,
    1,
    stdout,
  );

  assert.ok(
    rows.some((row) => row.includes('($0.62 per million tokens)')),
    stdout,
  );

  const unpriced = await scratch('local-unpriced-');
  await seed(unpriced, [...left, ...locals]);
  const bare = await run(unpriced);

  assert.ok(
    bare.rows.includes('qwen/qwen3-coder-next 3 10K 1K 2 1 -'),
    bare.stdout,
  );

  assert.ok(
    bare.rows.some((row) => row.includes('(no qualifying run)')),
    bare.stdout,
  );
});

test('an unreadable opencode ledger is reported and the other totals still print', async () => {
  const root = await scratch('opencode-unreadable-');
  const state = join(root, 'custom');
  await mkdir(state, { recursive: true });
  await writeFile(join(state, 'opencode'), '');

  await writeFile(
    join(state, 'peer-answer-usage.jsonl'),
    `\n${answer(inside(10), 'claude', 'claude-o', 40)}`,
  );

  const { stdout, stderr } = await execute(
    process.execPath,
    [
      '--import',
      import.meta.resolve('tsx'),
      script,
      '--state-dir',
      state,
      '--since',
      '2026-11-10',
    ],
    { env: { ...process.env, HOME: root, TZ: 'UTC' } },
  );

  assert.match(stderr, /could not read opencode\/usage\.jsonl: ENOTDIR/);
  assert.match(stdout, /claude peer answer +1 +10 +20 +70 +40 /);
});
