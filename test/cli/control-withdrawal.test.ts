import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import type timers from 'node:timers/promises';
import { onTestFinished, test, vi } from 'vitest';
import { parseCommand, runControl } from '../../src/cli/cli-control.js';
import {
  ControlHost,
  controlRequestSchema,
} from '../../src/persistence/control.js';
import type * as Control from '../../src/persistence/control.js';
import type * as ControlWindow from '../../src/persistence/control-window.js';
import type {
  ControlBinding,
  ControlOutcome,
  ControlRequest,
} from '../../src/persistence/control.js';
import { controlWindow } from '../../src/persistence/control-window.js';
import { readJson, writeJson } from '../../src/persistence/json.js';
import { binding } from '../fixtures/control-host.js';
import { testWait } from '../fixtures/probe-clock.js';
import { settled } from '../fixtures/within.js';

vi.mock('../../src/persistence/control-window.js', async (importOriginal) => ({
  ...(await importOriginal<typeof ControlWindow>()),
  controlWindow: 1000,
}));

const client = vi.hoisted(() => ({ replyPolls: 0, calls: [] as string[] }));

vi.mock('../../src/persistence/control.js', async (original) => {
  const control = await original<typeof Control>();

  return {
    ...control,
    callControl: (...args: Parameters<typeof control.callControl>) => {
      const { kind } = args[1];
      client.calls.push(`${kind} started`);
      const call = control.callControl(...args);

      void call.then(
        () => client.calls.push(`${kind} answered`),
        (error: unknown) =>
          client.calls.push(
            `${kind} ${error instanceof control.ControlWithdrawn ? 'withdrawn' : 'failed'}`,
          ),
      );

      return call;
    },
  };
});

vi.mock('node:timers/promises', async (original) => {
  const clock = await original<typeof timers>();

  return {
    ...clock,
    // yield to mailbox I/O for reply and selection polls, counting reply polls. keep the cleanup deadline.
    setTimeout: (
      ms: number,
      value: unknown,
      options?: { signal?: AbortSignal; ref?: boolean },
    ) => {
      if (ms === 25) client.replyPolls++;

      return ms === 25 || options?.signal
        ? clock.setImmediate(value, options)
        : clock.setTimeout(ms, value, options);
    },
  };
});

const ticket = randomUUID();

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
  vi.useFakeTimers({ toFake: ['Date'] });

  const opened = await ControlHost.open(
    bound.directory,
    handle,
    () => {},
    undefined,
    { arbitrated: true },
  );

  onTestFinished(() => opened.close());
}

/**
 * the command's exit code, with `serve` answering its mailbox until it settles. the guard doesn't wait for a stuck
 * `serve`. after a failure the clock runs again, so the command's unanswered requests expire and it ends before teardown
 * restores the spies it writes through.
 */
async function settle(
  running: Promise<number>,
  serve: (done: () => boolean) => Promise<void> = async () => {},
) {
  const guarded = testWait(running, 'the command', 10_000);
  const serving = serve(settled(guarded));
  serving.catch(() => {});

  try {
    await Promise.race([serving, guarded]);

    return await guarded;
  } catch (error) {
    vi.useRealTimers();
    await running.catch(() => {});

    throw error;
  }
}

async function select(interruptAt?: 'select-next' | 'selection-status') {
  const bound = await binding();
  const output = capture();
  const turn = randomUUID();
  const requests: ControlRequest[] = [];
  client.calls.length = 0;
  vi.stubEnv('WITCH_CONTROL_PROTOCOL', '2');

  onTestFinished(() => {
    vi.unstubAllEnvs();
  });

  vi.useFakeTimers({ toFake: ['Date'] });
  const inbox = join(bound.directory, 'inbox');
  const replies = join(bound.directory, 'replies');
  await mkdir(inbox);
  await mkdir(replies);

  const serve = async (done: () => boolean) => {
    let held: { deadline: number; polls: number } | undefined;

    // a mailbox operation that resumes after the command ended acts on nothing and publishes no reply
    const live = () => {
      if (done()) throw new Error('the command ended');
    };

    while (!done()) {
      // two polls hold the clock through a whole reply read after the interrupt, so a cancellation sent early would carry the poll's deadline
      if (held && client.replyPolls >= held.polls + 2) {
        vi.setSystemTime(held.deadline);
        held = undefined;
      }

      for (const name of await readdir(inbox)) {
        if (
          !name.endsWith('.json') ||
          requests.some(({ id }) => name === `${id}.json`)
        )
          continue;

        const request = await readJson(join(inbox, name), controlRequestSchema);
        live();
        assert.ok(request);
        requests.push(request);
        const { action, id, deadline } = request;

        if (action.kind === interruptAt) output.interrupt();

        if (action.kind === 'select-next')
          await writeJson(
            join(replies, name),
            {
              id,
              kind: 'selection',
              selection: {
                ticket: {
                  id: ticket,
                  owner: {
                    conversation: bound.conversation,
                    project: 'project',
                  },
                  activation: bound.activation,
                  turn,
                },
                position: 2,
              },
              snapshot: { peers: [], reservations: [], unregistered: [] },
            },
            live,
          );
        else if (
          action.kind === 'cancel-selection' &&
          interruptAt === 'selection-status'
        ) {
          const [, status] = requests;
          assert.ok(status);
          assert.equal(deadline, status.deadline + controlWindow);

          await writeJson(
            join(replies, name),
            { id, kind: 'selection-cancelled', selection: ticket },
            live,
          );
        } else if (action.kind === interruptAt) {
          held = { deadline, polls: client.replyPolls };
        } else {
          // leave the request untaken so the client must withdraw it at its deadline.
          vi.setSystemTime(deadline);
        }
      }
    }
  };

  const code = await settle(
    runControl(command(bound, '--select-next', turn)),
    serve,
  );

  const [first, ...rest] = requests;
  assert.deepEqual(first?.action, { kind: 'select-next', turn });

  return {
    code,
    output: output.text(),
    requests: rest.map(({ action }) => action),
    calls: [...client.calls],
  };
}

const poll = { kind: 'selection-status', selection: ticket };
const cancel = { kind: 'cancel-selection', selection: ticket };

test('a withdrawn selection-status poll names the ticket and says to rerun --select-next', async () => {
  const { code, output, requests } = await select();
  assert.equal(code, 1);
  assert.deepEqual(requests, [poll]);
  assert.match(output, /never handled this request/);
  assert.ok(output.includes(`Selection ${ticket} is still queued`));
  assert.match(output, /--select-next again/);
  assert.doesNotMatch(output, /Query peers/);
});

test('a withdrawn cancel-selection after an interrupt names the ticket and says to retry the cancellation', async () => {
  const { code, output, requests } = await select('select-next');
  assert.equal(code, 1);
  assert.deepEqual(requests, [cancel]);
  assert.match(output, /never handled this request/);
  assert.ok(output.includes(`--cancel-selection ${ticket}`));
  assert.doesNotMatch(output, /--select-next again/);
});

test('an interrupt during a withdrawn status poll still cancels the ticket', async () => {
  const { code, output, requests, calls } = await select('selection-status');
  assert.equal(code, 130);
  assert.deepEqual(requests, [poll, cancel]);

  assert.deepEqual(calls, [
    'select-next started',
    'select-next answered',
    'selection-status started',
    'selection-status withdrawn',
    'cancel-selection started',
    'cancel-selection answered',
  ]);

  assert.match(output, /cancelled/);
});

test('a command sends version 2 only when the host set the control protocol, and the host serves both', async () => {
  const bound = await binding();
  capture();
  const versions: number[] = [];

  await host(bound, async (request) => {
    versions.push(request.version);

    return { kind: 'released' };
  });

  const release = () =>
    settle(runControl(command(bound, '--release', randomUUID())));

  vi.stubEnv('WITCH_CONTROL_PROTOCOL', undefined);

  onTestFinished(() => {
    vi.unstubAllEnvs();
  });

  assert.equal(await release(), 0);
  vi.stubEnv('WITCH_CONTROL_PROTOCOL', '2');
  assert.equal(await release(), 0);
  assert.deepEqual(versions, [1, 2]);
});
