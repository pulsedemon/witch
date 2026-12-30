import assert from 'node:assert/strict';
import { createHook } from 'node:async_hooks';
import type * as childProcess from 'node:child_process';
import { promisify } from 'node:util';
import { onTestFinished, TestRunner, vi } from 'vitest';
import { within } from './within.js';

const { setTimeout: arm, clearTimeout: cancel } = globalThis;

type Probes = Map<childProcess.ChildProcess, Promise<void>>;

type Deadline = NodeJS.Timeout & { _idleTimeout: number };

let pending: Probes | undefined;

/** a stalled prerequisite can't rely on the clock that waits for it to finish. */
function bounded<T>(
  work: Promise<T>,
  phase: string,
  milliseconds = 5000,
): Promise<T> {
  const expired = Promise.withResolvers<never>();

  const timer = arm(
    () => expired.reject(new Error(`Timed out waiting for ${phase}.`)),
    milliseconds,
  );

  return Promise.race([work, expired.promise]).finally(() => cancel(timer));
}

export function hasTestTimeout() {
  const timeout = TestRunner.getCurrentTest()?.timeout;

  return timeout !== undefined && timeout > 0 && Number.isFinite(timeout);
}

/** a disabled test timeout leaves no signal, and a mocked clock can't time out its own prerequisites. */
export function testWait<T>(
  work: Promise<T>,
  phase: string,
  milliseconds = 5000,
) {
  return hasTestTimeout()
    ? within(work, phase)
    : bounded(work, phase, milliseconds);
}

/** execFile can reject on a spawn error before the child's pipes close. */
function track(probes: Probes, child: childProcess.ChildProcess) {
  const closed = Promise.withResolvers<void>();
  probes.set(child, closed.promise);

  child.once('close', () => {
    probes.delete(child);
    closed.resolve();
  });
}

/** execFile captures setTimeout before Vitest installs its clock. keep Node's own kill callback and delay. */
export function captureDeadline<T extends Promise<unknown>>(start: () => T) {
  const timers: Deadline[] = [];

  const hook = createHook({
    init(_id, type, _trigger, resource) {
      if (type === 'Timeout') timers.push(resource as Deadline);
    },
  });

  let result;
  hook.enable();

  try {
    result = start();
  } finally {
    hook.disable();
  }

  const [deadline] = timers;

  if (!deadline || timers.length !== 1) {
    void result.catch(() => {});
    assert.fail(`expected one execFile timer, got ${timers.length}`);
  }

  const fire = deadline._onTimeout;
  const milliseconds = deadline._idleTimeout;
  cancel(deadline);

  return { result, fire, milliseconds };
}

export async function clockedProbes(
  original: () => Promise<typeof childProcess>,
) {
  const native = await original();
  const run = promisify(native.execFile);

  // Git uses spawn directly. its first read can stall before the selected probe starts.
  function spawn(...args: Parameters<typeof native.spawn>) {
    const child = native.spawn(...args);

    if (pending && args[0] === 'git') track(pending, child);

    return child;
  }

  function execute(...args: Parameters<typeof run>) {
    const probes = pending;

    if (!probes || !args[2]?.timeout) return run(...args);

    const { result, fire, milliseconds } = captureDeadline(() => {
      const probe = run(...args);
      track(probes, probe.child);

      return probe;
    });

    const timer = setTimeout(fire, milliseconds);
    result.child.once('close', () => clearTimeout(timer));

    return result;
  }

  return {
    ...native,
    spawn,
    execFile: Object.assign(native.execFile.bind(null), {
      [promisify.custom]: execute,
    }),
  };
}

export async function closeProbes(request?: Promise<void>) {
  assert.ok(pending);

  for (const child of pending.keys())
    if (child.exitCode === null && child.signalCode === null)
      child.kill('SIGKILL');

  await bounded(
    Promise.allSettled([...pending.values(), request]),
    'probe cleanup',
  );
}

let wait = bounded;

export function useProbeClock(bound = bounded) {
  wait = bound;
  pending = new Map();

  onTestFinished(async () => {
    try {
      await closeProbes();
    } finally {
      pending = undefined;
      wait = bounded;
      vi.useRealTimers();
    }
  });

  vi.useFakeTimers({
    toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'],
  });
}

export function waitForProbe(
  started: Promise<childProcess.ChildProcess>,
  operation: Promise<unknown>,
  name: string,
) {
  return wait(
    Promise.race([
      started,
      operation.then(() =>
        assert.fail(`the operation finished before ${name} started`),
      ),
    ]),
    `${name} to start`,
  );
}

export async function expireProbe(
  child: childProcess.ChildProcess,
  milliseconds: number,
) {
  // reconciliation starts its probes together. only the paused one should reach the deadline.
  assert.ok(pending);
  const siblings = [...pending].filter(([probe]) => probe !== child);

  await Promise.all(
    siblings.map(([probe, closed]) =>
      wait(closed, `sibling ${probe.spawnfile} (${probe.pid}) to close`),
    ),
  );

  await vi.advanceTimersByTimeAsync(milliseconds - 1);
  assert.equal(child.killed, false);
  await vi.advanceTimersByTimeAsync(1);
  assert.equal(child.killed, true);
}
