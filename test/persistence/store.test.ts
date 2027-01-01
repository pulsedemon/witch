import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { closeSync, constants, openSync, promises as files } from 'node:fs';
import { access, chmod, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { syncBuiltinESMExports } from 'node:module';
import { test, vi } from 'vitest';
import { fileURLToPath } from 'node:url';
import { openLocked } from '../../src/persistence/lock.js';
import { identifyProcess, runs } from '../../src/persistence/process.js';
import { LockedElsewhere, StateStore } from '../../src/persistence/store.js';
import { scratch } from '../fixtures/scratch.js';
import { pollOnExit } from '../fixtures/processes.js';
import { waitForExit } from '../fixtures/shell-gate.js';
import { settled, within, written } from '../fixtures/within.js';
import { record } from '../fixtures/store.js';
import { preloaded } from '../fixtures/perl.js';

/** a detached shell like a `!` command's, and the pid of the sleep it runs in the background. both ignore SIGTERM, as a command can. */
async function detachedShell(seconds: string) {
  const child = spawn(
    '/bin/sh',
    ['-c', `trap "" TERM; sleep ${seconds} & echo $!; wait`],
    { detached: true, stdio: ['ignore', 'pipe', 'ignore'] },
  );

  const [data] = (await once(child.stdout, 'data')) as [Buffer];

  return { child, background: Number(String(data).trim()) };
}

test('a real holder stays exclusive until close or crash', async (t) => {
  const root = await scratch('witch-lock-');
  const store = await StateStore.open(root);
  await (await store.create(record('held'))).close();

  for (const exit of ['close', 'crash']) {
    const child = spawn(
      process.execPath,
      [
        '--import',
        import.meta.resolve('tsx'),
        fileURLToPath(new URL('../fixtures/lock.ts', import.meta.url)),
        root,
        'held',
      ],
      { cwd: root, stdio: ['pipe', 'pipe', 'pipe'] },
    );

    const ended = new Promise<void>((resolve) =>
      child.once('close', () => resolve()),
    );

    t.onTestFinished(async () => {
      if (child.exitCode === null && child.signalCode === null)
        child.kill('SIGKILL');

      await ended;
    });

    await within(once(child.stdout, 'data'), 5000, 'holder ready');
    assert.equal(await store.isOpen('held'), true);
    await assert.rejects(store.claim('held'), /open in another Witch instance/);

    if (exit === 'close') child.stdin.end('close');
    else child.kill('SIGKILL');

    await within(ended, 5000, 'holder stopped');
    assert.equal(await store.isOpen('held'), false);
    await (await store.claim('held')).close();
  }
});

test('conversation locks carry a registration lock that a lost race releases', async () => {
  const store = await StateStore.open(
    await scratch('witch-conversation-batch-'),
  );

  const held = await store.create(record('current'));
  await (await store.create(record('closed'))).close();
  await writeFile(join(store.root, 'conversations', '.DS_Store'), 'finder');
  await (await store.create(record('older'))).close();

  // an older Witch takes only `lock`
  const older = await openLocked(
    join(store.root, 'conversations', 'older', 'lock'),
    constants.O_RDWR | constants.O_NONBLOCK,
  );

  assert.deepEqual(
    await store.openConversations(),
    new Map([
      ['current', { coordinated: true }],
      ['older', { coordinated: false }],
    ]),
  );

  await assert.rejects(store.claim('older'), LockedElsewhere);
  await older.close();
  const reclaimed = await store.claim('older');

  assert.deepEqual(
    await store.openConversations(['older']),
    new Map([['older', { coordinated: true }]]),
  );

  await reclaimed.close();
  await held.close();

  assert.deepEqual(
    await store.openConversations(['current', 'older']),
    new Map(),
  );

  await (await store.claim('current')).close();
});

test('a recovery claim and a record repair lock a conversation without opening a session', async () => {
  const store = await StateStore.open(await scratch('witch-recovering-'));
  const created = await store.create(record('created'));
  await (await store.create(record('reopened'))).close();
  await (await store.create(record('closed'))).close();
  const reopened = await store.claim('reopened');
  const sessions = async () => (await store.openSessions()).sort();

  try {
    const recovering = await store.claim('closed', 'recovery');

    try {
      assert.deepEqual(await sessions(), ['created', 'reopened']);

      // coordination still finds it held by a current Witch
      assert.deepEqual(
        await store.openConversations(['closed']),
        new Map([['closed', { coordinated: true }]]),
      );

      await assert.rejects(store.claim('closed'), LockedElsewhere);
    } finally {
      await recovering.close();
    }

    await store.repairRecord('closed', async () => {
      assert.equal(await store.isOpen('closed'), true);
      assert.deepEqual(await sessions(), ['created', 'reopened']);

      return undefined;
    });

    // the file a recovery locked stays behind it, unlocked
    const later = await store.claim('closed');

    try {
      assert.deepEqual(await sessions(), ['closed', 'created', 'reopened']);
    } finally {
      await later.close();
    }
  } finally {
    await reopened.close();
    await created.close();
  }
});

test('sessions are read without opening the `recovering` of a closed conversation', async (t) => {
  const store = await StateStore.open(await scratch('witch-session-scan-'));
  const open = await store.create(record('open'));
  t.onTestFinished(() => open.close());
  await (await store.create(record('closed'))).close();
  await (await store.claim('closed', 'recovery')).close();
  // the Linux query keeps every file it opens until it has read the lock table, so a closed conversation costs it one
  await chmod(join(store.root, 'conversations', 'closed', 'recovering'), 0);
  assert.deepEqual(await store.openSessions(), ['open']);
});

test('session scans keep occupied slots across lock handoffs', async () => {
  const root = await scratch('witch-recovering-probe-');
  const ready = join(root, 'ready');
  const store = await StateStore.open(root);
  await (await store.create(record('closed'))).close();
  // the probe stops only a query that reads `recovering`, which the first recovery leaves behind
  await (await store.claim('closed', 'recovery')).close();

  await writeFile(
    join(root, 'PauseSessions.pm'),
    `package PauseSessions;
use Fcntl qw(LOCK_SH);
BEGIN {
  my $conversation = "$ENV{WITCH_LOCK_PROBE}/conversations/closed";
  my $marked;
  my $pause = sub {
    open(my $ready, '>>', "$ENV{WITCH_LOCK_PROBE}/ready") or die $!;
    print {$ready} "." or die $!;
    close($ready) or die $!;
    my $count = -s "$ENV{WITCH_LOCK_PROBE}/ready";
    # a stop the test holds no gate for passes
    open(my $gate, '<', "$ENV{WITCH_LOCK_PROBE}/gate$count") or return;
    flock($gate, LOCK_SH) or die $!;
  };
  my $pauseAt = $ENV{WITCH_LOCK_PAUSE};
  if ($^O eq 'linux') {
    # switch after the first table read that can see the marker
    *CORE::GLOBAL::close = sub (*) {
      my $table = readlink('/proc/self/fd/' . fileno($_[0])) eq '/proc/locks';
      my $result = CORE::close($_[0]);
      if ($table && !$marked++) {
        my @paths = map { readlink($_) // '' } glob('/proc/self/fd/*');
        my @held = grep { m{/conversations/closed/(lock|recovering)$} } @paths;
        die "more than one descriptor per conversation" if @held > 1;
        $pause->() if grep { m{/recovering$} } @held;
      }
      return $result;
    };
  } else {
    *CORE::GLOBAL::fcntl = sub (*$$) {
      my $inode = (stat($_[0]))[1];
      $marked ||= $inode == (stat("$conversation/recovering"))[1];
      my $lock = $marked && $inode == (stat("$conversation/lock"))[1];
      $pause->() if $lock && $pauseAt ne 'after';
      my $result = CORE::fcntl($_[0], $_[1], $_[2]);
      $pause->() if $lock && $pauseAt ne 'before';
      return $result;
    };
  }
}
1;
`,
  );

  const hold = async (holder?: 'recovery' | 'session') =>
    holder && store.claim('closed', holder === 'recovery' ? holder : undefined);

  // on macOS 'both' leaves the lock free only during the read. the last case changes holders on every retry.
  const handoff = ['before', ['recovery', 'session'], ['closed']] as const;

  const cases =
    process.platform === 'linux'
      ? [handoff]
      : ([
          handoff,
          ['both', ['session', undefined, 'session'], ['closed']],
          ['after', ['recovery', undefined], []],
          ['before', ['session', 'recovery'], []],
          [
            'before',
            ['session', 'recovery', 'session', 'recovery'],
            ['closed'],
          ],
        ] as const);

  for (const [pause, [first, ...later], sessions] of cases) {
    await writeFile(ready, '');
    let holder = await hold(first);

    const gates = await Promise.all(
      later.map((_, index) =>
        openLocked(
          join(root, `gate${index + 1}`),
          constants.O_RDWR | constants.O_CREAT,
        ),
      ),
    );

    const release = () => Promise.all(gates.map((gate) => gate.close()));

    try {
      await preloaded(
        root,
        'PauseSessions',
        async () => {
          const [read] = await Promise.all([
            store.openSessions(),
            (async () => {
              for (const [index, next] of later.entries()) {
                await written(
                  ready,
                  async () => (await readFile(ready)).length > index,
                );

                await holder?.close();
                holder = await hold(next);
                await gates[index]!.close();
              }
            })().finally(release),
          ]);

          assert.deepEqual(
            { pause, later, sessions: read },
            { pause, later, sessions },
          );
        },
        { WITCH_LOCK_PROBE: root, WITCH_LOCK_PAUSE: pause },
      );
    } finally {
      await release();
      await holder?.close();
    }
  }
});

test('selected records exclude unreadable conversations and an empty selection reads nothing', async () => {
  const store = await StateStore.open(await scratch('witch-selected-records-'));
  const created = await store.create(record('selected', '/selected'));
  const selected = created.record;
  await created.close();
  await (await store.create(record('damaged', '/damaged'))).close();
  const damaged = join(store.root, 'conversations', 'damaged', 'state.json');
  await writeFile(damaged, '{broken');
  const reading = vi.spyOn(files, 'readFile');
  syncBuiltinESMExports();

  try {
    assert.deepEqual(await store.records(['selected']), {
      records: [selected],
      unreadable: [],
    });

    assert.deepEqual(await store.records([]), { records: [], unreadable: [] });

    assert.deepEqual(
      reading.mock.calls.map(([file]) => file),
      [join(store.root, 'conversations', 'selected', 'state.json')],
    );
  } finally {
    vi.restoreAllMocks();
    syncBuiltinESMExports();
  }

  const all = await store.records();
  assert.deepEqual(all.records, [selected]);

  assert.deepEqual(
    all.unreadable.map(({ file }) => file),
    [damaged],
  );
});

test("a legacy holder stays unregistered and open during a current owner's failed claim", async (t) => {
  const store = await StateStore.open(await scratch('witch-legacy-race-'));
  await (await store.create(record('older'))).close();
  const path = join(store.root, 'conversations', 'older', 'lock');

  const legacy = await openLocked(
    path,
    constants.O_RDWR | constants.O_NONBLOCK,
  );

  t.onTestFinished(() => legacy.close());
  const opening = files.open;

  // the recovery claim holds `recovering` as well while it waits on `lock`
  for (const mode of [undefined, 'recovery'] as const) {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();

    vi.spyOn(files, 'open').mockImplementation(
      async (...args: Parameters<typeof files.open>) => {
        if (args[0] === path) {
          entered.resolve();
          await release.promise;
        }

        return opening(...args);
      },
    );

    syncBuiltinESMExports();

    const claiming = assert.rejects(
      store.claim('older', mode),
      LockedElsewhere,
    );

    try {
      await within(entered.promise, 5000, 'claim holding coordinated');

      assert.deepEqual(
        await store.openConversations(['older']),
        new Map([['older', { coordinated: false }]]),
      );

      assert.deepEqual(await store.openSessions(), ['older']);
    } finally {
      release.resolve();
      vi.restoreAllMocks();
      syncBuiltinESMExports();
      await claiming;
    }
  }
});

test('closing after a lock observation never turns a current owner into a legacy owner', async () => {
  const root = await scratch('witch-close-probe-');
  const ready = join(root, 'ready');
  await writeFile(ready, '');
  const store = await StateStore.open(root);
  const held = await store.create(record('current'));

  await writeFile(
    join(root, 'PauseLock.pm'),
    `package PauseLock;
use Fcntl qw(LOCK_SH);
BEGIN {
  my $pause = sub {
    open(my $ready, '>', "$ENV{WITCH_LOCK_PROBE}/ready") or die $!;
    print {$ready} "ready" or die $!;
    close($ready) or die $!;
    open(my $gate, '<', "$ENV{WITCH_LOCK_PROBE}/conversations/current/coordinated") or die $!;
    flock($gate, LOCK_SH) or die $!;
  };
  if ($^O eq 'linux') {
    *CORE::GLOBAL::close = sub (*) {
      my $target = readlink('/proc/self/fd/' . fileno($_[0]));
      my $result = CORE::close($_[0]);
      $pause->() if defined($target) && $target eq '/proc/locks';
      return $result;
    };
  } else {
    *CORE::GLOBAL::fcntl = sub (*$$) {
      my $result = CORE::fcntl($_[0], $_[1], $_[2]);
      $pause->();
      return $result;
    };
  }
}
1;
`,
  );

  try {
    await preloaded(
      root,
      'PauseLock',
      async () => {
        const [observed] = await Promise.all([
          store.openConversations(['current']),
          written(
            ready,
            async () => (await readFile(ready, 'utf8')) === 'ready',
          ).finally(() => held.close()),
        ]);

        assert.deepEqual(
          observed,
          new Map([['current', { coordinated: true }]]),
        );
      },
      { WITCH_LOCK_PROBE: root },
    );
  } finally {
    await held.close();
  }
});

test('a second claim of a conversation is refused while another conversation claims fine', async () => {
  const store = await StateStore.open(await scratch('witch-claims-'));
  const first = await store.create(record('first'));
  await (await store.create(record('second'))).close();

  try {
    await assert.rejects(
      store.claim('first'),
      (error) =>
        error instanceof LockedElsewhere &&
        /open in another Witch instance/.test(error.message),
    );

    await (await store.claim('second')).close();
  } finally {
    await first.close();
  }
});

test('observing conversation ownership leaves its native process and stored data untouched', async () => {
  const root = await scratch('witch-observation-');
  const store = await StateStore.open(root);
  const files = await store.create(record('observed'));
  const child = spawn('/bin/sleep', ['30'], { stdio: 'ignore' });
  const ended = once(child, 'exit');

  try {
    const identity = await identifyProcess(child.pid!);
    assert.ok(identity);
    await files.save({ ...files.record, process: identity });

    await files.append({
      id: 'n',
      kind: 'notice',
      text: 'kept',
      cwd: '/project',
    });

    const contents = () =>
      Promise.all(
        ['state.json', 'history.jsonl'].map((name) =>
          readFile(join(root, 'conversations', 'observed', name), 'utf8'),
        ),
      );

    const before = await contents();
    assert.equal(await store.isOpen('observed'), true);
    await assert.rejects(store.claim('observed'), LockedElsewhere);
    await files.close();
    assert.equal(await store.isOpen('observed'), false);
    assert.deepEqual(await contents(), before);
    assert.equal(child.exitCode, null);
    assert.equal(child.signalCode, null);
    assert.equal(await store.isOpen('absent'), false);

    await assert.rejects(access(join(root, 'conversations', 'absent')), {
      code: 'ENOENT',
    });

    const lock = join(root, 'conversations', 'observed', 'lock');
    await chmod(lock, 0o000);

    try {
      await assert.rejects(store.isOpen('observed'), { code: 'EACCES' });
    } finally {
      await chmod(lock, 0o600);
    }
  } finally {
    await files.close();
    child.kill();
    await ended;
  }
});

test('a closed conversation store rejects writes and leaves its files unchanged', async () => {
  const root = await scratch('witch-closed-');
  const store = await StateStore.open(root);
  const files = await store.create(record('closed'));
  await files.append({ id: 'n', kind: 'notice', text: 'kept', cwd: '/p' });
  await files.close();
  const directory = join(root, 'conversations', 'closed');

  const before = await Promise.all(
    ['state.json', 'history.jsonl'].map((name) =>
      readFile(join(directory, name), 'utf8'),
    ),
  );

  await assert.rejects(
    files.save({ ...record('closed'), title: 'changed' }),
    /no longer open/,
  );

  await assert.rejects(
    files.append({ id: 'm', kind: 'notice', text: 'lost', cwd: '/p' }),
    /no longer open/,
  );

  assert.deepEqual(
    await Promise.all(
      ['state.json', 'history.jsonl'].map((name) =>
        readFile(join(directory, name), 'utf8'),
      ),
    ),
    before,
  );
});

test("a saved image is a new private file in the conversation's images directory", async () => {
  const root = await scratch('witch-images-');
  const store = await StateStore.open(root);
  const pictures = await store.create(record('pictures'));

  try {
    const first = await pictures.saveImage(Buffer.from('first'), 'png');
    const second = await pictures.saveImage(Buffer.from('second'), 'jpg');
    const directory = join(root, 'conversations', 'pictures', 'images');
    assert.deepEqual([dirname(first), dirname(second)], [directory, directory]);
    assert.match(first, /\/[0-9a-f-]{36}\.png$/);
    assert.match(second, /\/[0-9a-f-]{36}\.jpg$/);

    assert.deepEqual(
      await Promise.all([first, second].map((path) => readFile(path, 'utf8'))),
      ['first', 'second'],
    );

    assert.equal((await files.stat(directory)).mode & 0o777, 0o700);

    for (const path of [first, second])
      assert.equal((await files.stat(path)).mode & 0o777, 0o600);
  } finally {
    await pictures.close();
  }
});

test('closing a conversation waits for an image save it accepted and refuses saves after it', async (t) => {
  const root = await scratch('witch-image-close-');
  const store = await StateStore.open(root);
  const pictures = await store.create(record('pictures'));
  const held = Promise.withResolvers<void>();
  const write = files.writeFile;

  t.onTestFinished(() => {
    held.resolve();
    vi.restoreAllMocks();
    syncBuiltinESMExports();
  });

  vi.spyOn(files, 'writeFile').mockImplementation(async (...args) => {
    await held.promise;

    return write(...args);
  });

  syncBuiltinESMExports();
  const saving = pictures.saveImage(Buffer.from('late'), 'png');
  const flush = vi.spyOn(pictures, 'flush');
  let closed = false;
  const closing = pictures.close().then(() => (closed = true));
  // close flushes only once the image writes it waits for have settled
  assert.equal(flush.mock.calls.length, 0);
  assert.equal(closed, false);
  held.resolve();
  const path = await saving;
  await closing;
  assert.equal(await readFile(path, 'utf8'), 'late');

  await assert.rejects(
    pictures.saveImage(Buffer.from('after'), 'png'),
    /no longer open/,
  );
});

test('a failed write fails every later write and the close', async () => {
  const root = await scratch('witch-failed-write-');
  const store = await StateStore.open(root);
  const files = await store.create(record('failed'));
  const directory = join(root, 'conversations', 'failed');
  await chmod(directory, 0o500);

  try {
    await assert.rejects(
      files.append({ id: 'n', kind: 'notice', text: 'lost', cwd: '/p' }),
      /EACCES/,
    );
  } finally {
    await chmod(directory, 0o700);
  }

  await assert.rejects(
    files.append({ id: 'm', kind: 'notice', text: 'after', cwd: '/p' }),
    /EACCES/,
  );

  await assert.rejects(files.close(), /EACCES/);
});

test('a failed history close still releases both ownership locks', async () => {
  const store = await StateStore.open(await scratch('witch-history-close-'));
  const held = await store.create(record('current'));
  const failure = new Error('history close failed');
  const opening = files.open;

  vi.spyOn(files, 'open').mockImplementation(
    async (...args: Parameters<typeof files.open>) => {
      const file = await opening(...args);

      if (String(args[0]).endsWith('/history.jsonl')) {
        const close = file.close.bind(file);

        vi.spyOn(file, 'close').mockImplementation(async () => {
          await close();

          throw failure;
        });
      }

      return file;
    },
  );

  syncBuiltinESMExports();

  try {
    await held.append({ id: 'n', kind: 'notice', text: 'kept', cwd: '/p' });
    await assert.rejects(held.close(), failure);
    assert.equal(await store.isOpen('current'), false);
    await (await store.claim('current')).close();
  } finally {
    vi.restoreAllMocks();
    syncBuiltinESMExports();
    await held.close();
  }
});

test('a claim that cannot stop the recorded process still kills the recorded shell, and releases its lock', async () => {
  const store = await StateStore.open(await scratch('witch-failed-claim-'));

  const agent = spawn(
    '/bin/sh',
    ['-c', "trap '' TERM; echo ready; exec /bin/sleep 20"],
    { stdio: ['ignore', 'pipe', 'ignore'] },
  );

  const { child: shell } = await detachedShell('20.313');
  const shellClosed = once(shell, 'close');

  try {
    await once(agent.stdout, 'data');
    const files = await store.create(record('orphan'));

    await files.save({
      ...files.record,
      process: await identifyProcess(agent.pid!),
      shell: await identifyProcess(shell.pid!),
    });

    await files.close();
    vi.useFakeTimers({ toFake: ['performance'] });
    pollOnExit(once(shell, 'exit'));
    const signal = process.kill.bind(process);

    // the agent ignores its SIGTERM, so the clock moves past the 5 s wait once the wait has started
    vi.spyOn(process, 'kill').mockImplementation((pid, sent) => {
      const delivered = signal(pid, sent);

      if (pid === agent.pid && sent === 'SIGTERM')
        setImmediate(() => vi.advanceTimersByTime(5000));

      return delivered;
    });

    await assert.rejects(
      store.claim('orphan'),
      /previous agent process .*has not stopped/,
    );

    assert.deepEqual(await shellClosed, [null, 'SIGKILL']);
    const agentExited = once(agent, 'exit');
    agent.kill('SIGKILL');
    await agentExited;
    await (await store.claim('orphan')).close();
  } finally {
    agent.kill('SIGKILL');

    try {
      process.kill(-shell.pid!, 'SIGKILL');
    } catch {
      // stopped by the claim
    }
  }
});

for (const field of ['usageProcess', 'answerProcess'] as const) {
  for (const main of [false, true]) {
    test(`a claim stops the recorded ${field}${main ? ' and main process' : ' without a main process'}`, async () => {
      const store = await StateStore.open(await scratch('witch-usage-claim-'));

      const children = Array.from({ length: main ? 2 : 1 }, () =>
        spawn('/bin/sleep', ['30'], { stdio: 'ignore' }),
      );

      try {
        const files = await store.create(record('usage'));

        await files.save({
          ...files.record,
          [field]: await identifyProcess(children[0]!.pid!),
          ...(main
            ? { process: await identifyProcess(children[1]!.pid!) }
            : {}),
        });

        await files.close();
        const closed = children.map((child) => once(child, 'close'));
        pollOnExit(Promise.race(closed));
        const recovered = await store.claim('usage');
        await Promise.all(closed);
        assert.equal(recovered.record.process, undefined);
        assert.equal(recovered.record[field], undefined);
        await recovered.close();

        const saved = JSON.parse(
          await readFile(
            join(store.root, 'conversations', 'usage', 'state.json'),
            'utf8',
          ),
        ) as Partial<Record<typeof field | 'process', unknown>>;

        assert.equal(saved.process, undefined);
        assert.equal(saved[field], undefined);
      } finally {
        for (const child of children) child.kill('SIGKILL');
      }
    });
  }

  test(`a claim does not signal a process that reused the ${field} pid`, async () => {
    const store = await StateStore.open(await scratch('witch-usage-reused-'));
    const child = spawn('/bin/sleep', ['30'], { stdio: 'ignore' });

    try {
      const files = await store.create(record('reused-usage'));

      await files.save({
        ...files.record,
        [field]: { pid: child.pid!, started: 'Thu Jan  1 00:00:00 1970' },
      });

      await files.close();
      const recovered = await store.claim('reused-usage');
      assert.equal(child.exitCode, null);
      assert.equal(child.signalCode, null);
      assert.equal(recovered.record[field], undefined);
      await recovered.close();
    } finally {
      child.kill('SIGKILL');
    }
  });
}

test('a failed main stop retains the recovery lock until the usage helper stop settles', async () => {
  const store = await StateStore.open(await scratch('witch-usage-stop-'));
  const main = spawn('/bin/sleep', ['30'], { stdio: 'ignore' });

  const helper = spawn(
    process.execPath,
    [
      '-e',
      "process.on('SIGTERM',()=>process.stdout.write('stopping\\n'));process.stdin.on('data',()=>process.exit());console.log('ready')",
    ],
    { stdio: 'pipe' },
  );

  const kill = process.kill.bind(process);
  let recovering: Promise<unknown> | undefined;

  try {
    await once(helper.stdout, 'data');
    const files = await store.create(record('usage-stop'));

    await files.save({
      ...files.record,
      process: await identifyProcess(main.pid!),
      usageProcess: await identifyProcess(helper.pid!),
    });

    await files.close();
    const signalled = once(helper.stdout, 'data');
    const closed = once(helper, 'close');
    pollOnExit(closed);

    vi.spyOn(process, 'kill').mockImplementation(
      (pid: number, signal?: string | number) => {
        if (pid === main.pid && signal === 'SIGTERM')
          throw new Error('Main stop failed');

        return kill(pid, signal);
      },
    );

    recovering = assert.rejects(store.claim('usage-stop'), /Main stop failed/);
    const isSettled = settled(recovering);
    await signalled;
    assert.equal(await store.isOpen('usage-stop'), true);
    assert.equal(isSettled(), false);
    helper.stdin.write('finish');
    await recovering;
    await closed;
    assert.equal(await store.isOpen('usage-stop'), false);
  } finally {
    vi.restoreAllMocks();
    main.kill('SIGKILL');
    helper.kill('SIGKILL');
    await recovering;
  }
});

test('a claim succeeds when the recorded process exits before its signal', async () => {
  const store = await StateStore.open(await scratch('witch-exited-claim-'));
  const child = spawn('/bin/sleep', ['20'], { stdio: 'ignore' });

  try {
    const files = await store.create(record('exited'));

    await files.save({
      ...files.record,
      process: await identifyProcess(child.pid!),
    });

    await files.close();

    vi.spyOn(process, 'kill').mockImplementation(() => {
      throw Object.assign(new Error('kill ESRCH'), { code: 'ESRCH' });
    });

    const claimed = await store.claim('exited');
    assert.equal(claimed.record.process, undefined);
    await claimed.close();
  } finally {
    child.kill('SIGKILL');
  }
});

test('a claim stops the recorded process after a time zone and locale change', async () => {
  const store = await StateStore.open(await scratch('witch-moved-zone-'));
  const saved = { TZ: process.env.TZ, LC_ALL: process.env.LC_ALL };
  const child = spawn('/bin/sleep', ['20'], { stdio: 'ignore' });

  try {
    process.env.TZ = 'Asia/Tokyo';
    process.env.LC_ALL = 'de_DE.UTF-8';
    const files = await store.create(record('moved'));

    await files.save({
      ...files.record,
      process: await identifyProcess(child.pid!),
    });

    await files.close();
    process.env.TZ = 'America/New_York';
    delete process.env.LC_ALL;
    const exited = once(child, 'exit');
    pollOnExit(exited);
    const claimed = await store.claim('moved');
    await within(exited, 2000, 'the recorded process to stop');
    assert.equal(claimed.record.process, undefined);
    await claimed.close();
  } finally {
    for (const [name, value] of Object.entries(saved))
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;

    child.kill('SIGKILL');
  }
});

test("a claim leaves running a process that reuses the recorded process's pid, and a group that reuses the recorded shell's", async () => {
  const store = await StateStore.open(await scratch('witch-reused-pid-'));
  const child = spawn('/bin/sleep', ['20'], { stdio: 'ignore' });
  const { child: shell } = await detachedShell('20.312');

  try {
    const files = await store.create(record('reused'));

    await files.save({
      ...files.record,
      process: { pid: child.pid!, started: 'Thu Jan  1 00:00:00 1970' },
      shell: { pid: shell.pid!, started: 'Thu Jan  1 00:00:00 1970' },
    });

    await files.close();
    await (await store.claim('reused')).close();
    assert.equal((await identifyProcess(child.pid!))?.pid, child.pid);
    assert.equal(shell.exitCode ?? shell.signalCode, null);
  } finally {
    child.kill('SIGKILL');

    try {
      process.kill(-shell.pid!, 'SIGKILL');
    } catch {
      // a wrong claim already stopped it
    }
  }
});

test("a claim kills a recorded shell's whole group, a member its first signal missed included, and clears the record", async () => {
  const store = await StateStore.open(await scratch('witch-shell-claim-'));
  const { child, background } = await detachedShell('20.311');
  const exited = once(child, 'exit');
  const kill = process.kill.bind(process);

  try {
    const files = await store.create(record('shell'));

    await files.save({
      ...files.record,
      shell: await identifyProcess(child.pid!),
    });

    await files.close();
    const sleeper = await identifyProcess(background);
    assert.ok(sleeper);
    pollOnExit(exited);
    let missed = false;

    vi.spyOn(process, 'kill').mockImplementation(
      (pid: number, signal?: string | number) => {
        // the first group kill lands as the shell forks, so it reaches only the shell
        if (!missed && pid === -child.pid! && signal === 'SIGKILL') {
          missed = true;

          return kill(child.pid!, 'SIGKILL');
        }

        return kill(pid, signal);
      },
    );

    const claimed = await store.claim('shell');
    assert.ok(missed);
    await waitForExit(new Set([child.pid!]));
    assert.equal(await runs(sleeper), false);
    assert.equal(claimed.record.shell, undefined);
    await claimed.close();

    const saved = JSON.parse(
      await readFile(join(claimed.directory, 'state.json'), 'utf8'),
    ) as Record<string, unknown>;

    assert.equal(saved.shell, undefined);
  } finally {
    try {
      kill(-child.pid!, 'SIGKILL');
    } catch {
      // stopped by the claim
    }
  }
});

test('serialized saves of one record keep the latest after restart', async () => {
  const store = await StateStore.open(await scratch('witch-state-'));
  const files = await store.create(record('saved'));

  await Promise.all([
    files.save({ ...files.record, title: 'first' }),
    files.save({ ...files.record, title: 'second' }),
  ]);

  await files.close();
  const reopened = await store.claim('saved');
  assert.equal(reopened.record.title, 'second');
  await reopened.close();
});

test('a save writes the record as it was when called', async () => {
  const store = await StateStore.open(await scratch('witch-state-'));
  const files = await store.create(record('snapshot'));
  const savedRecord = { ...files.record, title: 'saved' };
  const saving = files.save(savedRecord);
  savedRecord.title = 'changed';
  await saving;
  await files.close();
  const reopened = await store.claim('snapshot');
  assert.equal(reopened.record.title, 'saved');
  await reopened.close();
});

test('a peer answer usage append after a line a crash cut short keeps its own lines', async () => {
  const store = await StateStore.open(await scratch('witch-answer-usage-'));
  const ledger = join(store.root, 'peer-answer-usage.jsonl');
  await writeFile(ledger, '{"at":"2026-12-03T14');

  const answer = {
    at: '2026-12-03T15:00:00.000Z',
    conversation: 'c',
    runtime: 'claude',
  };

  const tokens = ['claude-o', 'claude-s'].map((model) => ({
    model,
    requests: 1,
    uncached: 2,
    write: 3,
    read: 4,
    output: 5,
    thinking: 1,
  }));

  await store.addAnswerUsage(answer, tokens);
  const [cut, ...lines] = (await readFile(ledger, 'utf8')).split('\n');
  assert.equal(cut, '{"at":"2026-12-03T14');

  assert.deepEqual(
    lines.map((line) => JSON.parse(line) as unknown),
    tokens.map((model) => ({ ...answer, ...model })),
  );
});

test('a peer answer usage append that writes part of its records fails', async () => {
  const store = await StateStore.open(await scratch('witch-answer-usage-'));
  const real = files.open;

  vi.spyOn(files, 'open').mockImplementation(async (...args) => {
    const handle = await real(...args);
    const write = handle.write.bind(handle);

    // a short write, as a full disk can leave one
    handle.write = (async (data: Buffer) =>
      write(data.subarray(0, 10))) as typeof handle.write;

    return handle;
  });

  syncBuiltinESMExports();

  try {
    await assert.rejects(
      store.addAnswerUsage(
        { at: '2026-12-03T15:00:00.000Z', conversation: 'c', runtime: 'codex' },
        [
          {
            model: 'gpt-x',
            requests: 1,
            uncached: 2,
            write: 3,
            read: 4,
            output: 5,
            thinking: 1,
          },
        ],
      ),
      /wrote 10 of \d+ bytes/,
    );
  } finally {
    vi.restoreAllMocks();
    syncBuiltinESMExports();
  }
});

test('a FIFO at the prompt history fails the append instead of holding it', async () => {
  const root = await scratch('witch-append-fifo-');
  const store = await StateStore.open(root);
  const fifo = join(root, 'prompts.jsonl');
  execFileSync('/usr/bin/mkfifo', [fifo]);
  const append = store.addPrompt(root, 'hello');

  try {
    await assert.rejects(
      within(append, 3000, 'the prompt append'),
      (error: NodeJS.ErrnoException) => error.code === 'ENXIO',
    );
  } finally {
    // a reader frees an open that still blocks, so a regression can't hold the worker
    const reader = openSync(fifo, constants.O_RDONLY | constants.O_NONBLOCK);
    await append.catch(() => {});
    closeSync(reader);
  }
});

test('an append to a FIFO with a reader is rejected as not a regular file', async () => {
  const root = await scratch('witch-append-reader-');
  const store = await StateStore.open(root);
  const fifo = join(root, 'prompts.jsonl');
  execFileSync('/usr/bin/mkfifo', [fifo]);

  const reader = await files.open(
    fifo,
    constants.O_RDONLY | constants.O_NONBLOCK,
  );

  try {
    await assert.rejects(
      within(store.addPrompt(root, 'hello'), 3000, 'the prompt append'),
      /prompts\.jsonl is not a regular file/,
    );
  } finally {
    await reader.close();
  }
});

test('a FIFO at the prompt history loads as empty history', async () => {
  const root = await scratch('witch-read-fifo-');
  const store = await StateStore.open(root);
  execFileSync('/usr/bin/mkfifo', [join(root, 'prompts.jsonl')]);
  assert.deepEqual(await within(store.prompts(root), 3000, 'the load'), []);
});
