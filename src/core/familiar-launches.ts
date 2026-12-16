import { randomUUID } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { joinStops } from '../agents/shutdown.js';
import { errorMessage } from '../errors.js';
import { within } from '../paths.js';
import {
  startWorkspaceFamiliar,
  validateWorkspacePaths,
  workspaceTools,
} from '../agents/claude/workspace-familiar.js';
import type { FamiliarProgress } from '../agents/familiar-report.js';
import type { AgentEvent, UserResponse } from '../agents/types.js';
import { beforeDeadline } from '../persistence/coordination.js';
import { interruptibleRead, reviewDirectory } from './review/review-files.js';

export interface LaunchAuthority {
  deadline: number;
  privateDirectories: readonly string[];
  route: { model: string; effort?: string };
  signal: AbortSignal;
  verify(): void;
}

type LaunchEvent = Extract<
  AgentEvent,
  { type: 'request' | 'request-resolved' | 'subagent' }
>;

function withinWorkspace(path: string, root: string): boolean {
  // claude folds case and normalizes Unicode when comparing file-tool paths
  return within(path.normalize().toLowerCase(), root.normalize().toLowerCase());
}

export class FamiliarLaunches {
  private readonly pending = new Map<string, (decision: Decision) => void>();
  private readonly runs = new Map<
    string,
    {
      cancelReport: AbortController;
      stop(deadline: number): Promise<boolean>;
      done: Promise<void>;
    }
  >();

  constructor(
    private readonly executable: string,
    private readonly emit: (event: LaunchEvent) => void,
    private readonly track: (
      group: number,
      stopped: (signal: NodeJS.Signals) => void,
      exit: Promise<unknown>,
    ) => void | (() => void),
    private readonly failed: (error: unknown) => void,
  ) {}

  get running(): boolean {
    return this.runs.size > 0;
  }

  owns(id: string): boolean {
    return this.runs.has(id);
  }

  respond(id: string, decision: Decision): boolean {
    const answer = this.pending.get(id);

    if (!answer) return false;

    answer(decision);

    return true;
  }

  async request(
    cwd: string,
    message: string,
    authority: LaunchAuthority,
    deliver: (
      name: string,
      report: string,
      signal: AbortSignal,
    ) => Promise<void>,
  ): Promise<string> {
    const { signal } = authority;

    const directory = await interruptibleRead(
      () => reviewDirectory(cwd),
      signal,
    );

    if (directory.path !== cwd)
      throw new Error('The familiar workspace moved.');

    const [installation, dependencies, node, executable, ...privatePaths] =
      await interruptibleRead(
        () =>
          Promise.all([
            realpath(fileURLToPath(new URL('../..', import.meta.url))),
            realpath(
              fileURLToPath(new URL('../../node_modules', import.meta.url)),
            ),
            realpath(process.execPath),
            realpath(this.executable),
            ...authority.privateDirectories.map((path) => realpath(path)),
          ]),
        signal,
      );

    const protectedPaths = [
      ...privatePaths,
      installation,
      ...[dependencies, node, executable].filter(
        (path) => !withinWorkspace(path, installation),
      ),
    ];

    if (protectedPaths.some((path) => withinWorkspace(cwd, path)))
      throw new Error(
        'Witch cannot grant workspace access inside its private state, control directory, or installation.',
      );

    const excluded = [
      ...new Set(protectedPaths.filter((path) => withinWorkspace(path, cwd))),
    ];

    validateWorkspacePaths(cwd, excluded);
    const id = randomUUID();
    const choice = Promise.withResolvers<Decision>();
    authority.verify();
    this.pending.set(id, choice.resolve);
    let decision: Decision;

    try {
      decision = await interruptibleRead(() => {
        this.emit({
          type: 'request',
          request: {
            id,
            kind: 'approval',
            title: 'Launch a Claude workspace familiar',
            detail: [
              `Workspace: ${cwd}`,
              ...excluded.map((path) => `Excluded: ${path}`),
              `Model: ${authority.route.model}`,
              `Native tools: ${workspaceTools.join(', ')}`,
              'Lifetime: Until the task finishes or this conversation closes, including runtime switches.',
              '',
              'Task',
              message,
            ].join('\n'),
          },
        });

        return choice.promise;
      }, signal);
    } finally {
      this.pending.delete(id);
      this.emit({ type: 'request-resolved', id });
    }

    if (decision !== 'accept') throw new Error('Familiar launch declined.');

    await interruptibleRead(directory.verify, signal);
    const name = `Workspace task ${id.slice(0, 8)}`;

    const progress = (event: FamiliarProgress) =>
      this.emit({
        type: 'subagent',
        subagent: {
          ...event,
          id,
          run: id,
          name,
          kind: '',
          runtime: 'claude',
        },
      });

    const stopFailed = (failure: unknown, stopError: unknown) =>
      this.failed(
        `Could not stop ${name} after it failed (${errorMessage(failure)}). ${errorMessage(stopError)}`,
      );

    const worker = await startWorkspaceFamiliar(
      executable,
      cwd,
      message,
      authority.verify,
      progress,
      authority.route,
      excluded,
      stopFailed,
    );

    const cancelReport = new AbortController();

    const forgetStop = this.track(
      worker.group,
      worker.signalled,
      worker.finished,
    );

    const done = worker.finished
      .finally(() => forgetStop?.())
      .then(async (event) => {
        progress(event);
        const { report } = event;

        if (event.status === 'completed' && report)
          await interruptibleRead(
            () => deliver(name, report, cancelReport.signal),
            cancelReport.signal,
          );
      })
      .catch((error: unknown) => {
        if (!cancelReport.signal.aborted) this.failed(error);
      })
      .finally(() => this.runs.delete(id));

    this.runs.set(id, { cancelReport, stop: worker.stop, done });
    progress({ status: 'running' });

    try {
      await beforeDeadline(worker.ready, authority.deadline);
    } catch (error) {
      await worker.stop().catch((stopError: unknown) => {
        stopFailed(error, stopError);

        throw error;
      });

      await done;

      throw error;
    }

    return id;
  }

  async close(deadline: number): Promise<void> {
    const runs = [...this.runs];

    for (const [, run] of runs) run.cancelReport.abort();

    await joinStops(
      runs.map(async ([id, run]) => {
        try {
          await run.stop(deadline);
        } catch (error) {
          throw new Error(
            `Could not stop workspace familiar ${id}: ${errorMessage(error)}`,
            { cause: error },
          );
        }

        await run.done;
      }),
    );
  }
}

type Decision = UserResponse['decision'];
