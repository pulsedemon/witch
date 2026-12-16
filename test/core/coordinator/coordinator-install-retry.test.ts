import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { watch } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test, vi } from 'vitest';
import { identifyProcess } from '../../../src/persistence/process.js';
import {
  refreshInstall,
  retryDue,
} from '../../../src/core/repository/install-refresh.js';
import { watchMerges } from '../../../src/core/repository/merge-watch.js';
import type { MergeCleanup } from '../../../src/core/repository/merged.js';
import {
  activity,
  fixture,
  notices,
  when,
} from '../../fixtures/coordinator.js';
import { record } from '../../fixtures/store.js';
import type { RegisterCleanup } from '../../fixtures/cleanup.js';
import {
  answerTurns,
  ask,
  owners,
  refreshed,
  stored,
} from '../../fixtures/coordinator-peer-requests.js';
import { git } from '../../fixtures/git.js';
import { mergedOrigin, pullRequest, withGit } from '../../fixtures/merged.js';
import { exists } from '../../fixtures/within.js';

async function watched(register: RegisterCleanup, script = '') {
  const { coordinator, root, store, project } = await fixture();
  const { origin, tip } = await mergedOrigin(root, project);
  const install = join(root, 'install');
  await git(root, 'clone', '-q', origin, install);
  const previousPath = process.env.PATH;

  register(async () => {
    vi.useRealTimers();
    await coordinator.close();

    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
  });

  const bin = join(root, 'bin');
  const calls = join(root, 'pnpm-calls');
  await mkdir(bin);

  await writeFile(
    join(bin, 'pnpm'),
    `#!/bin/sh\nprintf '%s\\n' "$*" >> '${calls}'\n${script}\n`,
    { mode: 0o755 },
  );

  process.env.PATH = `${bin}:${previousPath}`;
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });

  register(
    watchMerges(
      { snapshot: undefined, subscribe: () => () => {}, unfollow: () => {} },
      coordinator,
      install,
    ),
  );

  const fire = async () => {
    vi.advanceTimersByTime(30_000);
    await when(coordinator, () => coordinator.snapshot.phase === 'cleaning');
    await when(coordinator, () => coordinator.snapshot.phase === 'idle');
  };

  return { coordinator, root, store, tip, install, calls, fire };
}

async function recorded(register: RegisterCleanup, script = '') {
  const session = await watched(register, script);
  const { install } = session;
  await git(install, 'switch', '-q', '-c', 'elsewhere');

  await refreshInstall(install, 'main', async () =>
    assert.fail('off the base'),
  );

  await git(install, 'switch', '-q', 'main');

  return session;
}

test('a running Witch rebuilds a recorded checkout as a cleaning operation once it is clean on its base', async (t) => {
  const { coordinator, install, calls, fire } = await recorded(
    t.onTestFinished,
  );

  await fire();

  assert.deepEqual(notices(coordinator), [
    `Rebuilt Witch at ${await git(install, 'rev-parse', '--short', 'HEAD')}, for its next start.`,
  ]);

  assert.equal(coordinator.snapshot.error, undefined);

  assert.equal(
    await readFile(calls, 'utf8'),
    'install --frozen-lockfile\nbuild\n',
  );

  assert.equal(await retryDue(install), undefined);
});

test("a recorded rebuild that fails posts its failure without becoming the conversation's error", async (t) => {
  const { coordinator, install, fire } = await recorded(
    t.onTestFinished,
    'exit 1',
  );

  await fire();
  await when(coordinator, () => notices(coordinator).length > 0);
  const [failure, ...rest] = notices(coordinator);
  assert.deepEqual(rest, []);

  assert.ok(
    failure!.startsWith(`Witch's checkout at ${install} wasn't rebuilt:`),
  );

  assert.equal(coordinator.snapshot.error, undefined);
  assert.equal(await retryDue(install), undefined);
});

test('closing stops a recorded rebuild in flight and leaves it recorded', async (t) => {
  const { coordinator, install, root } = await recorded(
    t.onTestFinished,
    `exec "${process.execPath}" -e "require('node:fs').watch('.')"`,
  );

  const running = Promise.withResolvers<void>();

  const watcher = watch(root, (_, file) => {
    if (file === 'pnpm-calls') running.resolve();
  });

  t.onTestFinished(() => watcher.close());
  vi.advanceTimersByTime(30_000);
  await running.promise;
  await coordinator.close();
  assert.deepEqual(notices(coordinator), []);
  assert.equal(await retryDue(install), 'main');
});

test('a resumed cleanup whose refresh is skipped settles, leaving the rebuild to the record', async (t) => {
  const { coordinator, tip, install } = await watched(t.onTestFinished);
  await git(install, 'switch', '-q', '-c', 'elsewhere');
  const progress: MergeCleanup = { install: {} };

  assert.equal(
    await coordinator.cleanUpMerge(pullRequest(tip), install, progress),
    true,
  );

  assert.equal(
    notices(coordinator).at(-1),
    `Witch's checkout at ${install} isn't clean on main, so it wasn't rebuilt. Witch rebuilds it once it is clean on main.`,
  );

  await git(install, 'switch', '-q', 'main');
  assert.equal(await retryDue(install), 'main');
});

test('merge cleanup and the timer leave an install with an active peer alone until its turn ends', async (t) => {
  const { coordinator, tip, store, install, calls, fire } = await watched(
    t.onTestFinished,
  );

  const peer = await store.create(record(randomUUID(), install));
  t.onTestFinished(() => peer.close());
  peer.record.activity = activity();
  peer.record.process = await identifyProcess(process.pid);
  await peer.save(peer.record);
  assert.equal(await coordinator.cleanUpMerge(pullRequest(tip), install), true);
  const held = notices(coordinator);
  assert.match(held.at(-1)!, /another Witch conversation has a turn running/);
  await fire();
  assert.deepEqual(notices(coordinator), held);
  assert.equal(await exists(calls), false);
  assert.equal(await retryDue(install), 'main');
  delete peer.record.activity;
  await peer.save(peer.record);
  await fire();

  assert.equal(
    await readFile(calls, 'utf8'),
    'install --frozen-lockfile\nbuild\n',
  );

  assert.equal(await retryDue(install), undefined);
});

test('an install fetch failure at merge time leaves the conversation ready to retry', async (t) => {
  const { coordinator, tip, install, calls, fire } = await watched(
    t.onTestFinished,
  );

  await git(install, 'config', 'remote.origin.uploadpack', 'false');
  assert.equal(await coordinator.cleanUpMerge(pullRequest(tip), install), true);
  assert.equal(coordinator.snapshot.error, undefined);
  assert.match(notices(coordinator).at(-1)!, /Witch will retry the fetch\./);
  assert.equal(await retryDue(install), 'main');
  assert.equal(await exists(calls), false);
  await git(install, 'config', '--unset', 'remote.origin.uploadpack');
  await fire();
  assert.match(notices(coordinator).at(-1)!, /^Rebuilt Witch at /);
  assert.equal(await retryDue(install), undefined);
});

test('a retry after a failed turn keeps a peer answer held until the next prompt', async (t) => {
  const { f, a, b, claim } = await owners(t.onTestFinished);
  b.a.failNext = true;
  await b.coordinator.send('fail');
  const pending = await ask(a, claim, 'Which branch?');
  await refreshed(b);
  const install = join(f.root, 'install');
  const origin = join(f.root, 'install.git');
  await git(f.root, 'init', '--bare', origin);
  await git(f.root, 'clone', origin, install);
  await git(install, 'commit', '--allow-empty', '-m', 'base');
  await git(install, 'push', '-u', 'origin', 'main');
  await git(install, 'switch', '-c', 'elsewhere');
  await refreshInstall(install, 'main');
  await git(install, 'switch', 'main');
  await git(install, 'config', 'remote.origin.uploadpack', 'false');
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });

  t.onTestFinished(() => {
    vi.useRealTimers();
  });

  const stop = watchMerges(
    { snapshot: undefined, subscribe: () => () => {}, unfollow: () => {} },
    b.coordinator,
    install,
  );

  t.onTestFinished(stop);
  vi.advanceTimersByTime(30_000);

  await when(b.coordinator, () =>
    notices(b.coordinator).some((text) => text.includes('retry the fetch')),
  );

  stop();
  vi.useRealTimers();
  await refreshed(b);
  assert.equal((await stored(f, pending)).attemptedAt, undefined);
  assert.equal(answerTurns(b).length, 0);
  await b.coordinator.send('next');

  await when(
    b.coordinator,
    () =>
      answerTurns(b).length === 1 && b.coordinator.snapshot.phase === 'idle',
  );

  assert.deepEqual(
    b.a.inputs.map(({ prompt, author }) => (author ? 'answer' : prompt)),
    ['fail', 'next', 'answer'],
  );
});

test('a recurring ref conflict gets one notice and leaves the timer free to rebuild', async (t) => {
  const { coordinator, root, install, fire, calls } = await recorded(
    t.onTestFinished,
  );

  const fetches = join(root, 'fetches');
  const diagnostic = `error: cannot lock ref 'refs/remotes/origin/main': is at ${'a'.repeat(40)} but expected ${'b'.repeat(40)}\n`;

  await withGit(
    join(root, 'conflict'),
    ['fetch'],
    `
writeFileSync(${JSON.stringify(fetches)}, 'x', {flag:'a'});
process.stderr.write(${JSON.stringify(diagnostic)});
process.exit(1);
`,
    async () => {
      await fire();
      await when(coordinator, () => notices(coordinator).length > 0);
      await fire();
      assert.equal(await readFile(fetches, 'utf8'), 'xx');
      assert.equal(coordinator.snapshot.error, undefined);
      assert.equal(await exists(calls), false);
      assert.equal(await retryDue(install), 'main');
      assert.equal(notices(coordinator).length, 1);
      assert.match(notices(coordinator)[0]!, /cannot lock ref/);
    },
  );

  await fire();

  assert.equal(
    await readFile(calls, 'utf8'),
    'install --frozen-lockfile\nbuild\n',
  );

  assert.equal(notices(coordinator).length, 2);
  assert.equal(await retryDue(install), undefined);
});
