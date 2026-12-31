import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { constants, existsSync } from 'node:fs';
import {
  copyFile,
  mkdir,
  readFile,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'vitest';
import stripAnsi from 'strip-ansi';
import { openLocked } from '../../src/persistence/lock.js';
import { scratch } from '../fixtures/scratch.js';
import { onChange, written } from '../fixtures/within.js';
import { writeMarker } from '../fixtures/codex-markers.js';

const repository = fileURLToPath(new URL('../../', import.meta.url));
const suiteFiles = ['test/first.test.ts', 'test/second.test.ts'];
const firstFile = suiteFiles.slice(0, 1);
const vitestCli = join(repository, 'node_modules/vitest/vitest.mjs');
// a failing pnpm command lists the whole process table (`ps -A`), which macOS can block for minutes under load,
// and pnpm's startup is a third of a nested run, so only the passing case that covers `pnpm test` goes through it
const vitest = (...args: string[]) => [process.execPath, vitestCli, ...args];

/** the `test` script's arguments on Vitest's CLI, for cases that stand for the test command. */
async function testScript() {
  const { scripts } = JSON.parse(
    await readFile(join(repository, 'package.json'), 'utf8'),
  ) as { scripts: { test: string } };

  const [command, ...args] = scripts.test.split(' ');
  assert.equal(command, 'vitest', scripts.test);

  return vitest(...args);
}

function suite(label: string, failure = '') {
  return `import assert from 'node:assert/strict';
import { appendFileSync } from 'node:fs';
import { test } from 'vitest';
test(${JSON.stringify(label)}, async () => {
  appendFileSync(process.env.MARKERS, ${JSON.stringify(`${label}:start\n`)});
  ${failure ? `assert.fail(${JSON.stringify(failure)});` : ''}
  appendFileSync(process.env.MARKERS, ${JSON.stringify(`${label}:end\n`)});
});
`;
}

async function fixture(
  files: readonly string[] = suiteFiles,
  sharedTmp?: string,
) {
  const root = await scratch('witch-test-runner-');

  for (const file of [
    'package.json',
    'babel.config.js',
    'vitest.config.ts',
    'src/persistence/instance.ts',
    'src/persistence/lock.ts',
    'test/fixtures/vitest-setup.ts',
    'test/fixtures/cli-build.ts',
    'test/fixtures/suite-gate.ts',
    'test/fixtures/scratch.ts',
    'test/fixtures/within.ts',
    'test/fixtures/cleanup.ts',
    'test/fixtures/native-markers.mjs',
  ]) {
    const target = join(root, file);
    await mkdir(dirname(target), { recursive: true });
    await copyFile(join(repository, file), target);
  }

  await symlink(join(repository, 'node_modules'), join(root, 'node_modules'));
  const tmp = sharedTmp ?? join(root, 'tmp');
  await mkdir(tmp, { recursive: true });

  for (const file of files) await writeFile(join(root, file), suite(file));

  const markers = join(root, 'markers');
  await writeFile(markers, '');
  const gate = join(root, 'suite-gate.lock');

  async function start(
    [command, ...args]: string[],
    env: NodeJS.ProcessEnv = {},
  ) {
    await writeFile(markers, '');

    const child = spawn(command!, args, {
      cwd: root,
      env: {
        ...process.env,
        NO_COLOR: undefined,
        FORCE_COLOR: '1',
        TMPDIR: tmp,
        MARKERS: markers,
        // its own gate, so a nested suite-sized run never queues behind the outer run or another checkout's
        WITCH_TEST_SUITE_GATE: gate,
        WITCH_TEST_SUITE_GATE_HELD: undefined,
        ...env,
      },
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let output = '';
    let ended = false;

    child.once('close', () => {
      ended = true;
    });

    for (const stream of [child.stdout, child.stderr])
      stream.on('data', (chunk: Buffer) => {
        output += chunk.toString();
      });

    const closed = once(child, 'close') as Promise<
      [number | null, NodeJS.Signals | null]
    >;

    return {
      closed,
      group: child.pid!,
      output: () => stripAnsi(output),
      waitFor(text: string, signal: AbortSignal, offset = 0) {
        return onChange(
          (notify) => {
            child.stdout.on('data', notify);
            child.stderr.on('data', notify);
            child.on('close', notify);

            return () => {
              child.stdout.off('data', notify);
              child.stderr.off('data', notify);
              child.off('close', notify);
            };
          },
          () => {
            const log = stripAnsi(output);

            if (log.includes(text, offset)) return true;

            assert.equal(ended, false, log);

            return false;
          },
          signal,
        );
      },
      async stop() {
        if (child.exitCode === null && child.signalCode === null)
          process.kill(-child.pid!, 'SIGKILL');

        await closed;
      },
    };
  }

  return {
    root,
    tmp,
    markers,
    gate,
    start,
    /** a timeout logs the nested output and stops the run, since Vitest fails the test without unwinding it. */
    async run(signal: AbortSignal, command = vitest('run')) {
      const running = await start(command);

      const abort = () => {
        process.stderr.write(running.output());
        void running.stop();
      };

      signal.addEventListener('abort', abort, { once: true });

      try {
        const [code, killed] = await running.closed;
        signal.throwIfAborted();
        const output = running.output();
        assert.equal(killed, null, output);

        return {
          code,
          output,
          markers: (await readFile(markers, 'utf8'))
            .split('\n')
            .filter(Boolean),
        };
      } finally {
        signal.removeEventListener('abort', abort);
        await running.stop();
      }
    },
  };
}

test('the test command discovers new nested files and runs each file once in its group', async ({
  signal,
  onTestFinished,
}) => {
  const f = await fixture();
  const shutdown = join(f.root, 'test/cli/cli-shutdown.test.ts');

  for (const added of [false, true]) {
    if (added) {
      const nested = join(f.root, 'test/core/nested');
      await mkdir(nested, { recursive: true });
      await writeFile(join(nested, 'added.test.ts'), suite('added'));
      await mkdir(dirname(shutdown), { recursive: true });
      await writeFile(shutdown, suite('shutdown'));
    }

    const result = await f.run(signal, ['pnpm', 'test']);
    assert.equal(result.code, 0, result.output);
    const labels = added ? [...suiteFiles, 'added', 'shutdown'] : suiteFiles;

    if (added && process.platform === 'darwin') {
      // concurrent workers can also finish in this order by chance.
      const { createVitest } = await import('vitest/node');
      const runner = await createVitest({ root: f.root, run: true });
      onTestFinished(() => runner.close());
      const files = await runner.globTestSpecifications();
      const last = files.find((file) => file.moduleId === shutdown);
      assert.ok(last);
      assert.equal(files.length, labels.length);

      for (const file of files) {
        if (file === last) continue;

        assert.ok(
          file.project.config.sequence.groupOrder <
            last.project.config.sequence.groupOrder,
          file.moduleId,
        );
      }

      assert.deepEqual(result.markers.slice(-2), [
        'shutdown:start',
        'shutdown:end',
      ]);
    }

    assert.deepEqual(
      result.markers.sort(),
      labels.flatMap((label) => [`${label}:start`, `${label}:end`]).sort(),
    );
  }
});

test('an assertion fails the test command without hiding its diagnostic', async ({
  signal,
}) => {
  const f = await fixture();

  await writeFile(
    join(f.root, suiteFiles[0]!),
    suite('failing', 'assertion sentinel'),
  );

  const result = await f.run(signal, await testScript());
  assert.equal(result.code, 1, result.output);
  assert.ok(result.output.includes('assertion sentinel'), result.output);
  assert.equal(result.markers.includes('failing:start'), true);
  assert.equal(result.markers.includes('failing:end'), false);
});

test('an empty discovered suite fails the test command', async ({ signal }) => {
  const f = await fixture([]);
  const result = await f.run(signal, await testScript());
  assert.equal(result.code, 1, result.output);
  assert.ok(result.output.includes('No test files found'), result.output);
  assert.deepEqual(result.markers, []);
});

test('suite discovery excludes child fixtures', async ({ signal }) => {
  const f = await fixture();

  await writeFile(
    join(f.root, 'test/fixtures/child.test.ts'),
    suite('child', 'child fixture was collected'),
  );

  const result = await f.run(signal);
  assert.equal(result.code, 0, result.output);

  assert.deepEqual(
    result.markers.sort(),
    suiteFiles.flatMap((file) => [`${file}:start`, `${file}:end`]).sort(),
  );
});

for (const failure of [false, true])
  test(`Vitest removes a ${failure ? 'failing' : 'passing'} file's scratch after its last case`, async ({
    signal,
  }) => {
    const f = await fixture(firstFile);

    await writeFile(
      join(f.root, suiteFiles[0]!),
      `import assert from 'node:assert/strict';
import { appendFileSync, existsSync } from 'node:fs';
import { test } from 'vitest';
import { scratch } from './fixtures/scratch.js';
const report = path => appendFileSync(process.env.MARKERS, 'scratch:' + path + '\\n');
let first;
test('first allocations survive the case', async () => {
  const paths = await Promise.all([scratch('a-'), scratch('b-')]);
  first = paths[0];
  paths.forEach(report);
});
test('later case retains earlier scratch', async () => {
  assert.equal(existsSync(first), true);
  report(await scratch('c-'));
  ${failure ? "assert.fail('scratch failure sentinel');" : ''}
});
`,
    );

    const result = await f.run(signal);
    assert.equal(result.code, failure ? 1 : 0, result.output);

    if (failure) assert.ok(result.output.includes('scratch failure sentinel'));

    const paths = result.markers
      .filter((line) => line.startsWith('scratch:'))
      .map((line) => line.slice('scratch:'.length));

    assert.equal(paths.length, 3, result.output);
    assert.equal(new Set(paths).size, 3);
    assert.equal(new Set(paths.map((path) => dirname(path))).size, 1);
    assert.equal(existsSync(dirname(paths[0]!)), false);
  });

test('a later Vitest run recovers killed-worker scratch while another live run retains its files', async ({
  signal,
}) => {
  // a sibling suite's setup would sweep the killed worker's scratch before the run checks it
  const killed = await fixture(firstFile);
  const live = await fixture(firstFile, killed.tmp);
  const recovery = await fixture(firstFile, killed.tmp);

  const held = `import { appendFileSync } from 'node:fs';
import { marker } from './fixtures/native-markers.mjs';
import { test } from 'vitest';
import { scratch } from './fixtures/scratch.js';
test('holds scratch until released', async () => {
  const directory = await scratch('held-');
  appendFileSync(process.env.MARKERS, 'held:' + JSON.stringify({directory, pid: process.pid}) + '\\n');
  await marker('release');
});
`;

  for (const f of [killed, live])
    await writeFile(join(f.root, suiteFiles[0]!), held);

  const owner = async (f: typeof killed, running: ReturnType<typeof f.run>) => {
    const ended = new AbortController();

    void running.then(
      (result) =>
        ended.abort(
          new Error(
            'Vitest run ended without holding scratch:\n' + result.output,
          ),
        ),
      (error: unknown) => ended.abort(error),
    );

    let line: string | undefined;

    await written(
      f.markers,
      async () => {
        line = (await readFile(f.markers, 'utf8'))
          .split('\n')
          .find((line) => line.startsWith('held:'));

        return line !== undefined;
      },
      AbortSignal.any([signal, ended.signal]),
    );

    return JSON.parse(line!.slice('held:'.length)) as {
      directory: string;
      pid: number;
    };
  };

  let dying: ReturnType<typeof killed.run> | undefined;
  let surviving: ReturnType<typeof live.run> | undefined;

  try {
    dying = killed.run(signal);
    const dead = await owner(killed, dying);
    surviving = live.run(signal);
    const survivor = await owner(live, surviving);
    process.kill(dead.pid, 'SIGKILL');
    const failed = await dying;
    assert.equal(failed.code, 1, failed.output);
    assert.equal(existsSync(dead.directory), true);
    assert.equal(existsSync(survivor.directory), true);

    await writeFile(
      join(recovery.root, suiteFiles[0]!),
      `import { test } from 'vitest';
import { scratch } from './fixtures/scratch.js';
test('recovers a dead worker', async () => { await scratch('next-'); });
`,
    );

    const recovered = await recovery.run(signal);
    assert.equal(recovered.code, 0, recovered.output);
    assert.equal(existsSync(dirname(dead.directory)), false);
    assert.equal(existsSync(survivor.directory), true);
    await writeMarker(live.root, 'release');
    const finished = await surviving;
    assert.equal(finished.code, 0, finished.output);
    assert.equal(existsSync(dirname(survivor.directory)), false);
  } finally {
    for (const f of [killed, live]) await writeMarker(f.root, 'release');

    await Promise.allSettled([dying, surviving]);
  }
});

for (const failure of [false, true])
  test(`setup restores clocks and spies after resource cleanup in a ${failure ? 'failing' : 'passing'} case`, async ({
    signal,
  }) => {
    const f = await fixture(firstFile);

    await writeFile(
      join(f.root, suiteFiles[0]!),
      `import assert from 'node:assert/strict';
import { appendFileSync } from 'node:fs';
import { test, vi } from 'vitest';
import { eventLog, settled } from './fixtures/within.js';
const realDate = Date;
const target = { value: () => 'original' };
const report = value => appendFileSync(process.env.MARKERS, 'setup:' + JSON.stringify(value) + '\\n');
test('resource cleanup retains its mock state', async context => {
  vi.useFakeTimers({ toFake: ['Date'], now: 1000 });
  vi.spyOn(target, 'value').mockReturnValue('mocked');
  const leftover = eventLog().received(() => false, 'the leftover event');
  const done = settled(leftover);
  leftover.catch(error => report({phase:'leftover', message:error.message}));
  context.onTestFinished(() => report({phase:'resource', value:target.value(), now:Date.now(), pending:!done()}));
  ${failure ? "assert.fail('setup failure sentinel');" : ''}
});
test('the following case sees restored state', () => report({phase:'next', value:target.value(), sameDate:Date===realDate}));
`,
    );

    const result = await f.run(signal);
    assert.equal(result.code, failure ? 1 : 0, result.output);

    if (failure) assert.ok(result.output.includes('setup failure sentinel'));

    assert.deepEqual(
      result.markers
        .filter((line) => line.startsWith('setup:'))
        .map((line) => JSON.parse(line.slice('setup:'.length)) as unknown),
      [
        { phase: 'resource', value: 'mocked', now: 1000, pending: true },
        { phase: 'leftover', message: 'the leftover event timed out' },
        { phase: 'next', value: 'original', sameDate: true },
      ],
    );
  });

for (const [clock, toFake] of [
  ['Date', ['Date']],
  ['timeouts', ['setTimeout', 'clearTimeout']],
  ['intervals', ['setInterval', 'clearInterval']],
] as const)
  for (const failure of [false, true])
    test(`ordered cleanup restores ${clock} after a ${failure ? 'failing' : 'passing'} case`, async ({
      signal,
    }) => {
      const f = await fixture(firstFile);

      await writeFile(
        join(f.root, suiteFiles[0]!),
        `import assert from 'node:assert/strict';
import { appendFileSync } from 'node:fs';
import { test, vi } from 'vitest';
import { orderedCleanup } from './fixtures/cleanup.js';
const original = { Date, setTimeout, clearTimeout, setInterval, clearInterval };
const target = { value: () => 'original' };
const report = value => appendFileSync(process.env.MARKERS, 'ordered:' + JSON.stringify(value) + '\\n');
test('dependent resources close before restoration', context => {
  const cleanup = orderedCleanup(context.onTestFinished);
  vi.useFakeTimers({ toFake: ${JSON.stringify(toFake)}, now: 1000 });
  vi.spyOn(target, 'value').mockReturnValue('mocked');
  let firstClosed = false;
  let callbacks = 0;
  ${clock === 'Date' ? '' : `const timer = ${clock === 'timeouts' ? 'setTimeout' : 'setInterval'}(() => callbacks++, 20);`}
  cleanup(async () => {
    await new Promise(resolve => setImmediate(resolve));
    firstClosed = true;
    report({ phase: 'first', value: target.value() });
  });
  cleanup(() => {
    assert.equal(firstClosed, true, 'first resource must finish before the dependent release');
    ${clock === 'Date' ? '' : `${clock === 'timeouts' ? 'clearTimeout' : 'clearInterval'}(timer);`}
    vi.advanceTimersByTime(100);
    report({ phase: 'second', value: target.value(), callbacks });
  });
  ${failure ? "assert.fail('ordered cleanup sentinel');" : ''}
});
test('the following case sees restored globals', () => {
  for (const [name, value] of Object.entries(original)) assert.equal(globalThis[name], value, name);
  report({ phase: 'next', value: target.value() });
});
`,
      );

      const result = await f.run(signal);
      assert.equal(result.code, failure ? 1 : 0, result.output);

      if (failure)
        assert.ok(result.output.includes('ordered cleanup sentinel'));

      assert.deepEqual(
        result.markers
          .filter((line) => line.startsWith('ordered:'))
          .map((line) => JSON.parse(line.slice('ordered:'.length)) as unknown),
        [
          { phase: 'first', value: 'mocked' },
          { phase: 'second', value: 'mocked', callbacks: 0 },
          { phase: 'next', value: 'original' },
        ],
      );
    });

// two files over a one-worker pool make a suite-sized run
const suiteSized = vitest('run', '--maxWorkers=1');
const waiting = 'Waiting for another suite-sized test run';

type Running = Awaited<
  ReturnType<Awaited<ReturnType<typeof fixture>>['start']>
>;

async function finished(
  running: Running,
  markers: string,
  files: readonly string[] = suiteFiles,
) {
  const [code] = await running.closed;
  assert.equal(code, 0, running.output());

  assert.deepEqual(
    (await readFile(markers, 'utf8')).split('\n').filter(Boolean).sort(),
    files.flatMap((file) => [`${file}:start`, `${file}:end`]).sort(),
  );
}

// the gate's cap: a run of this many files skips the gate whatever its worker limit, and one more waits
const cap = process.platform === 'darwin' ? 12 : 8;

const files = (count: number) =>
  Array.from({ length: count }, (_, index) => `test/file-${index}.test.ts`);

test('a suite-sized run waits while another holds the gate and runs once the holder dies', async ({
  signal,
}) => {
  const holder = await fixture();
  const queued = await fixture();

  await writeFile(
    join(holder.root, suiteFiles[0]!),
    `import { appendFileSync } from 'node:fs';
import { marker } from './fixtures/native-markers.mjs';
import { test } from 'vitest';
test('holds the gate', async () => {
  appendFileSync(process.env.MARKERS, 'holding\\n');
  await marker('release');
});
`,
  );

  const holding = await holder.start(suiteSized);
  let waiter: Running | undefined;

  try {
    await written(
      holder.markers,
      async () => (await readFile(holder.markers, 'utf8')).includes('holding'),
      signal,
    );

    waiter = await queued.start(suiteSized, {
      WITCH_TEST_SUITE_GATE: holder.gate,
    });

    await waiter.waitFor(waiting, signal);
    assert.equal(await readFile(queued.markers, 'utf8'), '');
    await holding.stop();
    await finished(waiter, queued.markers);
  } finally {
    await writeMarker(holder.root, 'release');
    await holding.stop();
    await waiter?.stop();
  }
});

for (const [kind, selected, maxWorkers, env] of [
  [
    'a run at its worker limit below the platform cap',
    suiteFiles,
    '--maxWorkers=2',
    {},
  ],
  [
    'a run at the platform cap below its worker limit',
    files(cap),
    '--maxWorkers=18',
    {},
  ],
  [
    'a suite-sized run inside a gated run',
    suiteFiles,
    '--maxWorkers=1',
    { WITCH_TEST_SUITE_GATE_HELD: '1' },
  ],
] as const)
  test(`${kind} doesn't wait for a held gate`, async () => {
    const f = await fixture(selected);
    const lock = await openLocked(f.gate, constants.O_RDWR | constants.O_CREAT);
    const running = await f.start(vitest('run', maxWorkers), env);

    try {
      await finished(running, f.markers, selected);
      assert.equal(running.output().includes(waiting), false);
    } finally {
      await running.stop();
      await lock.close();
    }
  });

test('a run one file over the platform cap waits for a held gate below its worker limit', async ({
  signal,
}) => {
  const f = await fixture(files(cap + 1));
  const lock = await openLocked(f.gate, constants.O_RDWR | constants.O_CREAT);
  const running = await f.start(vitest('run', '--maxWorkers=18'));

  try {
    await running.waitFor(waiting, signal);
    assert.equal(await readFile(f.markers, 'utf8'), '');
  } finally {
    await running.stop();
    await lock.close();
  }
});

test('Ctrl-C ends a run waiting for the gate before its tests start', async ({
  signal,
}) => {
  const f = await fixture();
  const lock = await openLocked(f.gate, constants.O_RDWR | constants.O_CREAT);
  const running = await f.start(suiteSized);

  try {
    await running.waitFor(waiting, signal);
    process.kill(-running.group, 'SIGINT');
    const [code, interrupted] = await running.closed;
    assert.ok(code !== 0 || interrupted !== null, running.output());
    assert.equal(await readFile(f.markers, 'utf8'), '');
  } finally {
    await running.stop();
    await lock.close();
  }
});

test('a child-only fixture edit reruns the selected watch suite', async ({
  signal,
}) => {
  const f = await fixture();
  const child = join(f.root, 'test/fixtures/child.mjs');
  const ready = "process.stdout.write('ready');\n";
  await writeFile(child, ready);

  await writeFile(
    join(f.root, suiteFiles[0]!),
    `import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { test } from 'vitest';
test('observes the child result', () => {
  const result = spawnSync(process.execPath, [fileURLToPath(new URL('./fixtures/child.mjs', import.meta.url))], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  appendFileSync(process.env.MARKERS, 'watch:' + result.stdout + '\\n');
  assert.equal(result.stdout, 'ready', 'child fixture sentinel');
});
`,
  );

  // the first run can finish before the directory watcher starts delivering edits on macOS.
  await writeFile(
    join(f.root, 'watch.config.ts'),
    `import { once } from 'node:events';
import { join } from 'node:path';
import { mergeConfig } from 'vitest/config';
import config from './vitest.config';
export default mergeConfig(config, {
  server: { watch: { useFsEvents: false, usePolling: false } },
  plugins: [{
    name: 'wait-for-child-watch',
    async configureServer({ watcher, config }) {
      if (!config.server.watch) return;
      const dir = join(config.root, 'test/fixtures');
      if (!watcher.getWatched()[dir]?.includes('child.mjs')) await once(watcher, 'ready');
    },
  }],
});
`,
  );

  const watching = await f.start(
    vitest(
      '--config',
      'watch.config.ts',
      '--watch',
      suiteFiles[0]!,
      '--clearScreen=false',
    ),
  );

  const abort = () => process.stderr.write(watching.output());
  signal.addEventListener('abort', abort, { once: true });
  let offset = 0;

  async function completed(expected: 'PASS' | 'FAIL') {
    await watching.waitFor(
      'press h to show help, press q to quit',
      signal,
      offset,
    );

    const output = watching.output().slice(offset);
    assert.ok(output.includes(expected), output);

    if (expected === 'FAIL')
      assert.ok(output.includes('child fixture sentinel'), output);

    offset = watching.output().length;
  }

  try {
    await completed('PASS');
    await writeFile(child, "process.stdout.write('changed');\n");
    await completed('FAIL');
    await writeFile(child, ready);
    await completed('PASS');

    assert.deepEqual((await readFile(f.markers, 'utf8')).trim().split('\n'), [
      'watch:ready',
      'watch:changed',
      'watch:ready',
    ]);
  } finally {
    signal.removeEventListener('abort', abort);
    await watching.stop();
  }
});
