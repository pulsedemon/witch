import { execFileSync } from 'node:child_process';
import { symlink } from 'node:fs/promises';
import { delimiter, join } from 'node:path';
import { afterAll, beforeEach, vi } from 'vitest';
import { cleanScratch, scratch } from './scratch.js';
import { follow } from './within.js';

// commits would otherwise start git's background maintenance, which nothing under test relies on
const count = Number(process.env.GIT_CONFIG_COUNT) || 0;

Object.assign(process.env, {
  [`GIT_CONFIG_KEY_${count}`]: 'maintenance.auto',
  [`GIT_CONFIG_VALUE_${count}`]: 'false',
  GIT_CONFIG_COUNT: String(count + 1),
});

// each PATH directory before git's costs every git spawn a failed execve
const git = await scratch('witch-git-');

await symlink(
  execFileSync('/usr/bin/which', ['git'], { encoding: 'utf8' }).trim(),
  join(git, 'git'),
);

process.env.PATH = `${git}${delimiter}${process.env.PATH}`;

beforeEach((context) => {
  // a wait ends before the runner's timeout starts the case's teardown, and after its own cleanups once the case finishes
  const finished = new AbortController();
  const { timeout } = context.task;

  // a disabled runner timeout (`--testTimeout=0`) leaves the waits their fixed bounds
  follow(
    timeout > 0 && Number.isFinite(timeout)
      ? AbortSignal.any([
          context.signal,
          finished.signal,
          AbortSignal.timeout(Math.floor(timeout * 0.9)),
        ])
      : undefined,
  );

  context.onTestFinished(() => {
    finished.abort();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });
});

afterAll(cleanScratch);
