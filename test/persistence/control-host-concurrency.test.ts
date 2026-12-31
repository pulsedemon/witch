import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { constants, promises as files } from 'node:fs';
import { basename, join } from 'node:path';
import { onTestFinished, test, vi } from 'vitest';
import { familiarConcurrency } from '../../src/core/coordination/familiar-dispatch.js';
import { callControl, ControlHost } from '../../src/persistence/control.js';
import type {
  ControlBinding,
  ControlOutcome,
  ControlRequest,
} from '../../src/persistence/control.js';
import { writeJson } from '../../src/persistence/json.js';
import { binding, envelope } from '../fixtures/control-host.js';
import { perl } from '../fixtures/held-perl.js';
import { until, within } from '../fixtures/within.js';

vi.mock('node:child_process', async (original) =>
  (await import('../fixtures/held-perl.js')).heldPerl(original),
);

function open(
  bound: ControlBinding,
  handle: (request: ControlRequest) => Promise<ControlOutcome>,
  concurrent?: (request: ControlRequest) => boolean | string,
) {
  const failures: unknown[] = [];

  return ControlHost.open(
    bound.directory,
    handle,
    (error) => failures.push(error),
    undefined,
    { concurrent },
  ).then((host) => ({ host, failures }));
}

const released = async (): Promise<ControlOutcome> => ({ kind: 'released' });

test('an answered request whose cleanup stalls holds no later request', async () => {
  const bound = await binding();
  const expired = { ...envelope(bound), deadline: Date.now() - 1 };
  const name = `${expired.id}.json`;
  const release = Promise.withResolvers<void>();
  let held = false;
  const rm = files.rm.bind(files);

  vi.spyOn(files, 'rm').mockImplementation(async (path, options) => {
    // on Linux the cleanup removes each file through its directory's descriptor
    if (
      String(path).startsWith('/proc/self/fd/') &&
      basename(String(path)) === name
    ) {
      held = true;
      await release.promise;
    }

    return rm(path, options);
  });

  perl.stall = (args) => {
    if (!args.includes(name)) return false;

    held = true;

    return true;
  };

  onTestFinished(() => {
    perl.release();
    vi.restoreAllMocks();
  });

  await files.mkdir(join(bound.directory, 'replies'), { recursive: true });
  await files.mkdir(join(bound.directory, 'inbox'), { recursive: true });
  await files.writeFile(join(bound.directory, 'replies', name), '{}\n');
  await writeJson(join(bound.directory, 'inbox', name), expired);
  const { host, failures } = await open(bound, released);

  try {
    await until('the stalled cleanup', () => held);
    const reply = await callControl(bound, { kind: 'peers' });
    assert.equal(reply.kind, 'released');
    release.resolve();
    perl.release();
    await host.drain();
    assert.deepEqual(await files.readdir(join(bound.directory, 'inbox')), []);
    assert.deepEqual(await files.readdir(join(bound.directory, 'replies')), []);
    assert.deepEqual(failures, []);
  } finally {
    release.resolve();
    perl.release();
    await host.close();
  }
});

test('a stalled entry read holds no other entry of its pass', async () => {
  const bound = await binding();
  const stalled = envelope(bound);
  const answered = envelope(bound);
  const inbox = join(bound.directory, 'inbox');
  const release = Promise.withResolvers<void>();
  let held = false;
  const readdir = files.readdir.bind(files);
  const opening = files.open.bind(files);

  // the stalled entry comes first, so a pass reading entries one at a time never reaches the other
  vi.spyOn(files, 'readdir').mockImplementation((async (
    path: string,
    options?: unknown,
  ) => {
    const names = (await readdir(path, options as undefined)) as string[];

    return names.sort((a, b) =>
      a.startsWith(stalled.id) ? -1 : b.startsWith(stalled.id) ? 1 : 0,
    );
  }) as typeof files.readdir);

  vi.spyOn(files, 'open').mockImplementation(async (path, flags, mode) => {
    if (
      basename(String(path)) === `${stalled.id}.json` &&
      typeof flags === 'number' &&
      (flags & (constants.O_WRONLY | constants.O_RDWR)) === 0
    ) {
      held = true;
      await release.promise;
    }

    return opening(path, flags, mode);
  });

  onTestFinished(() => {
    release.resolve();
    vi.restoreAllMocks();
  });

  await files.mkdir(inbox, { recursive: true });
  await writeJson(join(inbox, `${stalled.id}.json`), stalled);
  await writeJson(join(inbox, `${answered.id}.json`), answered);
  const { host, failures } = await open(bound, released);
  const replies = join(bound.directory, 'replies');

  try {
    await until('the stalled read', () => held);

    await until('the other entry answered', async () =>
      (await readdir(replies)).includes(`${answered.id}.json`),
    );

    assert.ok(!(await readdir(replies)).includes(`${stalled.id}.json`));
    release.resolve();
    await host.drain();

    assert.deepEqual(
      (await readdir(replies)).sort(),
      [`${answered.id}.json`, `${stalled.id}.json`].sort(),
    );

    assert.deepEqual(failures, []);
  } finally {
    release.resolve();
    await host.close();
  }
});

test("a familiar's requests wait behind its own run's only", async () => {
  const bound = await binding();
  const [first, second] = [randomUUID(), randomUUID()];
  const held = Promise.withResolvers<void>();
  const events: string[] = [];
  const release = Promise.withResolvers<void>();

  const handle = async ({ action }: ControlRequest) => {
    const label = `${action.kind} ${'run' in action && action.run === first ? 'first' : 'second'}`;
    events.push(`start ${label}`);

    if (action.kind === 'familiar-register') {
      assert.equal(action.run, first);
      held.resolve();
      await release.promise;
    }

    events.push(`end ${label}`);

    return { kind: 'familiar-updated' } as const;
  };

  const update = (run: string) => ({
    kind: 'familiar-update' as const,
    run,
    sequence: 0,
    progress: { status: 'running' as const },
  });

  const { host, failures } = await open(bound, handle, familiarConcurrency);

  try {
    const registration = callControl(bound, {
      kind: 'familiar-register',
      run: first,
      name: 'first',
      runtime: 'claude',
    });

    // the call gives up after its own deadline, which an unheld registration would otherwise outlast unobserved
    await Promise.race([
      within(held.promise, 'the held registration'),
      registration.then(() => {
        throw new Error('the registration ended before the host held it');
      }),
    ]);

    await Promise.all([
      registration,
      callControl(bound, update(first)),
      callControl(bound, update(second)).then((other) => {
        assert.equal(other.kind, 'familiar-updated');
        release.resolve();
      }),
    ]);

    assert.ok(
      events.includes('end familiar-register first') &&
        events.indexOf('start familiar-update first') >
          events.indexOf('end familiar-register first'),
      events.join('\n'),
    );

    assert.ok(
      events.includes('end familiar-update second') &&
        events.indexOf('end familiar-update second') <
          events.indexOf('end familiar-register first'),
      events.join('\n'),
    );

    assert.deepEqual(failures, []);
  } finally {
    release.resolve();
    await host.close();
  }
});
