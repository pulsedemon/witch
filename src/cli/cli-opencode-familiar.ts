import { randomUUID } from 'node:crypto';
import { open } from 'node:fs/promises';
import { devNull } from 'node:os';
import { parse } from 'node:path';
import type { FamiliarProgress } from '../agents/familiar-report.js';
import { withEffort } from '../agents/familiar-requests.js';
import { nativeExecutable } from '../agents/executable.js';
import type { OpencodeEvent } from '../agents/opencode/client.js';
import { opencodeModels, opencodeProvider } from '../agents/opencode/models.js';
import { launchEnvironment, startServer } from '../agents/opencode/server.js';
import type { OpencodeServer } from '../agents/opencode/server.js';
import { withTail } from '../agents/stderr.js';
import { toolTitle } from '../agents/tool-title.js';
import type { ExhaustedLimit, TaskStatus } from '../agents/types.js';
import {
  fatalLine,
  outsideRepository,
} from '../core/repository/checkout-git.js';
import { runCommand } from '../core/repository/command.js';
import {
  insideDirectory,
  interruptibleRead,
} from '../core/review/review-files.js';
import { errorMessage } from '../errors.js';
import type { ControlBinding } from '../persistence/control.js';
import { elapsed } from '../ui/status/elapsed.js';
import {
  closeReport,
  controlRoot,
  FamiliarReports,
  finishFamiliar,
  registerFamiliar,
  reportNativeChild,
  startupDeadlineMs,
  stdinPrompt,
  watchSuspension,
} from './familiar-run.js';
import type { PlanReview } from './plan-review.js';
import { findingsResend } from '../core/review/review.js';

/** the wrapper owns the server, agent and permissions; a familiar chooses only an allowlisted model and one of its variants. */
export function opencodeArguments(args: readonly string[]): {
  model: string;
  effort?: string;
} {
  const values: { model?: string; effort?: string } = {};

  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!;
    const [flag, inline] = arg.split(/=(.*)/s) as [string, string?];

    if (flag !== '--model' && flag !== '--effort')
      throw new Error(
        `opencode familiar mode cannot include ${arg}; it takes only --model and --effort.`,
      );

    const value = inline ?? args[index + 1];

    if (!value || (inline === undefined && value.startsWith('--')))
      throw new Error(`opencode option ${flag} requires a value.`);

    if (inline === undefined) index++;

    values[flag === '--model' ? 'model' : 'effort'] = value;
  }

  const { model, effort } = values;
  const listed = opencodeModels.find(({ id }) => id === model);

  if (!model) throw new Error('opencode familiar mode requires --model.');

  if (!listed)
    throw new Error(
      `opencode runs only ${new Intl.ListFormat('en-GB').format(opencodeModels.map(({ id }) => id))}, the models it can run with zero retention; ${model} is not one.`,
    );

  if (effort && !listed.efforts.includes(effort))
    throw new Error(
      `${listed.label} lists no ${effort} effort; use ${listed.efforts.join(', ')}.`,
    );

  return { model, effort };
}

export async function runOpencodeFamiliar(
  binding: ControlBinding,
  name: string,
  reportFile: string,
  args: readonly string[],
  _lean: boolean,
  review?: PlanReview,
): Promise<number> {
  const { model, effort } = opencodeArguments(args);
  let file = review ? undefined : await open(reportFile, 'wx', 0o600);
  const run = randomUUID();
  const abort = new AbortController();
  let stopped = false;
  let failure: string | undefined;
  let server: OpencodeServer | undefined;
  let startup: ReturnType<typeof setTimeout> | undefined;
  let registered = false;
  let progress: FamiliarProgress = { status: 'running', tools: 0 };
  let status = 'failed' as TaskStatus;
  let outcome: string | undefined;
  /** set when opencode reported the account out of credits. */
  let refusal: ExhaustedLimit | undefined;
  /** the texts of the latest assistant message, which carries the final answer once the run ends. */
  let answer: { message?: string; texts: string[] } = { texts: [] };

  const fail = (error: unknown) => {
    failure ??= errorMessage(error);
    abort.abort();
  };

  const stop = () => {
    stopped = true;
    process.stdin.destroy();
    abort.abort();
  };

  const reports = new FamiliarReports(binding, run, fail);
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  const suspension = watchSuspension();

  try {
    const registration = await registerFamiliar(
      binding,
      run,
      name,
      'opencode',
      () => stopped,
      !!review,
    );

    registered = true;

    const resendFindings =
      registration.reviewTargets &&
      findingsResend(
        registration.reviewTargets,
        registration.reviewCitationDirectory ?? process.cwd(),
        registration.reviewModel,
        registration.verificationBlockers,
      );

    startup = setTimeout(
      () =>
        fail(
          new Error(
            `opencode familiar did not send its prompt within ${elapsed(startupDeadlineMs)}.`,
          ),
        ),
      startupDeadlineMs,
    );

    const attempt = review
      ? await review.openReport(
          reportFile,
          registration.reviewScope,
          abort.signal,
        )
      : undefined;

    if (attempt) file = attempt.file;

    const prepared = await attempt?.prepare();

    const prompt =
      prepared?.prompt ?? (await stdinPrompt('opencode', () => stopped));

    const control = await controlRoot(binding, abort.signal);
    const executable = nativeExecutable('opencode');

    if (!executable) throw new Error('Native executable not found: opencode');

    if (prepared)
      await interruptibleRead(prepared.verifyDirectory, abort.signal);

    const cwd = prepared?.cwd ?? process.cwd();

    // opencode asks Git from the server's environment, where an inherited GIT_DIR is gone and no config home holds a Git config
    const repository = await runCommand(
      'git',
      ['rev-parse', '--show-toplevel'],
      {
        cwd,
        timeout: 60_000,
        env: {
          ...launchEnvironment(devNull),
          LC_ALL: 'C',
          GIT_TERMINAL_PROMPT: '0',
        },
        signal: abort.signal,
      },
    ).then(
      ({ stdout }) => stdout.replace(/\n$/, ''),
      (error: unknown) => {
        abort.signal.throwIfAborted();

        // a bare repository, or its inside, has no working tree for opencode's tools to reach
        if (
          outsideRepository(error) ||
          fatalLine(error) ===
            'fatal: this operation must be run in a work tree'
        )
          return undefined;

        throw new Error(
          `Could not tell whether ${cwd} is in a Git checkout that holds Witch's control directory: ${errorMessage(error)}`,
        );
      },
    );

    const refuseOverlap = (roots: readonly (string | undefined)[]) => {
      const overlap = roots.find(
        (root) =>
          root &&
          (root === control ||
            insideDirectory(root, control) ||
            insideDirectory(control, root)),
      );

      if (overlap)
        throw new Error(
          `opencode can't keep grep and glob out of Witch's control directory: ${overlap} overlaps ${control}, the directory holding it. Launch the familiar where the working directory, its Git working tree and the project opencode finds for it are all apart from that directory.`,
        );
    };

    refuseOverlap([cwd, repository]);
    abort.signal.throwIfAborted();

    server = await startServer({
      executable,
      cwd,
      model,
      denied: control,
      signal: abort.signal,
    });

    const { child, exit, client } = server;

    if (registration.processReport) {
      reports.hold();

      const reported = await reportNativeChild({
        binding,
        run,
        pid: child.pid!,
        child,
        signal: abort.signal,
        reports,
        ended: () => stopped || !!failure,
      });

      if (typeof reported === 'object') throw new Error(reported.refused);

      if (!reported)
        throw new Error(
          exit.exited
            ? withTail('opencode exited before its prompt', exit.tail())
            : 'opencode familiar stopped before its prompt.',
        );
    }

    // after the report, so Witch already watches the server if the wrapper dies during this read
    const location = await client.location(abort.signal);

    // opencode's own Git lookup can fail where the one above succeeded, so both answers count; a project at the filesystem root grants its tools nothing
    refuseOverlap([
      location.directory,
      location.project === parse(location.project).root
        ? undefined
        : location.project,
    ]);

    const names = new Map<string, string>();
    const connected = Promise.withResolvers<void>();
    let ended = Promise.withResolvers<void>();

    const receive = (event: OpencodeEvent) => {
      if (event.type === 'server.connected') {
        connected.resolve();

        return;
      }

      switch (event.type) {
        case 'session.model.selected': {
          const { id, providerID } = event.data.model;

          // another provider's copy of the model would run without OpenRouter's zero-retention request
          if (id !== model || providerID !== opencodeProvider)
            fail(
              new Error(
                `opencode selected ${providerID}/${id} in place of ${opencodeProvider}/${model}.`,
              ),
            );

          progress = withEffort(
            { ...progress, model: id },
            event.data.model.variant,
          );

          break;
        }

        case 'session.tool.input.started':
          names.set(event.data.id, event.data.name);

          return;

        case 'session.tool.called':
          progress = {
            ...progress,
            tools: (progress.tools ?? 0) + 1,
            activity: toolTitle(
              names.get(event.data.id) ?? 'tool',
              event.data.input,
              cwd,
            ).title,
          };

          break;

        case 'session.text.ended':
          answer =
            answer.message === event.data.assistantMessageID
              ? { ...answer, texts: [...answer.texts, event.data.text] }
              : {
                  message: event.data.assistantMessageID,
                  texts: [event.data.text],
                };

          return;

        case 'session.execution.succeeded':
          status = 'completed';
          ended.resolve();

          return;

        case 'session.execution.failed': {
          const { message, type, status, retryAfterMs } = event.data.error;
          outcome = message;

          // OpenRouter answers 402 when credits run out; opencode also types an upstream 429 quota answer `provider.quota`
          if (type === 'provider.quota' && status === 402)
            refusal =
              retryAfterMs === undefined
                ? {}
                : { resetsAt: Math.ceil((Date.now() + retryAfterMs) / 1000) };

          ended.resolve();

          return;
        }

        case 'session.execution.interrupted':
          outcome = `opencode interrupted the run: ${event.data.reason}`;
          ended.resolve();

          return;
      }

      reports.push(progress);
    };

    const aborted = new Promise<never>((_, reject) => {
      if (abort.signal.aborted) reject(abort.signal.reason);

      abort.signal.addEventListener(
        'abort',
        () => reject(abort.signal.reason),
        {
          once: true,
        },
      );
    });

    void aborted.catch(() => {});

    const closed = exit.closed.then(() => {
      throw new Error(withTail('opencode exited during the run', exit.tail()));
    });

    void closed.catch(() => {});

    const listening = client.listen(receive, abort.signal).then(() => {
      throw new Error('opencode closed its event stream during the run.');
    });

    void listening.catch(() => {});

    const duringRun = <T>(work: Promise<T>) =>
      Promise.race([work, listening, closed, aborted]);

    // events from the prompt on arrive only on a stream connected before it; the server runs only this session
    await duringRun(connected.promise);
    const session = await duringRun(client.createSession(abort.signal));
    await duringRun(client.setModel(session, model, effort, abort.signal));
    await duringRun(client.prompt(session, prompt, abort.signal));
    clearTimeout(startup);
    reports.push(progress);
    await duringRun(ended.promise);
    const text = answer.texts.join('\n\n');

    const resend =
      status === 'completed' &&
      (review
        ? review.resend(progress.model, text)
        : resendFindings?.(progress.model, text));

    if (resend) {
      status = 'failed';
      answer = { texts: [] };
      ended = Promise.withResolvers<void>();
      await duringRun(client.prompt(session, resend, abort.signal));
      await duringRun(ended.promise);
    }
  } catch (error) {
    if (!stopped) failure ??= errorMessage(error);
  } finally {
    clearTimeout(startup);
    abort.abort();

    await server?.stop().catch((error: unknown) => {
      failure ??= `Could not stop opencode: ${errorMessage(error)}`;
    });
  }

  try {
    const text = answer.texts.join('\n\n');

    if (status === 'completed' && !text)
      failure ??= 'opencode completed without a final answer.';

    status = stopped ? 'stopped' : failure ? 'failed' : status;

    const terminal: FamiliarProgress = {
      ...progress,
      status,
      ...(status === 'failed' && refusal && { exhausted: refusal }),
      report: [
        text,
        outcome,
        failure,
        stopped && 'opencode familiar stopped.',
        suspension(),
      ]
        .filter(Boolean)
        .join('\n\n'),
    };

    return await finishFamiliar({
      file,
      review,
      reportFile,
      terminal,
      answer: text,
      stopped: () => stopped,
      reports: registered ? reports : undefined,
    });
  } finally {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
    await closeReport(file);
  }
}
