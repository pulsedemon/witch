import assert from 'node:assert/strict';
import { test, vi } from 'vitest';
import { CodexSession } from '../../../src/agents/codex/adapter.js';
import type { RpcMessage } from '../../../src/agents/codex/json-rpc.js';
import { close, fixture } from '../../fixtures/codex-adapter.js';
import { scratch } from '../../fixtures/scratch.js';
import { eventLog, unlessAborted } from '../../fixtures/within.js';

const automatic = {
  permissions: ':workspace',
  approvalPolicy: 'on-request',
  approvalsReviewer: 'auto_review',
};

const discovery = [
  'config/read',
  'permissionProfile/list',
  'configRequirements/read',
];

/** the report of a thread opened without overrides by a fixture that scripts no native settings. */
const incomplete = 'Codex did not report complete permission settings.';

/** how the page gives the reasons an open carried none of Witch's settings. */
const leftOut = (reason: string) =>
  `Witch's settings were left out when the thread opened: ${reason}`;

/** switching to the unlisted model-b changes the window from known to unknown, forcing a reload. */
const reloading = {
  model: 'model-a',
  automaticCompaction: true,
  configuration: { model_context_window: 1_000_000 },
  contextCatalog: async () => ({
    models: [
      {
        slug: 'model-a',
        context_window: 500_000,
        max_context_window: 1_000_000,
        effective_context_window_percent: 100,
      },
    ],
  }),
} as const;

async function open(options: Parameters<typeof fixture>[1] = {}) {
  const sent = eventLog<RpcMessage>();

  const f = await fixture(undefined, {
    autoReview: true,
    ...options,
    onClient: sent.record,
  });

  const requests = (method: string) =>
    sent.events
      .filter((message) => message.method === method)
      .map((message) => message.params as Record<string, unknown>);

  return { ...f, sent, requests, state: () => f.session.info.permissions };
}

/** the permission fields of an open or settings request. */
const asked = (params: Record<string, unknown> | undefined) =>
  Object.fromEntries(
    Object.entries(params ?? {}).filter(([key]) =>
      ['permissions', 'approvalPolicy', 'approvalsReviewer'].includes(key),
    ),
  );

for (const resumed of [false, true])
  test(`Codex asks for automatic review on ${resumed ? 'resume' : 'start'} and reports what the thread has`, async () => {
    const extra = await scratch('extra-');
    // Witch's own TMPDIR, set apart from /tmp: an unset one falls back to /tmp, which Codex does list
    const own = await scratch('own-tmpdir-');
    vi.stubEnv('TMPDIR', own);

    const f = await open({
      resume: resumed ? 'native-thread' : undefined,
      permissionScript: { roots: [extra] },
    }).finally(() => vi.unstubAllEnvs());

    try {
      const method = resumed ? 'thread/resume' : 'thread/start';
      const methods = f.sent.events.map((message) => message.method);

      for (const read of discovery)
        assert.ok(
          methods.includes(read) &&
            methods.indexOf(read) < methods.indexOf(method),
          `${read} was not sent before ${method}`,
        );

      assert.deepEqual(f.requests(method).map(asked), [automatic]);
      const state = f.state()!;
      assert.equal(state.inForce, true);
      assert.deepEqual(state.restrictions, []);
      assert.match(state.reviewer!, /^Codex reviews requests/);
      assert.ok(state.roots!.includes(f.cwd));
      assert.ok(state.roots!.includes(extra));
      assert.ok(state.roots!.includes('/tmp'));

      // Codex resolves TMPDIR in its own process, so the directory Witch's own names is not listed on its behalf
      assert.ok(
        state.roots!.includes("the temporary directory Codex's TMPDIR names"),
      );

      assert.ok(!state.roots!.includes(own));
      assert.equal(f.session.info.permissionProfile, ':workspace');
    } finally {
      await close(f.session, f.cwd);
    }
  });

for (const [name, options, reason] of [
  [
    'a configured approval policy',
    { configuration: { approval_policy: 'never' } },
    'Codex keeps its configured approval policy (never).',
  ],
  [
    'a configured sandbox mode',
    { configuration: { sandbox_mode: 'read-only' } },
    'Codex keeps its configured sandbox mode (read-only).',
  ],
  [
    'a configured built-in profile',
    { configuration: { default_permissions: ':read-only' } },
    'Codex keeps its configured permission profile (:read-only).',
  ],
  [
    'a configured named profile',
    { configuration: { default_permissions: 'mine' } },
    'Codex keeps its configured permission profile (mine).',
  ],
  [
    'custom workspace sandbox settings',
    { configuration: { sandbox_workspace_write: { network_access: true } } },
    'Codex keeps its custom workspace sandbox settings.',
  ],
  [
    'a profile list without :workspace',
    { permissionScript: { profiles: [{ id: ':read-only', allowed: true }] } },
    'Codex did not list :workspace as an allowed profile.',
  ],
  [
    'a disallowed :workspace profile',
    { permissionScript: { profiles: [{ id: ':workspace', allowed: false }] } },
    'Codex did not list :workspace as an allowed profile.',
  ],
  [
    'managed requirements without the reviewer',
    {
      permissionScript: {
        requirements: { allowedApprovalsReviewers: ['user'] },
      },
    },
    'Managed requirements forbid the auto_review reviewer.',
  ],
  [
    'managed requirements without on-request approval',
    {
      permissionScript: {
        requirements: { allowedApprovalPolicies: ['never'] },
      },
    },
    'Managed requirements forbid on-request approval.',
  ],
  [
    'managed requirements without the workspace sandbox',
    {
      permissionScript: {
        requirements: { allowedSandboxModes: ['read-only'] },
      },
    },
    'Managed requirements forbid the workspace-write sandbox.',
  ],
  [
    'managed requirements without the profile',
    {
      permissionScript: {
        requirements: { allowedPermissionProfiles: { ':read-only': true } },
      },
    },
    'Managed requirements do not allow the :workspace profile.',
  ],
] as const)
  test(`Codex keeps its native settings under ${name} and says why`, async () => {
    const f = await open(options);

    try {
      assert.deepEqual(f.requests('thread/start').map(asked), [{}]);
      assert.equal(f.state()!.inForce, false);
      assert.deepEqual(f.state()!.restrictions, [incomplete, leftOut(reason)]);
    } finally {
      await close(f.session, f.cwd);
    }
  });

test('a configured workspace-write sandbox with on-request approval still gets automatic review', async () => {
  const f = await open({
    configuration: {
      sandbox_mode: 'workspace-write',
      approval_policy: 'on-request',
      default_permissions: ':workspace',
      approvals_reviewer: 'user',
    },
  });

  try {
    assert.deepEqual(f.requests('thread/start').map(asked), [automatic]);
    assert.equal(f.state()!.inForce, true);
  } finally {
    await close(f.session, f.cwd);
  }
});

test("a thread Witch asked nothing of is under automatic review when Codex's own settings have it", async () => {
  const f = await open({
    permissionScript: {
      profiles: [],
      native: {
        ...automatic,
        permissions: undefined,
        activePermissionProfile: { id: ':workspace' },
        sandbox: { type: 'workspaceWrite', writableRoots: [] },
      },
    },
  });

  try {
    assert.deepEqual(f.requests('thread/start').map(asked), [{}]);
    const state = f.state()!;
    // the reviewer line and the verdict come from the same report
    assert.equal(state.inForce, true);
    assert.match(state.reviewer!, /^Codex reviews requests/);
    assert.deepEqual(state.restrictions, []);
    assert.equal(f.session.info.permissionMode, 'on-request / auto_review');
  } finally {
    await close(f.session, f.cwd);
  }
});

test('a thread under automatic review by its own settings that later leaves it shows how it differs now, beside why Witch sent nothing', async () => {
  const native = {
    ...automatic,
    permissions: undefined,
    activePermissionProfile: { id: ':workspace' },
    sandbox: { type: 'workspaceWrite', writableRoots: [] },
  };

  const f = await open({
    mode: 'brews',
    permissionScript: { profiles: [], native },
  });

  try {
    assert.equal(f.state()!.inForce, true);
    assert.deepEqual(f.state()!.restrictions, []);

    await f.emit({
      method: 'thread/settings/updated',
      params: {
        threadId: 'native-thread',
        threadSettings: {
          model: 'model-a',
          effort: 'low',
          ...native,
          sandbox: undefined,
          sandboxPolicy: native.sandbox,
          approvalsReviewer: 'user',
        },
      },
    });

    assert.equal(f.state()!.inForce, false);

    assert.deepEqual(f.state()!.restrictions, [
      'Codex reported a different approvals reviewer.',
      leftOut('Codex did not list :workspace as an allowed profile.'),
    ]);
  } finally {
    await close(f.session, f.cwd);
  }
});

test('a directory Witch asked for is listed as writable only when Codex reports it', async () => {
  const requested = ['/shared/global', '/shared/project'];
  const f = await open({ permissionScript: { unreportedRoots: true } });

  try {
    const state = f.state()!;
    assert.equal(state.inForce, true);
    assert.ok(state.roots!.includes(f.cwd));

    for (const directory of requested)
      assert.ok(!state.roots!.includes(directory), `${directory} is listed`);

    assert.deepEqual(state.restrictions, [
      `Codex did not report these requested directories as writable: ${requested.join(', ')}.`,
    ]);
  } finally {
    await close(f.session, f.cwd);
  }

  const reporting = await open();

  try {
    for (const directory of requested)
      assert.ok(reporting.state()!.roots!.includes(directory));

    assert.deepEqual(reporting.state()!.restrictions, []);
  } finally {
    await close(reporting.session, reporting.cwd);
  }
});

test('Witch excludes directories reported solely as workspace roots under a custom profile', async () => {
  const f = await open({
    permissionScript: {
      mismatch: {
        activePermissionProfile: { id: 'mine' },
        sandbox: { type: 'workspaceWrite', writableRoots: ['/explicit'] },
      },
    },
  });

  try {
    const { roots, restrictions } = f.state()!;
    // Codex reports the thread directory and the sandbox's /explicit root independently of the workspace roots.
    assert.ok(roots!.includes(f.cwd));
    assert.ok(roots!.includes('/explicit'));

    // `mine` need not grant access to the workspace roots
    for (const directory of ['/shared/global', '/shared/project'])
      assert.ok(!roots!.includes(directory), `${directory} is listed`);

    assert.deepEqual(restrictions, [
      'Codex reported a different permission profile.',
      'Codex did not report these requested directories as writable: /shared/global, /shared/project.',
    ]);
  } finally {
    await close(f.session, f.cwd);
  }
});

test('an external sandbox that enables the network says so', async () => {
  const f = await open({ mode: 'brews' });
  const note = 'The native sandbox allows network access.';

  const settings = (networkAccess: string) =>
    f.emit({
      method: 'thread/settings/updated',
      params: {
        threadId: 'native-thread',
        threadSettings: {
          model: 'model-a',
          effort: 'low',
          ...automatic,
          activePermissionProfile: { id: ':workspace' },
          sandboxPolicy: { type: 'externalSandbox', networkAccess },
        },
      },
    });

  try {
    await settings('enabled');
    assert.ok(f.state()!.restrictions.includes(note));
    await settings('restricted');
    assert.ok(!f.state()!.restrictions.includes(note));
  } finally {
    await close(f.session, f.cwd);
  }
});

test('an unanswered config/read for automatic compaction stops the open before thread/start', async ({
  signal,
}) => {
  const sent = eventLog<RpcMessage>();
  const stop = new AbortController();
  const closing = vi.spyOn(CodexSession.prototype, 'close');
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

  try {
    const opening = fixture(undefined, {
      ...reloading,
      permissionScript: { mute: ['config/read'] },
      onClient: sent.record,
      signal: stop.signal,
    });

    void opening.catch(() => {});
    await sent.received((message) => message.method === 'config/read', signal);
    await vi.advanceTimersByTimeAsync(9_999);
    assert.equal(closing.mock.calls.length, 0);
    vi.advanceTimersByTime(1);
    vi.useRealTimers();

    await assert.rejects(
      unlessAborted(opening, signal),
      /Codex config\/read timed out/,
    );

    assert.equal(closing.mock.calls.length, 1);

    assert.ok(
      !sent.events.some((message) => message.method === 'thread/start'),
    );
  } finally {
    vi.useRealTimers();
    closing.mockRestore();
    stop.abort();
  }
});

for (const [method, reason] of [
  ['config/read', 'Witch could not read the Codex configuration.'],
  [
    'permissionProfile/list',
    'Codex did not list :workspace as an allowed profile.',
  ],
  [
    'configRequirements/read',
    'Witch could not verify Codex managed requirements.',
  ],
] as const)
  test(`an unanswered ${method} ends as a reason after its deadline instead of holding the connect`, async ({
    signal,
  }) => {
    const stop = new AbortController();
    const sent = eventLog<RpcMessage>();
    const replies = eventLog<RpcMessage>();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

    const opening = fixture(undefined, {
      autoReview: true,
      permissionScript: { mute: [method] },
      onClient: sent.record,
      onServer: replies.record,
      signal: stop.signal,
    });

    const finished = opening.catch(() => {});

    try {
      // the other two reads are answered before the clock moves, so only this one is still open at its deadline
      for (const read of discovery.filter((name) => name !== method)) {
        await sent.received((m) => m.method === read, signal);
        const { id } = sent.events.find((m) => m.method === read)!;
        await replies.received((m) => m.id === id, signal);
      }

      await sent.received((message) => message.method === method, signal);
      await vi.advanceTimersByTimeAsync(9_999);
      assert.ok(!sent.events.some((m) => m.method === 'thread/start'));
      await vi.advanceTimersByTimeAsync(1);
      vi.useRealTimers();
      const f = await unlessAborted(opening, signal);

      try {
        const [start] = sent.events.filter((m) => m.method === 'thread/start');
        assert.deepEqual(asked(start!.params as Record<string, unknown>), {});

        assert.deepEqual(f.session.info.permissions!.restrictions, [
          incomplete,
          leftOut(reason),
        ]);

        assert.equal(f.session.info.permissions!.inForce, false);
      } finally {
        await close(f.session, f.cwd);
      }
    } finally {
      vi.useRealTimers();
      stop.abort();
      await finished;
    }
  });

test('an open Codex refuses with the overrides is retried once without them', async () => {
  const f = await open({ permissionScript: { refuse: true } });

  try {
    assert.deepEqual(f.requests('thread/start').map(asked), [automatic, {}]);
    assert.equal(f.state()!.inForce, false);

    assert.deepEqual(f.state()!.restrictions, [
      incomplete,
      leftOut('Codex rejected the requested permission settings.'),
    ]);

    assert.equal(f.session.info.id, 'native-thread');
  } finally {
    await close(f.session, f.cwd);
  }
});

test('a thread that reports other settings than it was asked for is not under automatic review', async () => {
  const f = await open({
    permissionScript: { mismatch: { approvalsReviewer: 'user' } },
  });

  try {
    assert.equal(f.state()!.inForce, false);
    assert.equal(f.state()!.reviewer, 'You review requests.');

    assert.deepEqual(f.state()!.restrictions, [
      'Codex reported a different approvals reviewer.',
    ]);
  } finally {
    await close(f.session, f.cwd);
  }
});

for (const [name, options] of [
  ['without the option', { autoReview: undefined }],
  ['that is lean', { lean: true }],
  ['that reviews', { reviewControlDirectory: '/review/control' }],
] as const)
  test(`a Codex session ${name} skips automatic review discovery and overrides and reports no permission state`, async () => {
    const f = await open(options);

    try {
      const methods = f.sent.events.map((message) => message.method);

      for (const read of discovery.slice(1))
        assert.ok(!methods.includes(read), `${read} was sent`);

      const [start] = f.requests('thread/start');
      assert.equal(start!.approvalsReviewer, undefined);
      assert.equal(f.state(), undefined);
    } finally {
      await close(f.session, f.cwd);
    }
  });

test('a context-window reload asks for automatic review again, and a model change sends no permission field', async () => {
  const f = await open({ ...reloading, resume: 'native-thread' });

  try {
    await f.session.selectModel('model-b');
    assert.deepEqual(f.requests('thread/settings/update').map(asked), [{}]);

    assert.deepEqual(f.requests('thread/resume').map(asked), [
      automatic,
      automatic,
    ]);

    assert.equal(f.state()!.inForce, true);
  } finally {
    await close(f.session, f.cwd);
  }
});

for (const reload of [false, true])
  test(`a settings notification in the same write as ${reload ? "a reload's new thread" : 'the first open'} is read after the reply, and wins`, async () => {
    const f = await open({
      ...(reload && reloading),
      permissionScript: {
        updated: {
          approvalsReviewer: 'user',
          activePermissionProfile: { id: 'mine' },
        },
      },
    });

    try {
      if (reload) {
        await f.session.selectModel('model-b');
        // without history the reload starts a new thread, whose notification names the new id
        assert.equal(f.session.info.id, 'native-thread-2');

        assert.deepEqual(f.requests('thread/start').map(asked), [
          automatic,
          automatic,
        ]);
      }

      assert.equal(f.state()!.inForce, false);

      // another profile is not known to grant the workspace roots, so the directories Witch asked for are unverified
      assert.deepEqual(f.state()!.restrictions, [
        'Codex reported a different approvals reviewer.',
        'Codex reported a different permission profile.',
        'Codex did not report these requested directories as writable: /shared/global, /shared/project.',
      ]);

      assert.equal(f.session.info.permissionMode, 'on-request / user');
      assert.equal(f.session.info.permissionProfile, 'mine');
    } finally {
      await close(f.session, f.cwd);
    }
  });

test('a later settings notification changes the report and nothing is sent in answer', async () => {
  const f = await open({ mode: 'brews' });

  try {
    const before = f.sent.events.length;

    await f.emit({
      method: 'thread/settings/updated',
      params: {
        threadId: 'native-thread',
        threadSettings: {
          model: 'model-a',
          effort: 'low',
          approvalPolicy: 'never',
          approvalsReviewer: 'auto_review',
          activePermissionProfile: { id: ':read-only' },
          sandboxPolicy: { type: 'readOnly', networkAccess: false },
        },
      },
    });

    const state = f.state()!;
    assert.equal(state.inForce, false);
    assert.equal(state.reviewer, 'Requests that would ask are denied.');
    assert.deepEqual(state.roots, []);

    // the sandbox is not the only way a command runs, so the line promises nothing about every edit
    assert.equal(
      state.access[0],
      'The sandbox allows no edits. A command with a saved Codex approval can still run outside it.',
    );

    assert.deepEqual(state.restrictions, [
      'Codex reported a different approval policy.',
      'Codex reported a different permission profile.',
      'Codex reported a different sandbox mode.',
    ]);

    assert.equal(f.session.info.permissionMode, 'never / auto_review');
    assert.equal(f.sent.events.length, before);

    // a notification that names only the model leaves the permission report as it is
    await f.emit({
      method: 'thread/settings/updated',
      params: {
        threadId: 'native-thread',
        threadSettings: { model: 'model-a', effort: 'low' },
      },
    });

    assert.deepEqual(f.state(), state);
    assert.equal(f.session.info.permissionMode, 'never / auto_review');
    // the profile belongs to the same report, so the row keeps the one the page still judges by
    assert.equal(f.session.info.permissionProfile, ':read-only');
  } finally {
    await close(f.session, f.cwd);
  }
});

test("the thread roots an open reply named survive a notification that lists only environments, and another environment's directories stay its own", async () => {
  const f = await open({
    mode: 'brews',
    permissionScript: { mismatch: { runtimeWorkspaceRoots: ['/thread-root'] } },
  });

  try {
    assert.ok(f.state()!.roots!.includes('/thread-root'));

    await f.emit({
      method: 'thread/settings/updated',
      params: {
        threadId: 'native-thread',
        threadSettings: {
          model: 'model-a',
          effort: 'low',
          ...automatic,
          activePermissionProfile: { id: ':workspace' },
          sandboxPolicy: { type: 'workspaceWrite', writableRoots: [] },
          environments: [
            {
              environmentId: 'local',
              cwd: '/environment',
              runtimeWorkspaceRoots: ['/environment-root', '/shared/project'],
            },
            // the same path as a directory Witch asked for, on another machine
            {
              environmentId: 'remote',
              cwd: '/shared/global',
              runtimeWorkspaceRoots: [],
            },
          ],
        },
      },
    });

    const { roots, restrictions, inForce } = f.state()!;

    for (const root of [
      '/thread-root',
      '/environment',
      '/environment-root',
      '/shared/project',
      '/shared/global (environment remote)',
    ])
      assert.ok(roots!.includes(root), `${root} is not listed`);

    assert.ok(!roots!.includes('/shared/global'));

    assert.deepEqual(restrictions, [
      'Codex did not report these requested directories as writable: /shared/global.',
    ]);

    assert.equal(inForce, true);
  } finally {
    await close(f.session, f.cwd);
  }
});

test('a notification whose environments are null clears the ones named before, and one that omits them keeps them', async () => {
  const f = await open({ mode: 'brews' });

  const settings = (environments?: unknown) =>
    f.emit({
      method: 'thread/settings/updated',
      params: {
        threadId: 'native-thread',
        threadSettings: {
          model: 'model-a',
          effort: 'low',
          ...automatic,
          activePermissionProfile: { id: ':workspace' },
          sandboxPolicy: { type: 'workspaceWrite', writableRoots: [] },
          ...(environments !== undefined && { environments }),
        },
      },
    });

  try {
    await settings([
      {
        environmentId: 'local',
        cwd: '/environment',
        runtimeWorkspaceRoots: [],
      },
    ]);

    assert.ok(f.state()!.roots!.includes('/environment'));
    await settings();
    assert.ok(f.state()!.roots!.includes('/environment'));
    // the server no longer exposes a selection, so the page stops listing the last one as writable
    await settings(null);
    assert.ok(!f.state()!.roots!.includes('/environment'));
    // the thread's own directory is not part of the selection
    assert.ok(f.state()!.roots!.includes(f.cwd));
  } finally {
    await close(f.session, f.cwd);
  }
});
