import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  appendFile,
  chmod,
  link,
  lstat,
  mkdir,
  readFile,
  readdir,
  realpath,
  rename,
  stat,
  symlink,
  truncate,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { setImmediate } from 'node:timers/promises';
import { Worker } from 'node:worker_threads';
import { test, vi } from 'vitest';
import { NativeStopTimeout } from '../../../src/agents/shutdown.js';
import * as command from '../../../src/core/repository/command.js';
import { captureRequest } from '../../../src/core/review/request-binding.js';
import { localReferences } from '../../../src/core/review/review-checks.js';
import * as files from '../../../src/persistence/open-file.js';
import {
  captureScreen,
  gitDirectories,
  reviewContext,
} from '../../../src/core/review/review-context.js';
import { snapshotTargets } from '../../../src/core/review/review-files.js';
import { git } from '../../fixtures/coordination.js';
import { scratch } from '../../fixtures/scratch.js';

vi.mock('node:fs/promises', { spy: true });

test.for([
  'realpath',
  'target open',
  'listing stat',
  'failed Git shutdown',
] as const)(
  'cancelling admission releases filesystem waits and still joins Git (%s)',
  async (kind) => {
    const cwd = await scratch('review-capture-');
    const control = await scratch('review-control-');
    await git('init', '-q', cwd);
    await writeFile(join(cwd, 'plan.md'), 'review me');
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();

    const stall = async () => {
      entered.resolve();
      await release.promise;

      throw new Error('late read');
    };

    if (kind === 'realpath') vi.mocked(realpath).mockImplementationOnce(stall);
    else if (kind === 'target open')
      vi.spyOn(files, 'openWithoutSymlinks').mockImplementationOnce(stall);
    else vi.mocked(lstat).mockImplementationOnce(stall);

    if (kind === 'failed Git shutdown') {
      const output = new PassThrough();
      const finished = Promise.withResolvers<void>();
      output.write('plan.md\0');

      vi.spyOn(command, 'streamCommand').mockReturnValueOnce({
        input: new PassThrough(),
        output,
        finished: finished.promise,
        async close() {
          output.destroy();
          finished.reject(new NativeStopTimeout());
          await finished.promise;
        },
      });
    }

    const stop = new AbortController();

    const capture = captureRequest(
      { cwd, tipped: false, deadline: Date.now() + 60_000 },
      stop.signal,
      { argument: 'plan.md', control },
    );

    try {
      await Promise.race([
        entered.promise,
        capture.value.then(() => assert.fail('capture ended before the read')),
      ]);

      stop.abort(new Error('cancelled'));

      if (kind === 'failed Git shutdown')
        await assert.rejects(capture.cleanup, NativeStopTimeout);
      else {
        await assert.rejects(
          capture.value,
          (error) => error === stop.signal.reason,
        );

        await capture.cleanup;
      }
    } finally {
      release.resolve();
    }
  },
);

test('cancelling a Markdown reference scan joins the worker before admission ends', async (t) => {
  const root = await scratch('review-scan-');
  const text = '[guide](guide.md)\n\n'.repeat(12000);
  const stop = new AbortController();
  const reason = new Error('review interrupted');
  const terminate = vi.spyOn(Worker.prototype, 'terminate');

  const scan = localReferences(
    root,
    root,
    {
      texts: { 'plan.md': text },
      canonical: { [join(root, 'plan.md')]: text },
    },
    AbortSignal.any([t.signal, stop.signal]),
  );

  const rejected = assert.rejects(scan, (error) => error === reason);
  await setImmediate();
  stop.abort(reason);
  await rejected;
  const [worker] = terminate.mock.contexts;
  assert.ok(worker instanceof Worker);
  assert.equal(worker.threadId, -1);
});

test.for(['ignored', 'patch'] as const)(
  'admission charges targets together even without a copy entry (%s)',
  async (kind) => {
    const root = await scratch('review-source-');
    const control = await scratch('review-control-');
    await git('init', '-q', root);
    await writeFile(join(root, '.gitignore'), 'large\n');
    await writeFile(join(root, 'first'), 'x');
    const large = join(root, 'large');
    await writeFile(large, '');
    await truncate(large, 256 * 1024 * 1024);

    await assert.rejects(
      captureScreen(
        root,
        'first large',
        kind === 'patch',
        control,
        new AbortController().signal,
      ),
      /256 MiB limit/,
    );
  },
);

test('a target that grows after open is read only up to the checked size plus one byte', async () => {
  const root = await scratch('review-source-');
  const control = await scratch('review-control-');
  const path = join(root, 'target');
  await git('init', '-q', root);
  await writeFile(path, 'small');
  const open = files.openWithoutSymlinks;
  const sizes: number[] = [];

  vi.spyOn(files, 'openWithoutSymlinks').mockImplementation(async (...args) => {
    const file = await open(...args);
    const read = file.read;

    vi.spyOn(file, 'read').mockImplementationOnce(async (...args) => {
      await appendFile(path, 'longer contents');
      const buffer: unknown = args[0];
      assert.ok(Buffer.isBuffer(buffer));
      sizes.push(buffer.length);

      return Reflect.apply(read, file, args);
    });

    return file;
  });

  await assert.rejects(
    captureScreen(root, 'target', false, control, new AbortController().signal),
    /target changed while being read/,
  );

  assert.deepEqual(sizes, [6]);
});

async function copy(root: string) {
  const directory = await scratch('review-stage-');
  const signal = new AbortController().signal;

  const context = reviewContext({
    root,
    directory,
    git: await gitDirectories(root, signal),
    control: join(root, 'control'),
    number: 1,
    feedback: false,
    signal,
  });

  assert.ok(context);
  await context.stage(await snapshotTargets(root, [], [root]), () => {});

  return context.directory;
}

test('a copy excludes links, deleted files, ignored files, control and an embedded Git directory', async () => {
  const root = await scratch('review-source-');
  const file = (name: string) => join(root, name);
  await git('init', '-q', '--separate-git-dir', file('metadata'), root);
  await mkdir(file('nested'));
  await writeFile(file('nested/tracked'), 'original');
  await writeFile(file('removed'), 'removed');
  await git('-C', root, 'add', 'nested/tracked', 'removed');
  await unlink(file('removed'));
  const outside = await scratch('review-outside-');
  await rename(file('nested'), join(outside, 'nested'));
  await symlink(join(outside, 'nested'), file('nested'));
  await mkdir(file('control'));
  await writeFile(file('control/hidden'), 'control');
  await writeFile(file('.gitignore'), 'ignored\n');
  await writeFile(file('ignored'), 'hidden');
  await writeFile(file('other'), 'hard link');
  await link(file('other'), file('second'));
  await writeFile(file('script'), 'run');
  await chmod(file('script'), 0o700);
  await symlink('script', file('link'));
  const staged = await copy(root);
  assert.deepEqual((await readdir(staged)).sort(), ['.gitignore', 'script']);
  assert.equal(await readFile(join(staged, 'script'), 'utf8'), 'run');
  assert.equal((await stat(join(staged, 'script'))).mode & 0o777, 0o500);
});

test('two unmerged index stages give reviewers one working file', async () => {
  const root = await scratch('review-conflict-');
  await git('init', '-q', root);
  const file = join(root, 'conflict');
  await writeFile(file, 'working');

  const hash = (
    await git('-C', root, 'hash-object', '-w', 'conflict')
  ).stdout.trim();

  const update = spawnSync(
    'git',
    ['-C', root, 'update-index', '--index-info'],
    {
      input: [2, 3]
        .map((stage) => `100644 ${hash} ${stage}\tconflict\n`)
        .join(''),
    },
  );

  assert.equal(update.status, 0, update.stderr.toString());

  assert.equal(
    (await git('-C', root, 'ls-files')).stdout,
    'conflict\nconflict\n',
  );

  assert.equal(
    await readFile(join(await copy(root), 'conflict'), 'utf8'),
    'working',
  );
});
