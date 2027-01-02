import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type { TestContext } from 'vitest';
import {
  admitFamiliar,
  type FamiliarAction,
  type FamiliarSlot,
} from '../../src/agents/familiar-report.js';
import { FamiliarRun } from '../../src/agents/familiar-requests.js';
import { OwnedFamiliars } from '../../src/core/owned-familiars.js';
import type { ProcessIdentity } from '../../src/core/state.js';
import type { ControlBinding } from '../../src/persistence/control.js';
import { identifyProcess } from '../../src/persistence/process.js';
import { TurnGate } from './agent.js';
import type { unitFixture } from './coordinator.js';
import { killRecorded } from './processes.js';

export async function launch(
  t: TestContext,
  f: Pick<Awaited<ReturnType<typeof unitFixture>>, 'coordinator' | 'a' | 'b'>,
  dirtyMemory = false,
) {
  const { coordinator, a } = f;
  a.gate = new TurnGate();

  const sending = coordinator.send(
    dirtyMemory ? 'remember-port' : 'Delegate a review',
  );

  await a.gate.entered;
  const source = a.sessions[0]!;
  const owner = source.options.familiarOwner;
  assert.ok(owner instanceof OwnedFamiliars);

  return { ...f, source, sending, owner, ...(await runnerFor(t)) };
}

export async function runnerFor(t: TestContext) {
  const runner = spawn(
    process.execPath,
    ['-e', 'setInterval(() => {}, 1 << 30)'],
    { detached: true, stdio: 'ignore' },
  );

  const exited = once(runner, 'exit');
  // a failed spawn rejects this too, and the wait for `spawn` below reports it
  exited.catch(() => {});
  let identity: ProcessIdentity | undefined = undefined;

  t.onTestFinished(async () => {
    if (identity) await killRecorded(identity);
    else runner.kill('SIGKILL');
  });

  runner.unref();
  await once(runner, 'spawn');
  identity = await identifyProcess(runner.pid!);
  assert.ok(identity);
  const slot: FamiliarSlot = { run: randomUUID() };

  const action = {
    kind: 'familiar-register',
    run: slot.run,
    name: 'review',
    runtime: 'codex',
    detached: true,
    pid: identity.pid,
    carrier: process.pid,
  } as const;

  return { identity, slot, action, exited };
}

export function admit(
  f: Awaited<ReturnType<typeof launch>>,
  action: FamiliarAction,
  origin: Pick<ControlBinding, 'conversation' | 'activation'>,
  carrier = true,
) {
  const { owner, identity, slot } = f;

  return admitFamiliar(
    slot,
    false,
    action,
    (action) => {
      const run = new FamiliarRun(action, (event) => owner.emit(event));
      owner.own(run, identity, origin, carrier ? 'launch' : undefined);

      return run;
    },
    () => {},
  );
}
