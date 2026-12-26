import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { promises as files } from 'node:fs';
import { join } from 'node:path';
import { onTestFinished, test, vi } from 'vitest';
import { parseCommand, runControl } from '../../src/cli/cli-control.js';
import { callControl, ControlHost } from '../../src/persistence/control.js';
import type * as ControlWindow from '../../src/persistence/control-window.js';
import type {
  ControlBinding,
  ControlOutcome,
  ControlRequest,
} from '../../src/persistence/control.js';
import { binding } from '../fixtures/control-host.js';
import { eventually, until, within } from '../fixtures/within.js';

vi.mock('../../src/persistence/control-window.js', async (importOriginal) => ({
  ...(await importOriginal<typeof ControlWindow>()),
  controlWindow: 1000,
}));

const ticket = randomUUID();

const queued: ControlOutcome = {
  kind: 'selection',
  selection: {
    ticket: {
      id: ticket,
      owner: { conversation: 'conversation-a', project: 'project' },
      activation: randomUUID(),
      turn: randomUUID(),
    },
    position: 2,
  },
  snapshot: { peers: [], reservations: [], unregistered: [] },
};

const command = (bound: ControlBinding, ...args: string[]) =>
  parseCommand([
    '--control-dir',
    bound.directory,
    '--control-conversation',
    bound.conversation,
    '--control-activation',
    bound.activation,
    ...args,
  ]).control!;

/** the output a command writes, and the interrupt handler it registers. */
function capture() {
  const written: string[] = [];
  let interrupt = () => {};

  const write = (chunk: unknown) => {
    written.push(String(chunk));

    return true;
  };

  vi.spyOn(process.stdout, 'write').mockImplementation(write);
  vi.spyOn(process.stderr, 'write').mockImplementation(write);

  vi.spyOn(process, 'once').mockImplementation(((
    event: string,
    listener: () => void,
  ) => {
    if (event === 'SIGINT') interrupt = listener;

    return process;
  }) as typeof process.once);

  return { text: () => written.join(''), interrupt: () => interrupt() };
}

async function host(
  bound: ControlBinding,
  handle: (request: ControlRequest) => Promise<ControlOutcome>,
) {
  const opened = await ControlHost.open(
    bound.directory,
    handle,
    () => {},
    undefined,
    { arbitrated: true },
  );

  onTestFinished(() => opened.close());

  return opened;
}

/** pauses the clock while `taken` is false and resumes it from there, so a slow pickup under load can't use up the 1 s window. */
function holdClock(taken: () => boolean) {
  const now = Date.now.bind(Date);
  let paused: number | undefined = now();
  let lost = 0;

  vi.spyOn(Date, 'now').mockImplementation(() => {
    if (!taken()) {
      paused ??= now();

      return paused - lost;
    }

    if (paused !== undefined) lost += now() - paused;

    paused = undefined;

    return now() - lost;
  });
}

const arbitrate = () => {
  vi.stubEnv('WITCH_CONTROL_PROTOCOL', '2');

  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
};

test('a withdrawn selection-status poll names the ticket and says to rerun --select-next', async ({
  signal,
}) => {
  arbitrate();
  const bound = await binding();
  const output = capture();
  const seen: string[] = [];
  holdClock(() => seen.length > 0);

  const opened = await host(bound, async (request) => {
    seen.push(request.action.kind);

    return queued;
  });

  const running = runControl(command(bound, '--select-next', randomUUID()));
  await eventually(signal, 'the first answer', () => seen.length > 0);
  await opened.close();
  assert.equal(await within(running, 10_000, 'the command'), 1);
  assert.deepEqual(seen, ['select-next']);
  assert.match(output.text(), /never handled this request/);
  assert.ok(output.text().includes(`Selection ${ticket} is still queued`));
  assert.match(output.text(), /--select-next again/);
  assert.doesNotMatch(output.text(), /Query peers/);
});

test('a withdrawn cancel-selection after an interrupt names the ticket and says to retry the cancellation', async ({
  signal,
}) => {
  arbitrate();
  const bound = await binding();
  const output = capture();
  const seen: string[] = [];
  holdClock(() => seen.length > 0);

  const opened = await host(bound, async (request) => {
    seen.push(request.action.kind);

    return queued;
  });

  const running = runControl(command(bound, '--select-next', randomUUID()));
  await eventually(signal, 'the first answer', () => seen.length > 0);
  await opened.close();
  output.interrupt();
  assert.equal(await within(running, 10_000, 'the command'), 1);
  assert.ok(output.text().includes(`--cancel-selection ${ticket}`));
  assert.doesNotMatch(output.text(), /--select-next again/);
});

test('an interrupt during a withdrawn status poll still cancels the ticket after the poll window', async ({
  signal,
}) => {
  arbitrate();
  const bound = await binding();
  const output = capture();
  const gate = Promise.withResolvers<void>();
  const blocked = Promise.withResolvers<void>();
  const seen: string[] = [];
  let awaited = 1;
  holdClock(() => seen.length >= awaited);

  await host(bound, async (request) => {
    seen.push(request.action.kind);

    if (request.action.kind === 'select-next') return queued;

    if (request.action.kind === 'cancel-selection')
      return { kind: 'selection-cancelled', selection: ticket };

    blocked.resolve();
    await gate.promise;

    return { kind: 'released' };
  });

  // finish hooks run in reverse order, so this releases the handler before the host's close waits on it
  onTestFinished(() => gate.resolve());
  const inbox = join(bound.directory, 'inbox');
  const requests = async () => (await files.readdir(inbox)).length;
  const running = runControl(command(bound, '--select-next', randomUUID()));
  await eventually(signal, 'the first answer', () => seen.length > 0);

  // the host stays busy, so the status poll queues behind this request and is withdrawn
  const busy = callControl(
    bound,
    { kind: 'release', claim: randomUUID() },
    Date.now() + 20_000,
    undefined,
    true,
  );

  await within(blocked.promise, 5000, 'the blocking request');
  await until('the queued status poll', async () => (await requests()) === 2);
  output.interrupt();

  await until('the cancellation request', async () => {
    for (const name of await files.readdir(inbox))
      if (
        (
          await files.readFile(join(inbox, name), 'utf8').catch(() => '')
        ).includes('"cancel-selection"')
      )
        return true;

    return false;
  });

  awaited = 3;
  gate.resolve();
  assert.equal(await within(running, 10_000, 'the command'), 130);
  await busy;
  assert.deepEqual(seen, ['select-next', 'release', 'cancel-selection']);
  assert.match(output.text(), /cancelled/);
});

test('a command sends version 2 only when the host set the control protocol, and the host serves both', async () => {
  const bound = await binding();
  capture();
  const versions: number[] = [];
  let sent = 0;
  holdClock(() => versions.length === sent);

  await host(bound, async (request) => {
    versions.push(request.version);

    return { kind: 'released' };
  });

  const release = () => {
    sent++;

    return runControl(command(bound, '--release', randomUUID()));
  };

  vi.stubEnv('WITCH_CONTROL_PROTOCOL', undefined);

  onTestFinished(() => {
    vi.unstubAllEnvs();
  });

  assert.equal(await release(), 0);
  vi.stubEnv('WITCH_CONTROL_PROTOCOL', '2');
  assert.equal(await release(), 0);
  assert.deepEqual(versions, [1, 2]);
});
