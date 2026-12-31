import type { ClaudeUsage } from '../../../src/agents/claude/usage.js';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { writeFileSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as realTimeout } from 'node:timers';
import { test, vi } from 'vitest';
import type {
  Query,
  SDKControlGetUsageResponse,
} from '@anthropic-ai/claude-agent-sdk';
import { createElement } from 'react';
import type {
  AgentEvent,
  AgentSession,
  SessionOptions,
  Usage,
} from '../../../src/agents/types.js';
import { Coordinator } from '../../../src/core/coordinator.js';
import { StateStore } from '../../../src/persistence/store.js';
import { App } from '../../../src/ui/App.js';
import {
  frameWriter,
  jsonLines,
  launcher,
} from '../../fixtures/claude-adapter.js';
import { seededMemory } from '../../fixtures/seeded-memory.js';
import type { ClaudeChild, Control } from '../../fixtures/claude-adapter.js';
import { when } from '../../fixtures/coordinator.js';
import { settle, show } from '../../fixtures/ui.js';
import { eventLog, within } from '../../fixtures/within.js';
import { untimed } from '../../fixtures/limits.js';
import type { RegisterCleanup } from '../../fixtures/cleanup.js';
import { state } from '../../fixtures/claude-background.js';

const timeout = 10_000;
const idle = state('idle');

const firstLimits = [
  { window: '5H', percent: 23.5, resetsAt: 2_000_000_000 },
  { window: '7D', percent: 61, resetsAt: 2_000_086_400 },
];

const nextLimits = [
  { window: '5H', percent: 0, resetsAt: 2_000_003_600 },
  { window: '7D', percent: 72, resetsAt: 2_000_172_800 },
];

function report(next = false): SDKControlGetUsageResponse {
  return {
    session: {
      total_cost_usd: 777,
      total_api_duration_ms: 0,
      total_duration_ms: 0,
      total_lines_added: 999,
      total_lines_removed: 888,
      model_usage: {},
    },
    subscription_type: 'max',
    rate_limits_available: true,
    rate_limits: {
      // native rows are not yet declared by the SDK.
      ...{ limits: [] },
      five_hour: {
        utilization: next ? 0 : 23.5,
        resets_at: next ? '2033-05-18T04:33:20Z' : '2033-05-18T03:33:20Z',
      },
      seven_day: {
        utilization: next ? 72 : 61,
        resets_at: next ? '2033-05-20T03:33:20Z' : '2033-05-19T03:33:20Z',
      },
    },
    behaviors: null,
  };
}

function endpoint(child: ClaudeChild, cwd: string) {
  const barriers = new Set<string>();
  const replies = eventLog<string>();
  const lines = createInterface({ input: child.stdout });

  lines.on('line', (line) => {
    const message = JSON.parse(line) as {
      type: string;
      subtype?: string;
      commands?: { name: string }[];
      response?: { request_id: string };
    };

    if (message.type === 'system' && message.subtype === 'commands_changed')
      for (const command of message.commands ?? []) barriers.add(command.name);

    if (message.type === 'control_response')
      replies.record(message.response!.request_id);
  });

  const emit = frameWriter(cwd, (name) => barriers.has(name), child);

  return {
    child,
    cwd,
    emit,
    async requests(subtype = 'get_usage') {
      return ((await jsonLines(join(cwd, 'wire.jsonl'))) as Control[]).filter(
        (m) => m.type === 'control_request' && m.request.subtype === subtype,
      );
    },
    pending: (previous = '') => child.pending('get_usage', previous),
    async reply(value: unknown = report(), previous = '', error = false) {
      const request = await this.pending(previous);
      assert.equal(request.request.skip_behaviors, true);

      await emit({
        type: 'control_response',
        response: error
          ? {
              subtype: 'error',
              request_id: request.request_id,
              error: 'Account unavailable',
            }
          : {
              subtype: 'success',
              request_id: request.request_id,
              response: value,
            },
      });

      return request.request_id;
    },
    async barrier() {
      const request_id = randomUUID();

      child.stdin.write(
        `${JSON.stringify({ type: 'control_request', request_id, request: { subtype: 'get_context_usage' } })}\n`,
      );

      await replies.received((id) => id === request_id, 'control round trip');
    },
  };
}

type Endpoint = ReturnType<typeof endpoint>;

async function controlled(
  register: RegisterCleanup,
  options: Partial<SessionOptions> = {},
  mode = 'background',
  usageMode = 'background',
  holdMain = false,
) {
  const f = await launcher(mode, usageMode);
  let session: AgentSession | undefined = undefined;

  register(async () => {
    vi.useRealTimers();

    try {
      if (session)
        await within(session.close(), timeout, 'Claude session cleanup');
    } finally {
      for (const child of [
        ...f.children,
        ...f.sideChildren.map((h) => h.child),
      ]) {
        if (child.exitCode !== null || child.signalCode !== null) continue;

        const closed = once(child, 'close');
        child.kill('SIGKILL');
        await closed;
      }
    }
  });

  const { events, record, received } = eventLog<AgentEvent>();

  const {
    events: helpers,
    record: started,
    received: registered,
  } = eventLog<Endpoint>();

  const {
    events: identities,
    record: identified,
    received: identity,
  } = eventLog<number | undefined>();

  const helperAt = async (index = 0) => {
    await registered((helper) => helpers[index] === helper, 'usage helper');

    return helpers[index]!;
  };

  if (holdMain) await writeFile(join(f.cwd, 'hold-usage'), '');

  const prepare = async (pid: number | undefined) => {
    identified(pid);

    if (pid !== undefined) {
      const launched = f.sideChildren.find((entry) => entry.child.pid === pid)!;
      writeFileSync(join(launched.cwd, 'hold-usage'), '');
      started(endpoint(launched.child, launched.cwd));
    }

    await options.onUsageProcess?.(pid);
  };

  session = await f.connect({
    ...options,
    onUsageProcess: prepare,
    onEvent: (event) => {
      record(event);
      options.onEvent?.(event);
    },
  });

  const main = endpoint(f.children[0]!, f.cwd);

  const cleared = () =>
    identity((pid) => pid === undefined, 'usage identity clear');

  const result = () =>
    received(
      (event) =>
        event.type === 'skills' && event.skills[0]?.name === 'result-1',
      'turn result',
    );

  const totals = () =>
    received(
      (event) => event.type === 'usage' && event.usage.lines?.added === 4,
      'main statistics',
    );

  return {
    ...f,
    session,
    main,
    helpers,
    helperAt,
    events,
    received,
    identities,
    cleared,
    result,
    totals,
  };
}

type Fixture = Awaited<ReturnType<typeof controlled>>;

async function initial(f: Fixture) {
  await f.session.initialUsage;
  assert.ok(f.session.usage.account?.limits);
}

async function poll(f: Fixture, index = 0) {
  vi.advanceTimersByTime(60_000);
  const helper = await f.helperAt(index);
  await helper.pending();

  return helper;
}

async function complete(f: Fixture) {
  const turn = f.session.send('complete');
  await f.result();
  await f.main.emit(idle);
  await turn;
}

test('closing Claude uses the same stop budget for a usage helper that ignores SIGTERM', async (t) => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  const f = await controlled(t.onTestFinished, {}, 'background', 'ignore-term');
  await initial(f);
  await f.sideChildren[0]!.child.reached('initialized');
  const helper = await poll(f);
  const started = performance.now();
  const closing = f.session.close({ deadline: started + 3200 });
  await f.main.child.finished;
  await vi.advanceTimersByTimeAsync(2200);
  await closing;
  assert.ok(performance.now() - started < 3200);
  assert.equal(helper.child.signalCode, 'SIGKILL');
  assert.deepEqual(f.identities, [helper.child.pid, undefined]);

  assert.ok(
    f.children[0]!.exitCode !== null || f.children[0]!.signalCode !== null,
  );

  // the connect-time skill reload's process ignores SIGTERM too
  assert.equal(f.sideChildren[0]!.child.signalCode, 'SIGKILL');

  assert.equal(
    f.events.filter(
      (event) =>
        event.type === 'notice' && /did not stop in time/.test(event.text),
    ).length,
    1,
  );

  vi.useRealTimers();
  await within(f.session.close(), 1000, 'repeated close');
});

for (const fails of [false, true]) {
  test(`a usage helper that misses its stop deadline stays registered until close and its identity clear ${fails ? 'fails visibly' : 'succeeds'}`, async (t) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    let failClear = fails;

    const f = await controlled(t.onTestFinished, {
      onUsageProcess: async (pid) => {
        if (pid === undefined && failClear) {
          failClear = false;

          throw new Error('fixture persistence EIO');
        }
      },
    });

    await initial(f);
    const helper = await poll(f);
    await helper.reply();
    const { child } = helper;
    const pid = child.pid!;
    const { promise, resolve } = Promise.withResolvers<() => void>();
    const emit = child.emit;

    // withhold the close observation after the fixture process exits.
    vi.spyOn(child, 'emit').mockImplementation(
      (event: string | symbol, ...args) => {
        if (event !== 'close')
          return Reflect.apply(emit, child, [event, ...args]);

        resolve(() => Reflect.apply(emit, child, [event, ...args]));

        return false;
      },
    );

    child.kill('SIGTERM');
    const observeClose = await promise;

    try {
      await f.main.barrier();
      await vi.advanceTimersByTimeAsync(8000);
      const expected = `Could not stop Claude usage helper (PID ${pid}). Native agent shutdown timed out`;

      assert.equal(
        f.events.filter(
          (event) => event.type === 'notice' && event.text === expected,
        ).length,
        1,
      );

      await vi.advanceTimersByTimeAsync(60_000);
      assert.deepEqual(f.identities, [pid]);
    } finally {
      observeClose();
    }

    await f.cleared();
    assert.equal(f.identities.length, 2);
    const replacement = await poll(f, 1);
    assert.deepEqual(f.identities, [pid, undefined, replacement.child.pid]);

    const diagnostics = f.events.flatMap((event) =>
      event.type === 'notice' && event.text.includes('fixture persistence EIO')
        ? [event.text]
        : [],
    );

    assert.equal(diagnostics.length, Number(fails));

    if (fails) assert.ok(diagnostics[0]!.includes(`PID ${pid}`));
  });
}

for (const state of ['foreground', 'familiar', 'idle'] as const) {
  test(
    `periodic Claude limits refresh during ${state} without a new result or idle event`,
    { timeout },
    async (t) => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const f = await controlled(t.onTestFinished, {}, 'compaction');
      await initial(f);
      let finished = false;

      if (state !== 'idle') {
        void f.session
          .send(state === 'foreground' ? 'wait' : 'background familiar')
          .then(() => {
            finished = true;
          });

        if (state === 'foreground') await f.received((e) => e.type === 'text');
        else {
          await f.result();
          assert.equal(f.session.replied, true);
        }
      }

      const writes = vi.spyOn(f.children[0]!.stdin, 'write');
      vi.advanceTimersByTime(59_999);
      await f.main.barrier();
      assert.equal(f.helpers.length, 0);
      vi.advanceTimersByTime(1);
      const helper = await f.helperAt();
      const first = await helper.reply();
      assert.deepEqual(untimed(f.session.usage.account?.limits), firstLimits);

      assert.ok(
        f.events.some(
          (e) =>
            e.type === 'usage' &&
            e.usage.account?.limits === f.session.usage.account?.limits,
        ),
      );

      vi.advanceTimersByTime(59_999);
      await helper.barrier();
      assert.equal((await helper.requests()).length, 1);
      vi.advanceTimersByTime(1);
      await helper.reply(report(true), first);
      assert.deepEqual(untimed(f.session.usage.account?.limits), nextLimits);
      assert.equal(finished, false);

      assert.equal(
        writes.mock.calls.filter((args) =>
          String(args[0]).includes('"get_usage"'),
        ).length,
        0,
      );

      assert.equal((await helper.requests()).length, 2);
    },
  );
}

test(
  'connect and completion usage serialize before periodic polling starts',
  { timeout },
  async (t) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

    const f = await controlled(
      t.onTestFinished,
      {},
      'background',
      'background',
      true,
    );

    await f.main.pending();
    await complete(f);
    await f.main.barrier();
    assert.equal((await f.main.requests()).length, 1);
    vi.advanceTimersByTime(60_000);
    await f.main.barrier();
    assert.equal(f.helpers.length, 0);
    const id = await f.main.reply();
    await f.main.pending(id);
    await initial(f);
    assert.deepEqual(untimed(f.session.usage.account?.limits), firstLimits);
    await f.main.reply(report(true), id);
    assert.equal((await f.main.requests()).length, 2);
    assert.deepEqual(untimed(f.session.usage.account?.limits), nextLimits);
    const helper = await poll(f);
    await helper.reply();
    assert.equal((await f.main.requests()).length, 2);
  },
);

test(
  "a live account read joins the read in flight, stops waiting after 30 s and otherwise takes the next poll's place",
  { timeout },
  async (t) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

    const f = await controlled(
      t.onTestFinished,
      {},
      'background',
      'background',
      true,
    );

    await f.main.pending();
    let settled = false;

    const joined = f.session.readAccountUsage!().then(() => {
      settled = true;
    });

    await f.main.barrier();
    assert.equal(settled, false);
    vi.advanceTimersByTime(30_000);
    await joined;
    assert.equal((await f.main.requests()).length, 1);
    assert.equal(f.helpers.length, 0);
    await f.main.reply();
    await initial(f);
    vi.advanceTimersByTime(59_000);
    const polled = f.session.readAccountUsage!();
    const helper = await f.helperAt();
    const first = await helper.reply(report(true));
    await polled;
    assert.deepEqual(untimed(f.session.usage.account?.limits), nextLimits);
    vi.advanceTimersByTime(1_000);
    await helper.barrier();
    assert.equal((await helper.requests()).length, 1);
    vi.advanceTimersByTime(59_000);
    await helper.pending(first);
  },
);

test(
  'a live account read can be joined only once the bound gave up on it, and joining starts no read',
  { timeout },
  async (t) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

    const f = await controlled(
      t.onTestFinished,
      {},
      'background',
      'background',
      true,
    );

    await f.main.pending();
    assert.equal(f.session.joinAccountUsage!(), undefined);
    const polled = f.session.readAccountUsage!();
    await f.main.barrier();
    vi.advanceTimersByTime(30_000);
    await polled;
    let settled = false;

    const joined = f.session.joinAccountUsage!()!.then(() => {
      settled = true;
    });

    await f.main.barrier();
    vi.advanceTimersByTime(300_000);
    await f.main.barrier();
    assert.equal(settled, false);
    assert.equal((await f.main.requests()).length, 1);
    await f.main.reply();
    await joined;
    assert.equal(settled, true);
    await initial(f);
    assert.equal(f.session.joinAccountUsage!(), undefined);
    vi.advanceTimersByTime(59_000);
    const next = f.session.readAccountUsage!();
    const helper = await f.helperAt();
    assert.equal(f.session.joinAccountUsage!(), undefined);
    await helper.reply(report(true));
    await next;
  },
);

test(
  'completion requests fresh context before a held helper read and queues one main statistics read',
  { timeout },
  async (t) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const f = await controlled(t.onTestFinished);
    await initial(f);
    const helper = await poll(f);
    await writeFile(join(f.cwd, 'hold-context'), '');
    await complete(f);
    const context = await f.main.child.pending('get_context_usage');

    await f.main.emit({
      type: 'control_response',
      response: {
        subtype: 'success',
        request_id: context.request_id,
        response: { percentage: 82, maxTokens: 900000 },
      },
    });

    assert.equal(f.session.usage.context, 82);
    assert.equal(f.session.usage.contextWindow, 900000);
    assert.equal((await f.main.requests()).length, 1);
    await writeFile(join(f.cwd, 'hold-usage'), '');
    await helper.reply();
    const next = report(true);
    next.session.total_lines_added = 17;
    next.session.total_lines_removed = 3;
    await f.main.reply(next);
    assert.equal((await f.main.requests()).length, 2);
    assert.deepEqual(f.session.usage.lines, { added: 17, removed: 3 });
    assert.deepEqual(untimed(f.session.usage.account?.limits), nextLimits);
  },
);

test(
  'a fresh session publishes no account reading from a first report without rate limits',
  { timeout },
  async (t) => {
    const f = await controlled(
      t.onTestFinished,
      {},
      'background',
      'background',
      true,
    );

    // a call, not the property, so the first assertion doesn't narrow the later read
    const account = () => f.session.usage.account;
    const bad = report();
    bad.rate_limits = null;
    const first = await f.main.reply(bad);
    assert.equal(account(), undefined);

    assert.ok(
      !f.events.some((event) => event.type === 'usage' && event.usage.account),
    );

    await complete(f);
    await f.main.reply(report(), first);
    assert.deepEqual(untimed(account()?.limits), firstLimits);
  },
);

for (const source of ['main', 'helper'] as const) {
  for (const variant of ['rejected', 'malformed', 'null', 'partial'] as const) {
    test(
      `${source} ${variant} account report retains the missing valid windows and later recovers`,
      { timeout },
      async (t) => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

        const f = await controlled(
          t.onTestFinished,
          {},
          'background',
          'background',
          true,
        );

        const clock = vi.spyOn(Date, 'now').mockReturnValue(1_000);
        const mainId = await f.main.reply();
        assert.deepEqual(untimed(f.session.usage.account?.limits), firstLimits);
        const target = source === 'main' ? f.main : await poll(f);
        clock.mockReturnValue(2_000);

        if (source === 'main') await complete(f);

        const bad = report();

        if (variant === 'null') bad.rate_limits = null;

        if (variant === 'partial')
          bad.rate_limits = {
            ...{ limits: [] },
            five_hour: { utilization: 0, resets_at: null },
          };

        const previous = source === 'main' ? mainId : '';

        await target.reply(
          variant === 'malformed'
            ? {
                session: bad.session,
                rate_limits_available: true,
                rate_limits: 'invalid',
              }
            : bad,
          previous,
          variant === 'rejected',
        );

        assert.deepEqual(
          untimed(f.session.usage.account?.limits),
          variant === 'partial'
            ? [{ window: '5H', percent: 0 }, firstLimits[1]]
            : firstLimits,
        );

        // omitted windows keep the conservative native observation time
        assert.deepEqual(
          f.session.usage.account?.limits!.map(({ observedAt }) => observedAt),
          [variant === 'partial' ? -58_000 : -59_000, -59_000],
        );

        clock.mockReturnValue(3_000);
        const helper = f.helpers[0] ?? (await poll(f));

        const last =
          source === 'helper' ? (await helper.pending()).request_id : '';

        if (source === 'helper') vi.advanceTimersByTime(60_000);

        await helper.reply(report(true), last);
        assert.deepEqual(untimed(f.session.usage.account?.limits), nextLimits);

        assert.deepEqual(
          f.session.usage.account?.limits!.map(({ observedAt }) => observedAt),
          [-57_000, -57_000],
        );

        assert.equal(f.helpers.length, 1);
      },
    );
  }
}

test(
  'helper totals and stream messages cannot replace main statistics or identity',
  { timeout },
  async (t) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const f = await controlled(t.onTestFinished, {}, 'compaction');
    await initial(f);
    await f.session.send('hello');
    await f.totals();
    const info = { ...f.session.info };
    const helper = await poll(f);
    const before = f.events.length;

    await helper.emit(
      {
        type: 'system',
        subtype: 'init',
        session_id: 'helper-session',
        model: 'wrong-model',
        permissionMode: 'plan',
        tools: [],
        mcp_servers: [],
        slash_commands: [],
        skills: [],
      },
      { type: 'result', result: 'helper result', total_cost_usd: 333 },
    );

    assert.equal(f.events.length, before);
    await helper.reply(report(true));
    assert.deepEqual(f.session.info, info);
    assert.deepEqual(f.session.usage.lines, { added: 4, removed: 1 });
    assert.equal(f.session.usage.context, 12.5);
    assert.deepEqual(untimed(f.session.usage.account?.limits), nextLimits);

    const args = f.sideChildren.find(
      ({ child }) => child === helper.child,
    )!.args;

    assert.ok(!args.includes('--resume') && !args.includes(info.id));
    assert.ok(args.includes('--strict-mcp-config'));
    assert.ok(args.some((arg) => arg.includes('disableAllHooks')));

    const wire = (await jsonLines(join(helper.cwd, 'wire.jsonl'))) as {
      type: string;
    }[];

    assert.ok(wire.every((frame) => frame.type !== 'user'));
  },
);

test(
  'foreground context, steering and interruption finish before a helper reply',
  { timeout },
  async (t) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const f = await controlled(t.onTestFinished, {}, 'compaction');
    await initial(f);
    const turn = f.session.send('steerable');
    await f.received((event) => event.type === 'text');
    const helper = await poll(f);
    assert.equal(await f.session.contextUsage(), 12.5);
    assert.equal(await f.session.steer('extra context'), true);
    const [, steered] = await f.main.child.inputs(2);
    assert.equal(steered!.message.content, 'extra context');
    await f.session.interrupt();
    assert.equal((await turn).status, 'interrupted');
    assert.equal((await helper.requests()).length, 1);
    assert.deepEqual(f.session.usage.lines, { added: 0, removed: 0 });
  },
);

for (const phase of ['initialization', 'registration'] as const) {
  test(
    `main controls remain usable and close joins delayed helper ${phase}`,
    { timeout },
    async (t) => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const registered = Promise.withResolvers<void>();

      const f = await controlled(
        t.onTestFinished,
        {
          onUsageProcess: async (pid): Promise<void> => {
            if (pid === undefined) return;

            vi.spyOn(f.helpers[0]!.child.stdin, 'write');

            if (phase === 'registration') await registered.promise;
          },
        },
        'background',
        phase === 'initialization' ? 'hang-on-init' : 'background',
      );

      try {
        await initial(f);
        assert.equal(f.helpers.length, 0);
        vi.advanceTimersByTime(60_000);
        const helper = await f.helperAt();
        await helper.child.reached('initialized');
        await helper.barrier();
        assert.equal(await f.session.contextUsage(), 12.5);

        const writes = vi
          .mocked(helper.child.stdin.write)
          .mock.calls.map(([chunk]) => String(chunk))
          .join('');

        assert.match(writes, /"initialize"/);
        assert.doesNotMatch(writes, /"get_usage"/);
        let closed = false;

        const closing = f.session.close().then(() => {
          closed = true;
        });

        await helper.child.finished;

        if (phase === 'registration') assert.equal(closed, false);

        registered.resolve();
        await closing;
        assert.deepEqual(f.identities, [helper.child.pid, undefined]);
        vi.advanceTimersByTime(60_000);
        assert.equal(f.helpers.length, 1);
      } finally {
        registered.resolve();
      }
    },
  );
}

test(
  'registration failure stops pending initialization and releases queued statistics',
  { timeout },
  async (t) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const registered = Promise.withResolvers<void>();
    let starts = 0;

    const f = await controlled(
      t.onTestFinished,
      {
        onUsageProcess: async (pid) => {
          if (pid !== undefined && ++starts === 1) await registered.promise;
        },
      },
      'background',
      'hang-on-init',
    );

    try {
      await initial(f);
      vi.advanceTimersByTime(60_000);
      const helper = await f.helperAt();
      await helper.child.reached('initialized');
      await complete(f);
      await f.main.barrier();
      assert.equal((await f.main.requests()).length, 1);
      const closed = once(helper.child, 'close');
      registered.reject(new Error('Cannot register helper'));
      await closed;
      await f.totals();
      assert.equal(f.session.closed, false);
      vi.advanceTimersByTime(59_999);
      await f.main.barrier();
      assert.equal(f.helpers.length, 1);
      vi.advanceTimersByTime(1);
      await f.helperAt(1);
      assert.equal(f.helpers.length, 2);
      assert.equal(await f.session.contextUsage(), 12.5);
      assert.equal(f.children.length, 1);
    } finally {
      registered.resolve();
    }
  },
);

for (const failure of ['startup', 'registration'] as const) {
  test(
    `helper ${failure} failure retains usage and retries at the next interval`,
    { timeout },
    async (t) => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      let starts = 0;

      const f = await controlled(t.onTestFinished, {
        onUsageProcess: async (pid) => {
          if (pid === undefined || ++starts !== 1) return;

          if (failure === 'registration')
            throw new Error('Cannot register helper');

          process.kill(pid, 'SIGTERM');
        },
      });

      await initial(f);
      const before = structuredClone(f.session.usage);
      const mainPid = f.children[0]!.pid;
      const sessionId = f.session.info.id;
      vi.advanceTimersByTime(60_000);
      const reader = Reflect.get(f.session, 'usageReader') as ClaudeUsage;
      const reading = reader['reading'];
      assert.ok(reading);

      await (
        await f.helperAt()
      ).child.finished;

      // helper cleanup can outlast child exit. the retry is armed when the read finishes.
      await reading.promise;
      await f.main.barrier();
      assert.deepEqual(f.session.usage, before);
      assert.equal(f.session.closed, false);
      vi.advanceTimersByTime(59_999);
      await f.main.barrier();
      assert.equal(f.helpers.length, 1);
      vi.advanceTimersByTime(1);
      await f.helperAt(1);
      assert.equal(f.helpers.length, 2);
      await f.helpers[1]!.reply(report(true));
      assert.deepEqual(untimed(f.session.usage.account?.limits), nextLimits);
      assert.equal(f.children[0]!.pid, mainPid);
      assert.equal(f.session.info.id, sessionId);
    },
  );
}

test(
  'an exited helper is replaced after cleanup without reconnecting the conversation',
  { timeout },
  async (t) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const f = await controlled(t.onTestFinished);
    await initial(f);
    const turn = f.session.send('held before helper exit');
    await f.result();
    const helper = await poll(f);
    await helper.reply();
    const firstPid = helper.child.pid;
    const sessionId = f.session.info.id;
    helper.child.kill('SIGTERM');
    await f.cleared();
    await f.main.emit(idle);
    await turn;
    await f.totals();
    assert.equal(f.helpers.length, 1);
    assert.equal(f.session.closed, false);
    assert.equal(f.session.info.id, sessionId);
    vi.advanceTimersByTime(59_999);
    await f.main.barrier();
    assert.equal(f.helpers.length, 1);
    vi.advanceTimersByTime(1);
    const second = await f.helperAt(1);
    await second.reply(report(true));

    assert.deepEqual(f.identities, [
      firstPid,
      undefined,
      f.helpers[1]!.child.pid,
    ]);

    assert.deepEqual(untimed(f.session.usage.account?.limits), nextLimits);
    assert.equal(f.children.length, 1);
  },
);

for (const reason of [
  'close',
  'idle exit',
  'active exit',
  'unread interruption',
] as const) {
  test(
    `session shutdown joins the usage helper and cancels polling on ${reason}`,
    { timeout },
    async (t) => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const timers: ReturnType<typeof vi.fn<() => void>>[] = [];
      const schedule = setTimeout;

      vi.spyOn(globalThis, 'setTimeout').mockImplementation(
        <Args extends unknown[]>(
          callback: (...args: Args) => void,
          ms?: number,
          ...args: Args
        ) => {
          if (ms !== 60_000) return schedule(callback, ms, ...args);

          const run = vi.fn(() => callback(...args));
          timers.push(run);

          return schedule(run, ms);
        },
      );

      try {
        const childrenClosed: string[] = [];
        const atClosed = Promise.withResolvers<string[]>();

        const f = await controlled(t.onTestFinished, {
          onEvent(event) {
            if (event.type === 'closed') atClosed.resolve([...childrenClosed]);
          },
        });

        await initial(f);
        const helper = await poll(f);
        await helper.reply();
        f.main.child.once('close', () => childrenClosed.push('main'));
        helper.child.once('close', () => childrenClosed.push('helper'));
        let turn: ReturnType<AgentSession['send']> | undefined;

        if (reason === 'active exit' || reason === 'unread interruption') {
          turn = f.session.send('held');
          await f.result();
        }

        const callbacks = timers.map((timer) => timer.mock.calls.length);

        if (reason === 'close') await f.session.close();
        else if (reason === 'unread interruption') {
          assert.equal(await f.session.steer('queued input'), true);
          const [, queued] = await f.main.child.inputs(2);
          assert.equal(queued!.message.content, 'queued input');
          const uuid = queued!.uuid;
          assert.ok(uuid);
          await writeFile(join(f.cwd, 'receipt.json'), JSON.stringify([uuid]));
          await f.session.interrupt();
          assert.deepEqual((await turn!).unread, ['queued input']);
        } else f.children[0]!.kill('SIGTERM');

        const joined =
          reason === 'close' ? childrenClosed : await atClosed.promise;

        assert.ok(joined.includes('helper'));

        // interrupt closes the SDK stream before the main process necessarily exits.
        if (reason === 'unread interruption') await f.main.child.finished;
        else assert.ok(joined.includes('main'));

        assert.equal(f.session.closed, true);
        await f.cleared();

        if (reason === 'active exit')
          assert.equal((await turn!).status, 'failed');

        vi.advanceTimersByTime(60_000);

        assert.deepEqual(
          timers.map((timer) => timer.mock.calls.length),
          callbacks,
        );

        assert.equal(f.helpers.length, 1);
      } finally {
        vi.restoreAllMocks();
      }
    },
  );
}

test('usage shutdown restores the native timer for the following case', () => {
  assert.equal(vi.isFakeTimers(), false);
  assert.equal(setTimeout, realTimeout);
});

test(
  'a successful helper response after close cannot publish or rearm polling',
  { timeout },
  async (t) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const f = await controlled(t.onTestFinished);
    await initial(f);
    const helper = await poll(f);
    await helper.reply();

    const reader = Reflect.get(f.session, 'usageReader') as {
      helper: { query: Query };
    };

    const delayed = Promise.withResolvers<SDKControlGetUsageResponse>();
    const called = Promise.withResolvers<void>();

    const method = vi
      .spyOn(
        reader.helper.query,
        'usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET',
      )
      .mockImplementation(() => {
        called.resolve();

        return delayed.promise;
      });

    vi.advanceTimersByTime(60_000);
    await called.promise;
    await f.session.close();
    const events = f.events.length;
    const usage = structuredClone(f.session.usage);
    const scheduled = vi.spyOn(globalThis, 'setTimeout');

    try {
      delayed.resolve(report(true));
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.ok(!scheduled.mock.calls.some(([, ms]) => ms === 60_000));
    } finally {
      scheduled.mockRestore();
    }

    assert.equal(f.events.length, events);
    assert.deepEqual(f.session.usage, usage);
    vi.advanceTimersByTime(60_000);
    assert.equal(method.mock.calls.length, 1);
    assert.equal(f.helpers.length, 1);
  },
);

test(
  'periodic limits render during familiar work and idle and explicit unavailability clears them',
  { timeout },
  async () => {
    vi.spyOn(Date, 'now').mockImplementation(() => 1_999_996_400_000);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const f = await launcher('background');
    const started = Promise.withResolvers<Endpoint>();
    let session: AgentSession | undefined;

    let reading:
      { matches: (usage: Usage) => boolean; resolve: () => void } | undefined;

    const handled = (sevenDay: number | undefined) => {
      const { promise, resolve } = Promise.withResolvers<void>();

      reading = {
        matches: ({ account }) =>
          !!account &&
          account.limits.find((limit) => limit.window === '7D')?.percent ===
            sevenDay,
        resolve,
      };

      return promise;
    };

    const connect = f.adapter.connect.bind(f.adapter);

    f.adapter.connect = async (options) =>
      (session = await connect({
        ...options,
        onEvent: (event) => {
          options.onEvent?.(event);

          if (event.type === 'usage' && reading?.matches(event.usage))
            reading.resolve();
        },
        onUsageProcess: async (pid) => {
          if (pid !== undefined) {
            const helper = f.sideChildren.find(
              (entry) => entry.child.pid === pid,
            )!;

            writeFileSync(join(helper.cwd, 'hold-usage'), '');
            started.resolve(endpoint(helper.child, helper.cwd));
          }

          await options.onUsageProcess?.(pid);
        },
      }));

    const store = await StateStore.open(join(f.cwd, 'state'));
    const memory = await seededMemory(join(f.cwd, 'state', 'memory.git'));

    const coordinator = new Coordinator(store, memory, [
      { adapter: f.adapter, executable: '/fake/claude' },
    ]);

    let ui: ReturnType<typeof show> | undefined;

    try {
      await coordinator.initialize(f.cwd);
      assert.ok(session);
      await session.initialUsage;
      assert.ok(session.usage.account?.limits);
      ui = show(createElement(App, { coordinator, onExit: () => {} }));
      const main = endpoint(f.children[0]!, f.cwd);

      const rendered = async () => {
        await vi.advanceTimersByTimeAsync(40);
        await settle();

        return ui!.text();
      };

      let finished = false;

      const turn = coordinator.send('hold for refresh').then(() => {
        finished = true;
      });

      await when(
        coordinator,
        () => coordinator.snapshot.skills[0]?.name === 'result-1',
      );

      await main.emit({
        type: 'system',
        subtype: 'task_started',
        task_id: 'helper',
        task_type: 'local_agent',
        description: 'Held familiar',
        tool_use_id: 'helper-tool',
      });

      vi.advanceTimersByTime(60_000);
      const helper = await started.promise;
      const first = handled(61);
      let id = await helper.reply();
      await first;
      assert.match(await rendered(), /5H 24% 1h0m\s+7D 61% 1d1h/);
      vi.advanceTimersByTime(60_000);
      const held = handled(72);
      id = await helper.reply(report(true), id);
      await held;
      assert.match(await rendered(), /5H 0% 2h0m\s+7D 72% 2d1h/);
      assert.equal(coordinator.snapshot.phase, 'running');
      assert.equal(finished, false);
      const conversation = coordinator.snapshot.conversation!.id;

      const recordPath = join(
        f.cwd,
        'state',
        'conversations',
        conversation,
        'state.json',
      );

      const record = JSON.parse(await readFile(recordPath, 'utf8')) as {
        process: { pid: number };
        usageProcess: { pid: number };
      };

      assert.equal(record.process.pid, f.children[0]!.pid);
      assert.equal(record.usageProcess.pid, helper.child.pid);

      await main.emit(
        {
          type: 'system',
          subtype: 'task_notification',
          task_id: 'helper',
          status: 'completed',
          output_file: '',
          summary: 'done',
        },
        idle,
      );

      await turn;

      await when(
        coordinator,
        () =>
          coordinator.snapshot.phase === 'idle' &&
          session?.usage.lines?.added === 4,
      );

      // require a new idle reading before advancing time; the held values are already rendered.
      const idleReport = report(true);
      idleReport.rate_limits!.seven_day!.utilization = 73;
      vi.advanceTimersByTime(60_000);
      const idleLimits = handled(73);
      id = await helper.reply(idleReport, id);
      await idleLimits;
      assert.match(await rendered(), /5H 0% 2h0m\s+7D 73% 2d1h/);
      assert.equal(coordinator.snapshot.phase, 'idle');
      const unavailable = report();
      unavailable.rate_limits_available = false;
      unavailable.rate_limits = null;
      vi.advanceTimersByTime(60_000);
      const cleared = handled(undefined);
      await helper.reply(unavailable, id);
      await cleared;
      assert.doesNotMatch(await rendered(), /5H |7D /);
      assert.deepEqual(session!.usage.account?.limits, []);
      assert.deepEqual(session!.usage.lines, { added: 4, removed: 1 });
    } finally {
      vi.useRealTimers();
      ui?.unmount();
      await coordinator.close();

      for (const child of [
        ...f.children,
        ...f.sideChildren.map((entry) => entry.child),
      ])
        assert.ok(child.exitCode !== null || child.signalCode !== null);
    }
  },
);

test(
  'close stops a helper whose native usage response is still pending',
  { timeout },
  async (t) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const f = await controlled(t.onTestFinished);
    await initial(f);
    const helper = await poll(f);

    const usageEvents = f.events.filter(
      (event) => event.type === 'usage',
    ).length;

    await f.session.close();

    assert.ok(
      helper.child.exitCode !== null || helper.child.signalCode !== null,
    );

    assert.ok(
      f.children[0]!.exitCode !== null || f.children[0]!.signalCode !== null,
    );

    assert.equal(
      f.events.filter((event) => event.type === 'usage').length,
      usageEvents,
    );

    assert.deepEqual(f.identities, [helper.child.pid, undefined]);
    vi.advanceTimersByTime(60_000);
    assert.equal(f.helpers.length, 1);
  },
);

test(
  'helper exit during registration preserves a queued completion refresh',
  { timeout },
  async (t) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const registered = Promise.withResolvers<void>();

    const f = await controlled(t.onTestFinished, {
      onUsageProcess: (pid) =>
        pid === undefined ? Promise.resolve() : registered.promise,
    });

    try {
      await initial(f);
      vi.advanceTimersByTime(60_000);
      const helper = await f.helperAt();
      await helper.barrier();
      await complete(f);
      await f.main.barrier();
      assert.equal((await f.main.requests()).length, 1);
      helper.child.kill('SIGTERM');
      await helper.child.finished;
      registered.resolve();
      await f.totals();
      assert.equal((await f.main.requests()).length, 2);
      assert.equal(f.session.closed, false);
    } finally {
      registered.resolve();
    }
  },
);

test(
  'a failed helper spawn reports no identity and retries without closing the conversation',
  { timeout },
  async (t) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

    const f = await controlled(
      t.onTestFinished,
      {},
      'background',
      'spawn-error',
    );

    await initial(f);
    // the connect-time skill reload is the first side process
    assert.equal(f.sideChildren.length, 1);
    const before = structuredClone(f.session.usage);
    await vi.advanceTimersByTimeAsync(60_000);
    await f.sideChildren[1]!.child.finished;
    assert.notEqual(f.sideChildren[1]!.child.exitCode, null);
    await f.main.barrier();
    assert.deepEqual(f.identities, []);
    assert.deepEqual(f.session.usage, before);
    assert.equal(f.session.closed, false);
    vi.advanceTimersByTime(59_999);
    await f.main.barrier();
    assert.equal(f.sideChildren.length, 2);
    await vi.advanceTimersByTimeAsync(1);
    assert.equal(f.sideChildren.length, 3);
    await f.session.close();
    assert.deepEqual(f.identities, []);
  },
);
