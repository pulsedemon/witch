import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test, vi } from 'vitest';
import type { Coordinator } from '../../../src/core/coordinator.js';
import {
  refreshInstall,
  retryDue,
} from '../../../src/core/repository/install-refresh.js';
import { watchMerges } from '../../../src/core/repository/merge-watch.js';
import type { MergeCleanup } from '../../../src/core/repository/merged.js';
import { fixture, notices } from '../../fixtures/coordinator.js';
import { git } from '../../fixtures/git.js';
import { mergedOrigin, pullRequest } from '../../fixtures/merged.js';
import { exists, until } from '../../fixtures/within.js';

/**
 * an install checkout whose refresh was skipped off its base and that is back clean on it, a `pnpm` on the path
 * running `script`, and a watch whose 30 s timer `fire` advances.
 */
async function recorded(
  register: (cleanup: () => Promise<void> | void) => void,
  script: string,
) {
  const { coordinator, root } = await fixture();
  const previousPath = process.env.PATH;

  register(async () => {
    vi.useRealTimers();
    await coordinator.close();

    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
  });

  const origin = join(root, 'origin.git');
  const install = join(root, 'install');
  await git(root, 'init', '-q', '--bare', origin);
  await git(root, 'clone', '-q', origin, install);
  await git(install, 'commit', '-q', '--allow-empty', '-m', 'base');
  await git(install, 'push', '-q', '-u', 'origin', 'main');
  await git(install, 'switch', '-q', '-c', 'elsewhere');

  await refreshInstall(install, 'main', () =>
    Promise.reject(new Error('a skipped refresh ran a command')),
  );

  await git(install, 'switch', '-q', 'main');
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

  return {
    coordinator,
    install,
    calls,
    fire: () => vi.advanceTimersByTime(30_000),
  };
}

const phases = (coordinator: Coordinator) => {
  const seen = new Set<string>();
  coordinator.subscribe(() => seen.add(coordinator.snapshot.phase));

  return seen;
};

test('a running Witch rebuilds a recorded checkout as a cleaning operation once it is clean on its base', async (t) => {
  const { coordinator, install, calls, fire } = await recorded(
    t.onTestFinished,
    '',
  );

  const seen = phases(coordinator);
  fire();
  await until('the rebuild notice', () => notices(coordinator).length > 0);

  assert.deepEqual(notices(coordinator), [
    `Rebuilt Witch at ${await git(install, 'rev-parse', '--short', 'HEAD')}, for its next start.`,
  ]);

  assert.ok(seen.has('cleaning'));
  await until('idle', () => coordinator.snapshot.phase === 'idle');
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

  fire();
  await until('the failure notice', () => notices(coordinator).length > 0);
  await until('idle', () => coordinator.snapshot.phase === 'idle');
  const [failure, ...rest] = notices(coordinator);
  assert.deepEqual(rest, []);

  assert.ok(
    failure!.startsWith(`Witch's checkout at ${install} wasn't rebuilt:`),
  );

  assert.equal(coordinator.snapshot.error, undefined);
  assert.equal(await retryDue(install), undefined);
});

test('closing stops a recorded rebuild in flight and leaves it recorded', async (t) => {
  const { coordinator, install, calls, fire } = await recorded(
    t.onTestFinished,
    'while :; do sleep 0.05; done',
  );

  fire();
  await until('the held install', () => exists(calls));
  await coordinator.close();
  assert.deepEqual(notices(coordinator), []);
  assert.equal(await retryDue(install), 'main');
});

test('a resumed cleanup whose refresh is skipped settles, leaving the rebuild to the record', async () => {
  const { coordinator, root, project } = await fixture();

  try {
    const { origin, tip } = await mergedOrigin(root, project);
    const install = join(root, 'install');
    await git(root, 'clone', '-q', origin, install);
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
  } finally {
    await coordinator.close();
  }
});
