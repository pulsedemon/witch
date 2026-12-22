import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setImmediate as tick } from 'node:timers/promises';
import { test, vi } from 'vitest';
import type { Query } from '@anthropic-ai/claude-agent-sdk';
import { ClaudeModes } from '../../../src/agents/claude/permission-mode.js';
import type {
  AgentEvent,
  SessionInfo,
  SessionOptions,
} from '../../../src/agents/types.js';
import { writeJson } from '../../../src/persistence/json.js';
import { jsonLines, launcher } from '../../fixtures/claude-adapter.js';
import { hookDriver } from '../../fixtures/claude-hooks.js';
import { writeMarker } from '../../fixtures/codex-markers.js';
import { eventLog } from '../../fixtures/within.js';

/** `script` is the fixture's `permissions.json`; only the `background` mode sends a test's frames, and only the default one answers a prompt. */
async function launched(script: Record<string, unknown> = {}, mode?: string) {
  const f = await launcher(mode);
  await writeJson(join(f.cwd, 'permissions.json'), script);
  const log = eventLog<AgentEvent>();

  const connect = (options: Partial<SessionOptions> = { autoReview: true }) =>
    f.connect({ ...options, onEvent: log.record });

  /** the modes Witch asked the fixture for, in order. */
  const asked = () => jsonLines(join(f.cwd, 'modes.jsonl'));

  return { ...f, ...log, connect, asked };
}

/** a session that answers prompts. */
async function prompted(script: Record<string, unknown> = {}) {
  const f = await launched(script);
  const session = await f.connect();

  return { ...f, session, state: () => session.info.permissions };
}

async function open(
  script: Record<string, unknown> = {},
  options?: Partial<SessionOptions>,
) {
  const f = await launched(script, 'background');
  const session = await f.connect(options);

  const { emit } = await hookDriver(f.cwd, f.children[0]!, (name) =>
    f.events.some(
      (event) =>
        event.type === 'skills' &&
        event.skills.some((skill) => skill.name === name),
    ),
  );

  const status = (permissionMode: string) =>
    emit({
      type: 'system',
      subtype: 'status',
      status: null,
      permissionMode,
    });

  return { ...f, session, emit, status, state: () => session.info.permissions };
}

for (const initial of ['default', 'acceptEdits'])
  test(`a Claude session that starts in ${initial} is moved to auto, which the reply confirms`, async () => {
    const f = await open({ initial, changes: [{ silent: true }] });

    try {
      assert.deepEqual(await f.asked(), ['auto']);
      assert.equal(f.session.info.permissionMode, 'auto');

      assert.deepEqual(f.state(), {
        inForce: true,
        access: [
          "Claude's reviewer decides which edits and commands run without asking.",
        ],
        reviewer:
          'Claude reviews requests. Its rules and safety checks can still ask you.',
        restrictions: [],
      });
    } finally {
      await f.session.close();
    }
  });

test('a reply that names no mode is confirmed by the status message that follows it', async () => {
  const f = await open({ changes: [{ empty: true }] });

  try {
    assert.deepEqual(await f.asked(), ['auto']);
    assert.equal(f.state()!.inForce, true);
    assert.equal(f.session.info.permissionMode, 'auto');
  } finally {
    await f.session.close();
  }
});

test('status messages ahead of a reply that names no mode are read in order, and the last one stands', async () => {
  const f = await open({
    changes: [{ before: ['auto', 'plan'], empty: true, silent: true }],
  });

  try {
    assert.deepEqual(await f.asked(), ['auto']);
    assert.equal(f.session.info.permissionMode, 'plan');
    assert.equal(f.state()!.inForce, false);

    assert.deepEqual(f.state()!.restrictions, [
      'Claude answered the request for auto mode with plan.',
    ]);
  } finally {
    await f.session.close();
  }
});

test("a status message ahead of a reply that names a mode gives way to the reply's own", async () => {
  const f = await open({ changes: [{ before: ['plan'], silent: true }] });

  try {
    assert.equal(f.session.info.permissionMode, 'auto');
    assert.equal(f.state()!.inForce, true);
  } finally {
    await f.session.close();
  }
});

test('a Claude session that starts in auto is under automatic review with no request', async () => {
  const f = await open({ initial: 'auto' });

  try {
    assert.deepEqual(await f.asked(), []);
    assert.equal(f.state()!.inForce, true);
    assert.equal(f.session.info.permissionMode, 'auto');
  } finally {
    await f.session.close();
  }
});

for (const initial of ['plan', 'dontAsk', 'bypassPermissions'])
  test(`a Claude session the user configured for ${initial} keeps it, and says so`, async () => {
    const f = await open({ initial });

    try {
      assert.deepEqual(await f.asked(), []);
      assert.equal(f.state()!.inForce, false);
      assert.equal(f.session.info.permissionMode, initial);

      assert.deepEqual(f.state()!.restrictions, [
        `Witch leaves Claude's native ${initial} mode unchanged.`,
      ]);

      // leaving that mode later, as a finished plan does, is the user's session moving on, not a new connect
      await f.status('default');
      assert.deepEqual(await f.asked(), []);
      assert.equal(f.session.info.permissionMode, 'default');
      assert.equal(f.state()!.reviewer, 'You review requests.');

      // the reason named the mode the session left
      assert.deepEqual(f.state()!.restrictions, [
        'Claude reported default mode.',
      ]);
    } finally {
      await f.session.close();
    }
  });

for (const [name, change, reason] of [
  [
    'refuses auto',
    { error: 'auto mode is not available' },
    'Claude rejected auto mode (auto mode is not available).',
  ],
  [
    'answers with another mode',
    { mode: 'default' },
    'Claude answered the request for auto mode with default.',
  ],
] as const)
  test(`a Claude session that ${name} keeps its native mode, says why and still runs turns`, async () => {
    const f = await prompted({ changes: [change] });

    try {
      assert.deepEqual(await f.asked(), ['auto']);
      assert.equal(f.state()!.inForce, false);
      assert.deepEqual(f.state()!.restrictions, [reason]);
      assert.equal(f.state()!.reviewer, 'You review requests.');
      const result = await f.session.send('hello');
      assert.equal(result.status, 'completed');
      // asked once per connect, never again
      assert.deepEqual(await f.asked(), ['auto']);
    } finally {
      await f.session.close();
    }
  });

test('a Claude session that never answers the mode change connects after the deadline without automatic review', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

  try {
    const f = await launched({ changes: [{ mute: true }] });
    const connecting = f.connect();

    while (!f.children.length) await tick();

    await f.children[0]!.reached('mode-1');
    await vi.advanceTimersByTimeAsync(9_999);
    assert.ok(!f.events.some((event) => event.type === 'info'));
    await vi.advanceTimersByTimeAsync(1);
    vi.useRealTimers();
    const session = await connecting;

    try {
      assert.equal(session.info.permissions!.inForce, false);

      assert.deepEqual(session.info.permissions!.restrictions, [
        'Claude did not confirm auto mode.',
      ]);

      assert.equal((await session.send('hello')).status, 'completed');
    } finally {
      await session.close();
    }
  } finally {
    vi.useRealTimers();
  }
});

test('a mode change Claude confirms only after the deadline is reported when its reply arrives', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

  try {
    // the reply alone names the mode: no status message follows it
    const f = await launched({ changes: [{ held: true, silent: true }] });
    const connecting = f.connect();

    while (!f.children.length) await tick();

    await f.children[0]!.reached('mode-1');
    await vi.advanceTimersByTimeAsync(10_000);
    vi.useRealTimers();
    const session = await connecting;

    try {
      assert.deepEqual(session.info.permissions!.restrictions, [
        'Claude did not confirm auto mode.',
      ]);

      await writeMarker(f.cwd, 'release-mode');

      await f.received(
        (event) => event.type === 'info' && !!event.info.permissions?.inForce,
        'the late confirmation',
      );

      assert.equal(session.info.permissionMode, 'auto');
      assert.deepEqual(session.info.permissions!.restrictions, []);
    } finally {
      await session.close();
    }
  } finally {
    vi.useRealTimers();
  }
});

test('a reply that names no mode just before the deadline does not hold the connect past it', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

  try {
    const reply = Promise.withResolvers<{ mode?: string }>();

    const query = {
      setPermissionMode: () => reply.promise,
    } as unknown as Query;

    const restrictions: (string[] | undefined)[] = [];

    const modes = new ClaudeModes(
      { autoReview: true } as SessionOptions,
      () => query,
      () => '',
      ({ permissions }) => restrictions.push(permissions?.restrictions),
    );

    let connected = false;

    const initialized = modes
      .initialize({ current_permission_mode: 'default' })
      .then(() => {
        connected = true;
      });

    await vi.advanceTimersByTimeAsync(9_999);
    reply.resolve({});
    await vi.advanceTimersByTimeAsync(0);
    // the reply named no mode, so a status message still has until the deadline to name one
    assert.equal(connected, false);
    await vi.advanceTimersByTimeAsync(1);
    assert.equal(connected, true);
    await initialized;

    assert.deepEqual(restrictions.at(-1), [
      'Claude did not confirm auto mode.',
    ]);
  } finally {
    vi.useRealTimers();
  }
});

test('the first mode Claude names is considered once, whenever it arrives around an initialize response that names none', async () => {
  for (let ticks = 0; ticks < 12; ticks++) {
    const asked: string[] = [];

    const query = {
      setPermissionMode: async (mode: string) => {
        asked.push(mode);

        return { mode };
      },
    } as unknown as Query;

    const modes = new ClaudeModes(
      { autoReview: true } as SessionOptions,
      () => query,
      () => '',
      () => {},
    );

    const initialized = modes.initialize({});

    for (let waited = 0; waited < ticks; waited++) await Promise.resolve();

    modes.status('default');
    await initialized;
    // a later frame that names the same mode changes nothing, so the first one has to have been considered
    modes.status('default');
    await tick();
    assert.deepEqual(asked, ['auto'], `named after ${ticks} microtasks`);
  }
});

test('a mode Claude first names after the connect shows at once, ahead of the outcome of the request for auto', async () => {
  const reply = Promise.withResolvers<{ mode: string }>();

  const query = {
    setPermissionMode: () => reply.promise,
  } as unknown as Query;

  const published: Partial<SessionInfo>[] = [];

  const modes = new ClaudeModes(
    { autoReview: true } as SessionOptions,
    () => query,
    () => '',
    (info) => published.push(info),
  );

  await modes.initialize({});

  assert.deepEqual(published.at(-1)!.permissions!.access, [
    'Access is unknown.',
  ]);

  modes.status('acceptEdits');
  // nothing awaited: Claude's own report is on the page while the request is out
  assert.equal(published.at(-1)!.permissionMode, 'acceptEdits');

  assert.deepEqual(published.at(-1)!.permissions!.access, [
    'Edits in the working directories run without asking.',
    'Commands ask unless a rule allows them.',
  ]);

  reply.resolve({ mode: 'auto' });
  await tick();
  assert.equal(published.at(-1)!.permissionMode, 'auto');
  assert.equal(published.at(-1)!.permissions!.inForce, true);
});

test('a later status message changes the report in both directions', async () => {
  const f = await open();

  try {
    assert.equal(f.state()!.inForce, true);
    await f.status('default');
    assert.equal(f.state()!.inForce, false);
    assert.equal(f.session.info.permissionMode, 'default');

    assert.deepEqual(f.state()!.restrictions, [
      'Claude reported default mode.',
    ]);

    await f.status('auto');
    assert.equal(f.state()!.inForce, true);
    assert.deepEqual(f.state()!.restrictions, []);
    // the report follows Claude; Witch asks once per connect
    assert.deepEqual(await f.asked(), ['auto']);
  } finally {
    await f.session.close();
  }
});

test("a turn's init frame that names another mode changes the report with no status message", async () => {
  const f = await prompted({ init: 'default' });

  try {
    assert.equal(f.state()!.inForce, true);
    assert.equal((await f.session.send('hello')).status, 'completed');
    assert.equal(f.session.info.permissionMode, 'default');
    assert.equal(f.state()!.inForce, false);

    assert.deepEqual(f.state()!.restrictions, [
      'Claude reported default mode.',
    ]);
  } finally {
    await f.session.close();
  }
});

test('a session whose mode Claude first names in a turn is asked for auto then', async () => {
  const f = await prompted({ unreported: true });

  try {
    assert.deepEqual(await f.asked(), []);
    assert.equal(f.state()!.inForce, false);

    assert.deepEqual(f.state()!.restrictions, [
      'Claude did not report its permission mode.',
    ]);

    assert.equal((await f.session.send('hello')).status, 'completed');

    await f.received(
      (event) => event.type === 'info' && !!event.info.permissions?.inForce,
      'automatic review',
    );

    assert.deepEqual(await f.asked(), ['auto']);
    assert.equal(f.session.info.permissionMode, 'auto');
  } finally {
    await f.session.close();
  }
});

test('a Claude session without the option asks for nothing and reports only the mode Claude names', async () => {
  const f = await open({}, {});

  try {
    assert.deepEqual(await f.asked(), []);
    assert.equal(f.state(), undefined);
    await f.status('acceptEdits');
    assert.equal(f.session.info.permissionMode, 'acceptEdits');
    assert.equal(f.state(), undefined);
    assert.deepEqual(await f.asked(), []);
  } finally {
    await f.session.close();
  }
});

test('a Claude answer opened with the option asks for no mode and names no person for unchecked calls', async () => {
  const f = await launched();

  const session = await f.connect({
    autoReview: true,
    answer: {
      outputSchema: { type: 'object' },
      requestFile: join(f.cwd, 'request.json'),
    },
  });

  try {
    assert.deepEqual(await f.asked(), []);
    assert.equal(session.info.permissions, undefined);

    const initialize = JSON.parse(
      await readFile(join(f.cwd, 'initialize.json'), 'utf8'),
    ) as { askWhenAutoModeCannotCheck?: boolean };

    assert.ok(!initialize.askWhenAutoModeCannotCheck);
  } finally {
    await session.close();
  }
});

test('only an owned session under automatic review tells Claude a person answers unchecked calls', async () => {
  const initialize = async (options?: Partial<SessionOptions>) => {
    const f = await open({}, options);

    try {
      return JSON.parse(
        await readFile(join(f.cwd, 'initialize.json'), 'utf8'),
      ) as { askWhenAutoModeCannotCheck?: boolean };
    } finally {
      await f.session.close();
    }
  };

  assert.equal((await initialize()).askWhenAutoModeCannotCheck, true);
  assert.ok(!(await initialize({})).askWhenAutoModeCannotCheck);
});

for (const [name, fields, declineFirst, unchecked] of [
  ['an ordinary request', {}, undefined, false],
  [
    'a request Claude marks decline-first',
    { default_to_no: true },
    true,
    false,
  ],
  [
    'a request for a call auto mode could not check',
    { auto_mode_unchecked: true },
    true,
    true,
  ],
] as const)
  test(`${name} ${declineFirst ? 'opens on Decline' : 'opens on Allow'}${unchecked ? ' and says the check did not run' : ''}`, async () => {
    const f = await open();

    try {
      // Claude sends nothing more until the request is answered, so the frames' barrier follows the response
      const emitted = f.emit({
        type: 'control_request',
        request_id: 'ask',
        request: {
          subtype: 'can_use_tool',
          tool_name: 'Bash',
          input: { command: 'true' },
          tool_use_id: 'ask',
          ...fields,
        },
      });

      await f.received((event) => event.type === 'request', 'request');
      const { request } = f.events.find((event) => event.type === 'request')!;
      assert.equal(request.declineFirst, declineFirst);

      assert.equal(
        request.warning,
        unchecked
          ? "Claude's auto mode check did not run for this call."
          : undefined,
      );

      assert.equal(request.detail, '{\n  "command": "true"\n}');
      f.session.respond(request.id, { decision: 'decline' });
      await emitted;
    } finally {
      await f.session.close();
    }
  });
