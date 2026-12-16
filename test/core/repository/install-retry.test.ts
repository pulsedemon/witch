import assert from 'node:assert/strict';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'vitest';
import {
  refreshInstall,
  retryDue,
  retryRefresh,
} from '../../../src/core/repository/install-refresh.js';
import type { Run } from '../../../src/core/repository/repository.js';
import { scratch } from '../../fixtures/scratch.js';
import { merged } from '../../fixtures/merged.js';
import { git } from '../../fixtures/git.js';
import { configureGitEnvironment } from '../../fixtures/merged-environment.js';
import { within } from '../../fixtures/within.js';

configureGitEnvironment();

async function installed() {
  const { root, origin } = await merged({ 'a.txt': 'a\n' });
  const install = join(root, 'install');
  await git(root, 'clone', origin, install);
  const calls: string[] = [];

  const run: Run = async (_, args) => {
    calls.push(args[0]!);

    return { stdout: '' };
  };

  /** the bases the install's Git directory records as wanted. */
  const recorded = async () => {
    const directory = join(install, '.git');

    const names = (await readdir(directory)).filter((name) =>
      name.startsWith('witch-refresh-pending.'),
    );

    return Promise.all(
      names.map((name) => readFile(join(directory, name), 'utf8')),
    ).then((bases) => bases.sort());
  };

  const rebuilt = async () =>
    `Rebuilt Witch at ${await git(install, 'rev-parse', '--short', 'HEAD')}, for its next start.`;

  return { origin, install, calls, run, recorded, rebuilt };
}

const skipped = (install: string, base = 'main') =>
  `Witch's checkout at ${install} isn't clean on ${base}, so it wasn't rebuilt. Witch rebuilds it once it is clean on ${base}.`;

test('a skipped refresh is recorded, comes due once the checkout is clean on its base, and a retry that builds clears it', async () => {
  const { install, calls, run, recorded, rebuilt } = await installed();
  assert.equal(await retryDue(install), undefined);
  await writeFile(join(install, 'a.txt'), 'changed\n');
  assert.equal(await refreshInstall(install, 'main', run), skipped(install));
  assert.deepEqual(await recorded(), ['main']);
  assert.equal(await retryDue(install), undefined, 'a changed checkout');
  await git(install, 'checkout', '--', 'a.txt');
  await git(install, 'switch', '-c', 'elsewhere');
  assert.equal(await retryDue(install), undefined, 'off the base');
  await git(install, 'switch', 'main');
  assert.equal(await retryDue(install), 'main');
  assert.deepEqual(calls, []);
  const posted: string[] = [];
  const { signal } = new AbortController();

  assert.equal(
    await retryRefresh(
      install,
      'main',
      signal,
      (text) => posted.push(text),
      run,
    ),
    undefined,
  );

  assert.deepEqual(posted, [await rebuilt()]);
  assert.deepEqual(calls, ['install', 'build']);
  assert.deepEqual(await recorded(), []);
  assert.equal(await retryDue(install), undefined);
});

test('a retry that finds the checkout changed again posts nothing and stays recorded', async () => {
  const { install, calls, run, recorded } = await installed();
  await writeFile(join(install, 'a.txt'), 'changed\n');
  await refreshInstall(install, 'main', run);
  const posted: string[] = [];
  const { signal } = new AbortController();

  assert.equal(
    await retryRefresh(
      install,
      'main',
      signal,
      (text) => posted.push(text),
      run,
    ),
    undefined,
  );

  assert.deepEqual(posted, []);
  assert.deepEqual(calls, []);
  assert.deepEqual(await recorded(), ['main']);
});

test('without a record the probe runs no git command', async () => {
  const root = await scratch('witch-retry-probe-');
  // not a repository, so any git command there fails
  await mkdir(join(root, '.git'));
  assert.equal(await retryDue(root), undefined);
  await writeFile(join(root, '.git', 'witch-refresh-pending.0'), 'main');
  await assert.rejects(retryDue(root));
});

test('each base keeps its own record, and a build clears only the base it built', async () => {
  const { install, run, recorded, rebuilt } = await installed();
  await git(install, 'push', 'origin', 'main:release');
  await git(install, 'fetch');
  await git(install, 'switch', '-c', 'elsewhere');
  assert.equal(await refreshInstall(install, 'main', run), skipped(install));

  assert.equal(
    await refreshInstall(install, 'release', run),
    skipped(install, 'release'),
  );

  assert.deepEqual(await recorded(), ['main', 'release']);
  await git(install, 'switch', 'release');
  assert.equal(await retryDue(install), 'release');
  assert.equal(await refreshInstall(install, 'release', run), await rebuilt());
  assert.deepEqual(await recorded(), ['main']);
  assert.equal(await retryDue(install), undefined);
  await git(install, 'switch', 'main');
  assert.equal(await retryDue(install), 'main');
});

test("a refresh that joins another base's rebuild keeps its own base recorded", async () => {
  const { install, recorded, rebuilt } = await installed();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();

  const building = refreshInstall(install, 'main', async () => {
    entered.resolve();
    await release.promise;

    return { stdout: '' };
  });

  await entered.promise;
  const waiting = Promise.withResolvers<void>();

  const joining = refreshInstall(
    install,
    'release',
    () => Promise.reject(new Error('the joiner ran its own build')),
    { notice: () => waiting.resolve() },
  );

  await within(waiting.promise, 5000, "the joiner's waiting notice");
  release.resolve();
  assert.equal(await building, await rebuilt());
  assert.equal(await joining, await rebuilt());
  assert.deepEqual(await recorded(), ['release']);
});

test('a retry whose build fails after its install returns the failure, posts nothing and is not recorded again', async () => {
  const { install, recorded } = await installed();
  await git(install, 'switch', '-c', 'elsewhere');

  await refreshInstall(install, 'main', () =>
    Promise.reject(new Error('unused')),
  );

  await git(install, 'switch', 'main');
  const posted: string[] = [];

  assert.equal(
    await retryRefresh(
      install,
      'main',
      new AbortController().signal,
      (text) => posted.push(text),
      (_, args) =>
        args[0] === 'build'
          ? Promise.reject(new Error('Command failed: pnpm build'))
          : Promise.resolve({ stdout: '' }),
    ),
    `Witch's checkout at ${install} wasn't rebuilt: Command failed: pnpm build`,
  );

  assert.deepEqual(posted, []);
  assert.deepEqual(await recorded(), []);
});

test('an interrupted retry returns nothing, posts nothing and stays recorded', async () => {
  const { install, run, recorded } = await installed();
  await git(install, 'switch', '-c', 'elsewhere');
  await refreshInstall(install, 'main', run);
  await git(install, 'switch', 'main');
  const abort = new AbortController();
  const entered = Promise.withResolvers<void>();
  const posted: string[] = [];

  const retry = retryRefresh(
    install,
    'main',
    abort.signal,
    (text) => posted.push(text),
    () => {
      entered.resolve();

      return new Promise((_, reject) =>
        abort.signal.addEventListener('abort', () =>
          reject(abort.signal.reason as Error),
        ),
      );
    },
  );

  await entered.promise;
  abort.abort();
  assert.equal(await retry, undefined);
  assert.deepEqual(posted, []);
  assert.deepEqual(await recorded(), ['main']);
  assert.equal(await retryDue(install), 'main');
});

const retried = (install: string, run: Run, posted: string[] = []) =>
  retryRefresh(
    install,
    'main',
    new AbortController().signal,
    (text) => posted.push(text),
    run,
  );

test('a retry of a record another Witch already settled runs nothing and records nothing', async () => {
  const { install, calls, run, recorded } = await installed();
  const posted: string[] = [];
  assert.equal(await retried(install, run, posted), undefined);
  assert.deepEqual(posted, []);
  assert.deepEqual(calls, []);
  assert.deepEqual(await recorded(), []);
});

test('a retry whose fetch fails stays recorded, and one whose fast-forward fails does not', async () => {
  const { origin, install, calls, run, recorded } = await installed();
  await git(install, 'switch', '-c', 'elsewhere');
  await refreshInstall(install, 'main', run);
  await git(install, 'switch', 'main');
  await git(install, 'remote', 'set-url', 'origin', join(install, 'absent'));

  assert.match(
    (await retried(install, run)) ?? '',
    /^Witch's checkout at .* wasn't rebuilt:/,
  );

  assert.deepEqual(await recorded(), ['main']);
  await git(install, 'remote', 'set-url', 'origin', origin);
  // a local commit the base doesn't have, beside one it gained, so the checkout can't fast-forward
  await git(install, 'commit', '--allow-empty', '-m', 'local');
  await git(install, 'push', 'origin', 'HEAD~1:refs/heads/side');
  await git(install, 'switch', '-c', 'ahead', 'HEAD~1');
  await git(install, 'commit', '--allow-empty', '-m', 'remote');
  await git(install, 'push', 'origin', 'ahead:main');
  await git(install, 'switch', 'main');

  assert.match(
    (await retried(install, run)) ?? '',
    /^Witch's checkout at .* wasn't rebuilt:/,
  );

  assert.deepEqual(await recorded(), []);
  assert.deepEqual(calls, []);
});

test('a refresh stopped before it starts is still recorded', async () => {
  const { install, run, recorded } = await installed();
  const abort = new AbortController();
  abort.abort();

  await assert.rejects(
    refreshInstall(install, 'main', run, { signal: abort.signal }),
    (error) => error === abort.signal.reason,
  );

  assert.deepEqual(await recorded(), ['main']);
});

test('a resumed refresh whose record another Witch settled reports that without building', async () => {
  const { install, calls, run, recorded } = await installed();
  const progress = { recorded: true };
  const text = await refreshInstall(install, 'main', run, { progress });

  assert.equal(
    text,
    `The recorded rebuild of Witch's checkout at ${install} was already attempted.`,
  );

  assert.deepEqual(progress, { recorded: true, result: text });
  assert.deepEqual(calls, []);
  assert.deepEqual(await recorded(), []);
});
