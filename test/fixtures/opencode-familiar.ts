import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import type { ChildProcessByStdio } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { on } from 'node:events';
import { chmod, copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { onTestFinished } from 'vitest';
import type { FamiliarAction } from '../../src/agents/familiar-report.js';
import { stopDeadline, terminateChild } from '../../src/agents/shutdown.js';
import type { ControlRequest } from '../../src/persistence/control.js';
import { quote } from '../../src/shell.js';
import { orderedCleanup } from './cleanup.js';
import { cliDeadlineHook } from './cli-deadline.js';
import { compiledCli } from './compiled-cli.js';
import { notifyOnPost, openFamiliarHost } from './familiar-host.js';
import { opencodeHooks } from './opencode-hooks.js';
import { opencodeHome, studioHome } from './opencode-home.js';
import { scratch } from './scratch.js';
import { killFixtureGroup } from './shell-gate.js';
import type { standInHost } from './stand-in-host.js';
import { hostPollHook } from './stand-in-host.js';
import { written } from './within.js';

export const model = 'z-ai/glm-5.3-flash';
export const localModel = 'qwen/qwen4-35b-a3b';

/** the runner's environment less the variables a Git hook sets, which would point Git at the runner's repository. */
export const withoutGit = Object.fromEntries(
  Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_')),
);

/** a wrapper launched beside a host that registers it, with the stand-in server and a working directory apart from Witch's control directory. */
export async function fixture(
  options: {
    mode?: string;
    /** launches a local familiar, on LM Studio's provider, in place of an opencode one. */
    local?: boolean;
    jit?: boolean;
    sharedHomes?: string;
    processReport?: boolean;
    /** runs the familiar from the directory holding Witch's control directory. */
    inControl?: boolean;
    /** registers it as a Witch-launched file reviewer of these targets. */
    reviewTargets?: string[];
    verificationBlockers?: number;
    /** files written into the working directory before launch. */
    files?: Record<string, string>;
    /** lays out repositories around the working directory before launch; `root` holds it and the control directory. */
    prepare?: (root: string, work: string) => Promise<void>;
    /** variables the wrapper inherits on top of the fixture's. */
    env?: Record<string, string>;
    /** runs the wrapper inside a seatbelt sandbox that allows everything, as a native sandbox would hold it. */
    sandboxed?: boolean;
    /** registers it with this stand-in Witch, whose mailbox holds every progress update, or only the terminal one with `holdTerminal`. */
    witch?: Awaited<ReturnType<typeof standInHost>>;
    holdTerminal?: boolean;
    /** launches with a familiar command from before Witch named a directory for the server's home. */
    withoutHomes?: boolean;
    /** lays out earlier launches' homes in the directory Witch names. */
    homes?: (homes: string) => Promise<void>;
  } = {},
) {
  // Vitest can finish a timed-out test while setup still awaits the control host
  const cleanup = orderedCleanup(onTestFinished);
  const finished = new AbortController();
  cleanup(() => finished.abort());
  const root = await scratch('opencode-familiar-');
  const work = join(root, 'work');
  const log = join(work, 'opencode-requests.jsonl');
  const startup = join(work, 'opencode-startup');
  await mkdir(work);
  await writeFile(log, '');
  await writeFile(startup, '');
  await writeFile(join(work, 'notes.txt'), 'the probe word is ember\n');

  for (const [name, text] of Object.entries(options.files ?? {}))
    await writeFile(join(work, name), text);

  await options.prepare?.(root, work);

  const home = options.local
    ? await studioHome(options.jit)
    : await opencodeHome(options.mode === 'no-key' ? [] : undefined);

  const server = join(root, 'opencode.mjs');
  await copyFile(new URL('../fixtures/opencode.mjs', import.meta.url), server);
  const executable = join(root, 'opencode');

  await writeFile(
    executable,
    `#!/bin/sh\n: > opencode-started\nexec ${quote(process.execPath)} ${quote(server)} ${quote(options.mode ?? 'success')} "$@"\n`,
  );

  await chmod(executable, 0o700);
  const preload = await opencodeHooks(root, options);

  // apart from the wrapper's TMPDIR, as Witch's state root is from session scratch; the wrapper creates it
  const homes =
    options.sharedHomes ?? join(await scratch('opencode-homes-'), 'opencode');

  await options.homes?.(homes);
  const decoy = join(root, 'decoy.json');
  await writeFile(decoy, JSON.stringify({ mcp: {} }));
  const report = join(root, 'report.txt');

  const binding = {
    directory: join(root, 'control', 'familiars'),
    conversation: 'owner',
    activation: randomUUID(),
  };

  const tool = Promise.withResolvers<void>();
  const requests: ControlRequest[] = [];
  const errors: unknown[] = [];
  const cli = await compiledCli();
  finished.signal.throwIfAborted();

  const host = await openFamiliarHost(
    binding.directory,
    async (request) => {
      requests.push(request);

      if (
        request.action.kind === 'familiar-update' &&
        request.action.progress.tools
      )
        tool.resolve();

      await options.witch?.answer(
        request,
        request.action.kind === 'familiar-update' &&
          (!options.holdTerminal ||
            request.action.progress.status !== 'running'),
      );

      return request.action.kind === 'familiar-register'
        ? {
            kind: 'familiar-registered',
            ...(options.witch && { host: options.witch.pid }),
            ...(options.processReport && { processReport: true as const }),
            ...(options.reviewTargets && {
              readOnlyReview: true as const,
              reviewTargets: options.reviewTargets,
              reviewModel: options.local ? localModel : model,
              ...(options.verificationBlockers !== undefined && {
                verificationBlockers: options.verificationBlockers,
              }),
            }),
          }
        : { kind: 'familiar-updated' };
    },
    (error) => errors.push(error),
  );

  if (finished.signal.aborted) await host.close();

  finished.signal.throwIfAborted();
  const cwd = options.inControl ? join(root, 'control') : work;

  const child = spawn(
    options.sandboxed ? '/usr/bin/sandbox-exec' : process.execPath,
    [
      ...(options.sandboxed
        ? ['-p', '(version 1)(allow default)', process.execPath]
        : []),
      '--import',
      cliDeadlineHook('inbox-posted'),
      ...(options.witch ? hostPollHook : []),
      ...preload,
      cli,
      '--control-dir',
      binding.directory,
      '--control-conversation',
      binding.conversation,
      '--control-activation',
      binding.activation,
      ...(options.withoutHomes ? [] : ['--opencode-homes', homes]),
      options.local ? '--familiar-local' : '--familiar-opencode',
      'investigation',
      '--report-file',
      report,
      '--',
      '--model',
      ...(options.local ? [localModel] : [model, '--effort', 'high']),
    ],
    {
      cwd,
      // the server inherits this group, even if the wrapper dies before reporting its pid
      detached: true,
      env: {
        ...withoutGit,
        TMPDIR: root,
        HOME: home,
        [options.local
          ? 'WITCH_LOCAL_EXECUTABLE'
          : 'WITCH_OPENCODE_EXECUTABLE']: executable,
        OPENCODE_CONFIG: decoy,
        ...options.env,
      },
      stdio: ['pipe', 'pipe', 'pipe', 'ipc'],
    },
  ) as ChildProcessByStdio<Writable, Readable, Readable>;

  let output = '';
  notifyOnPost(child, host);

  const studio =
    options.sharedHomes && on(child, 'message', { close: ['close'] });

  const nextStudio = async () => {
    assert.ok(studio);

    for (;;) {
      const event = await studio.next();
      assert.ok(!event.done, output);
      const message: unknown = event.value[0];

      if (typeof message === 'string' && message.startsWith('studio:'))
        return message.slice(7);
    }
  };

  for (const stream of [child.stdout, child.stderr])
    stream.on('data', (chunk: Buffer) => (output += chunk.toString()));

  const closed = new Promise<number | null>((resolve) =>
    child.once('close', resolve),
  );

  const stop = async () => {
    try {
      await terminateChild(
        child,
        closed.then(() => undefined),
        stopDeadline(),
      );
    } finally {
      await killFixtureGroup(child);
    }
  };

  cleanup(async () => {
    // the control host waits for held replies, even after the wrapper exits
    options.witch?.release();

    if (studio) {
      await studio.return?.();

      if (child.connected) child.send('release', () => {});
    }

    await stop().finally(() => host.close());
    assert.deepEqual(errors, []);
  });

  child.stdin.end('Find the probe word.');

  /** the stand-in ends each record with a newline, and a read can land before one is whole. */
  const served = async () =>
    (await readFile(log, 'utf8'))
      .split('\n')
      .slice(0, -1)
      .map((line) => JSON.parse(line) as { path: string; body: unknown });

  const actions = <K extends FamiliarAction['kind']>(kind: K) =>
    requests.flatMap((request) =>
      request.action.kind === kind
        ? [request.action as Extract<FamiliarAction, { kind: K }>]
        : [],
    );

  return {
    root,
    work,
    homes,
    report,
    child,
    closed,
    actions,
    tool: tool.promise,
    served,
    nextStudio,
    studioCalls: async () =>
      (await readFile(join(work, 'studio-calls'), 'utf8')).trim().split('\n'),
    startup,
    afterTeardown: cleanup,
    output: () => output,
    prompted: (signal: AbortSignal) =>
      written(
        log,
        async () =>
          (await served()).some(({ path }) => path.endsWith('/prompt')),
        signal,
      ),
    launch: async () =>
      JSON.parse(
        await readFile(join(work, 'opencode-launch.json'), 'utf8'),
      ) as {
        pid: number;
        env: Record<string, string>;
        reads: string[];
        /** whether the config home existed as the server started. */
        home: boolean;
        /** whether the server inherited a descriptor to the lock file beside its home. */
        lockFile: boolean;
      },
  };
}
