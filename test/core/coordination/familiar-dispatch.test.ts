import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'vitest';
import type { FamiliarOutcome } from '../../../src/agents/familiar-report.js';
import type { AgentSession } from '../../../src/agents/types.js';
import type { Activation } from '../../../src/core/coordination/activation.js';
import { dispatchFamiliar } from '../../../src/core/coordination/familiar-dispatch.js';
import type { ControlRequest } from '../../../src/persistence/control.js';

const registration = (): ControlRequest => ({
  version: 1,
  id: randomUUID(),
  conversation: 'conversation',
  activation: randomUUID(),
  deadline: Date.now() + 30_000,
  action: {
    kind: 'familiar-register',
    run: randomUUID(),
    name: 'reviewer',
    runtime: 'claude',
  },
});

const activation = {
  conversation: { cwd: '/work' },
  project: 'shared',
} as unknown as Activation;

const registered: FamiliarOutcome = { kind: 'familiar-registered' };

test("a registration names the dispatching Witch's pid, for a native session's familiar and an owned reviewer", async () => {
  const native = await dispatchFamiliar(
    registration(),
    'conversation',
    {},
    () => activation,
    () =>
      ({
        familiar: { report: async () => registered },
      }) as unknown as AgentSession,
    '/scratch',
  );

  const owned = await dispatchFamiliar(
    registration(),
    'conversation',
    { reviewers: { report: () => registered, update: () => undefined } },
    () => activation,
    () => undefined,
    '/scratch',
  );

  assert.deepEqual(native, { kind: 'familiar-registered', host: process.pid });
  assert.deepEqual(owned, { kind: 'familiar-registered', host: process.pid });
});

test('only an ordinary warning-enabled familiar receives the live memory scope', async () => {
  const directories = ['/owner/global', '/owner/project'];
  const stateRoot = '/staging';

  for (const runtime of ['claude', 'codex', 'opencode'] as const) {
    const request = registration();
    assert.equal(request.action.kind, 'familiar-register');

    const action = {
      ...request.action,
      runtime,
      warningScope: true as const,
      warningCwd: '/sibling/packages/module',
    };

    async function register(
      outcome: FamiliarOutcome = registered,
      owned = false,
      project = 'shared',
    ) {
      return dispatchFamiliar(
        { ...request, action },
        'conversation',
        owned
          ? { reviewers: { report: () => outcome, update: () => undefined } }
          : {},
        () => activation,
        () =>
          ({
            familiar: {
              warningScope: () => ({
                memoryDirectories: directories,
                warningStateRoot: stateRoot,
              }),
              report: async () => outcome,
            },
          }) as unknown as AgentSession,
        '/scratch',
        async (cwd) =>
          cwd === '/work'
            ? { project, cwd: '/' }
            : { project, cwd: '/sibling' },
      );
    }

    assert.deepEqual(await register(), {
      ...registered,
      host: process.pid,
      ...(runtime !== 'opencode' && {
        warnings: { directories, stateRoot, cwd: '/sibling/work' },
      }),
    });

    const inside = {
      ...request,
      action: { ...action, warningCwd: '/work/pkg' },
    };

    const lookups: string[] = [];

    assert.deepEqual(
      await dispatchFamiliar(
        inside,
        'conversation',
        {},
        () => activation,
        () =>
          ({
            familiar: {
              warningScope: () => ({
                memoryDirectories: directories,
                warningStateRoot: stateRoot,
              }),
              report: async () => registered,
            },
          }) as unknown as AgentSession,
        '/scratch',
        async (cwd) => {
          lookups.push(cwd);

          return { project: 'shared', cwd: '/work' };
        },
      ),
      {
        ...registered,
        host: process.pid,
        ...(runtime !== 'opencode' && {
          warnings: { directories, stateRoot, cwd: '/work' },
        }),
      },
    );

    assert.deepEqual(lookups, []);

    assert.deepEqual(await register(registered, false, 'unrelated'), {
      ...registered,
      host: process.pid,
      ...(runtime !== 'opencode' && {
        warnings: { directories, stateRoot, cwd: '/work' },
      }),
    });

    assert.deepEqual(await register({ ...registered, readOnlyReview: true }), {
      ...registered,
      readOnlyReview: true,
      host: process.pid,
    });

    assert.deepEqual(await register(registered, true), {
      ...registered,
      host: process.pid,
    });
  }
});
