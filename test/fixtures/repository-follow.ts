import { execFile } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { vi } from 'vitest';
import { RepositoryWatch } from '../../src/core/repository/repository.js';
import type { Repository } from '../../src/core/repository/repository.js';
import type { RegisterCleanup } from './cleanup.js';
import { view } from './repository.js';

/** `gh pr view` output for pull request #7 from `feat/x`, or `number` from `branch`, merged at `mergedAt` when merged. */
export const pr = (
  state: string,
  fields: {
    number?: number;
    branch?: string;
    url?: string;
    mergedAt?: string;
  } = {},
) => {
  const number = fields.number ?? 7;

  return view({
    number,
    url: fields.url ?? `https://x.test/${number}`,
    headRefName: fields.branch ?? 'feat/x',
    state,
    statusCheckRollup: [],
    ...(state === 'MERGED'
      ? { mergedAt: fields.mergedAt ?? '2026-11-16T00:00:00Z' }
      : {}),
  });
};

/** how `gh pr view` fails when it finds no pull request, an answer like any other. */
export const none = (name: string) =>
  Object.assign(new Error('Command failed: gh pr view'), {
    code: 1,
    stderr: `no pull requests found for branch "${name}"\n`,
  });

/** a failure `gh` itself can give, which waits for the next read. */
export const unavailable = () =>
  Object.assign(new Error('Command failed: gh pr view\nHTTP 502'), { code: 1 });

export const timedOut = () =>
  Object.assign(new Error('Timed out after 30000 ms: Command failed: gh'), {
    killed: true,
    signal: 'SIGTERM',
    code: null,
  });

type Answer = string | Error | Promise<string>;

const execute = promisify(execFile);

/** what the watch runs to stamp the Git config, rather than to read status or `@{-1}`. */
const stamping = (args: string[]) =>
  args[0] === 'var' ||
  (args[0] === 'rev-parse' && args.includes('--show-toplevel')) ||
  (args[0] === 'config' && args.includes('--get-regexp'));

/**
 * a polling watch over `/work` on `feat/x`, at a faked time of 0. `answer` gets `gh pr view`'s selector, '' for the
 * checked-out branch's own read, and the branch checked out when it ran.
 */
export function harness(
  register: RegisterCleanup,
  answer: (selector: string, branch: string) => Answer,
  {
    branch = 'feat/x',
    previous,
    project,
    checks = async () => '{}',
    config,
    push = {},
    base,
  }: {
    branch?: string;
    /** what `@{-1}` answers, or how asking fails. unset, there is no previous branch. */
    previous?: string | (() => string);
    project?: () => Promise<string>;
    checks?: () => Promise<string>;
    /** a real checkout whose Git config the watch stamps; unset, stamping fails. */
    config?: string;
    /** each branch's push remote, given as its URL. */
    push?: Record<string, string>;
    /** what `gh repo view` names as the base repository. unset, reading it fails. */
    base?: string;
  } = {},
) {
  vi.useRealTimers();

  vi.useFakeTimers({
    toFake: ['setInterval', 'clearInterval', 'Date'],
    now: 0,
  });

  const state = { branch, status: true };
  const reads: string[] = [];
  let baseReads = 0;
  const published: Repository[] = [];

  const watch = new RepositoryWatch(
    '/work',
    async (command, args, { env }) => {
      if (command === 'git' && stamping(args)) {
        if (config === undefined)
          throw Object.assign(new Error('Command failed: git'), { code: 128 });

        return execute('git', args, { cwd: config, env });
      }

      if (command === 'gh' && args[0] === 'api')
        return { stdout: await checks() };

      if (command === 'gh' && args[0] === 'repo') {
        baseReads++;

        if (base === undefined) throw new Error('the base was read');

        return { stdout: `${base}\n` };
      }

      if (args[0] === 'for-each-ref')
        return {
          stdout: Object.entries(push)
            .map(([name, url]) => `refs/heads/${name}\0${url}\n`)
            .join(''),
        };

      if (args[0] === 'ls-remote') return { stdout: `${args.at(-1)}\n` };

      if (command === 'gh') {
        const selector = args[2] === '--json' ? '' : args[2]!;
        reads.push(selector);
        const result = await answer(selector, state.branch);

        if (result instanceof Error) throw result;

        return { stdout: result };
      }

      if (args[0] === 'rev-parse') {
        if (previous === undefined)
          throw Object.assign(new Error('Command failed: git rev-parse'), {
            code: 1,
          });

        return {
          stdout: `${typeof previous === 'function' ? previous() : previous}\n`,
        };
      }

      if (args[0] === 'config') return { stdout: '' };

      if (!state.status)
        throw Object.assign(new Error('fatal: unable to read index'), {
          code: 128,
        });

      return { stdout: `# branch.head ${state.branch}\n` };
    },
    project,
  );

  register(() => watch.close());

  watch.subscribe(() => {
    if (watch.snapshot) published.push(watch.snapshot);
  });

  const step = () => vi.advanceTimersByTimeAsync(5000);

  return {
    watch,
    state,
    published,
    step,
    /** one tick at a time, so each round sees the time it ran at. */
    wait: async (ms: number) => {
      for (let passed = 0; passed < ms; passed += 5000) await step();
    },
    /** `gh pr view` reads by name or URL. */
    named: () => reads.filter(Boolean),
    baseReads: () => baseReads,
    followed: () =>
      watch.snapshot?.followed?.map(
        ({ number, state }) => `#${number} ${state}`,
      ),
  };
}

export const settle = () => delay(20);
