import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { open } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { CodexAdapter, type CodexSession } from '../agents/codex/adapter.js';
import { matchingEffort, withEffort } from '../agents/familiar-requests.js';
import { nativeExecutable } from '../agents/executable.js';
import { nativeLaunch } from '../agents/native-launch.js';
import type {
  FamiliarAction,
  FamiliarProgress,
  MarkerLine,
} from '../agents/familiar-report.js';
import {
  familiarMarker,
  mergeCasts,
  scanMarkers,
} from '../agents/familiar-report.js';
import { errorMessage } from '../errors.js';
import { watchChild, withTail } from '../agents/stderr.js';
import type { AgentEvent, UserRequest } from '../agents/types.js';
import {
  callFamiliar,
  closeReport,
  controlRoot,
  FamiliarReports,
  finishFamiliar,
  registerFamiliar,
  reportNativeChild,
  saveCheckpoint,
  startupDeadlineMs,
  watchSuspension,
  startReviewTool,
} from './familiar-run.js';
import { runId } from './familiar-detach.js';
import { questionReply } from '../core/prompts.js';
import type { ControlBinding } from '../persistence/control.js';
import { elapsed } from '../ui/status/elapsed.js';
import type { PlanReview } from './plan-review.js';
import type { FindingsTool } from '../core/review/findings-tool.js';
import { findingsResend } from '../core/review/review.js';
import { interruptibleRead } from '../core/review/review-files.js';

/** the wrapper owns transport and input; native configuration remains Codex's. */
export function codexArguments(args: readonly string[]): string[] {
  const values = new Set([
    '-c',
    '--config',
    '--enable',
    '--disable',
    '--code-mode-host',
  ]);

  const flags = new Set(['--strict-config', '--analytics-default-enabled']);

  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!;

    if (flags.has(arg)) continue;

    if (!values.has(arg.split('=')[0]!))
      throw new Error(
        `Codex familiar mode cannot include ${arg}; use native app-server configuration options.`,
      );

    if (!arg.includes('=') && !args[++index])
      throw new Error(`Codex option ${arg} requires a value.`);
  }

  return ['app-server', '--stdio', ...args];
}

export async function runCodexFamiliar(
  binding: ControlBinding,
  name: string,
  reportFile: string,
  args: readonly string[],
  lean: boolean,
  review?: PlanReview,
  _homes?: string,
  denied: readonly string[] = [],
): Promise<number> {
  const argv = codexArguments(
    lean ? ['-c', 'skills.include_instructions=false', ...args] : args,
  );

  let file = review ? undefined : await open(reportFile, 'wx', 0o600);
  const run = runId();
  const abort = new AbortController();
  const shutdown = new AbortController();
  let session: CodexSession | undefined;
  let closing: Promise<void> | undefined;
  let stopped = false;
  let readOnlyReview = !!review;
  let ending = false;
  let failure: string | undefined;
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  let startup: ReturnType<typeof setTimeout> | undefined;

  let waiting = review
    ? 'the plan review to open its receipt file'
    : 'the prompt on stdin';

  let stalled = false;
  const stopSignals = new Set<NodeJS.Signals>();
  let rpcFailure: Error | undefined;
  let native: ChildProcess | undefined;

  let childExit:
    | { code: number | null; signal: NodeJS.Signals | null; tail: string }
    | undefined;

  let progress: FamiliarProgress = { status: 'running', tools: 0 };
  let reported: { effort?: string; model?: string } = {};
  const tools = new Set<string>();
  const prompts: string[] = [];

  /** keyed by Codex's RPC id, which it can reuse once a request resolves. */
  const requests = new Map<
    string,
    {
      input: UserRequest;
      /** the host's id, distinct for each managed approval under a reused RPC id. */
      mailbox: string;
      /** the host holds `input` as it is now. */
      sent: boolean;
      acknowledged: boolean;
      resolved: boolean;
      work: Promise<void>;
    }
  >();

  const retired: Promise<void>[] = [];
  /** an answered replayed approval let its native turn run on. */
  let resumed = false;
  /** a turn an answer resumed ended without completing. */
  let unfinished = false;
  let changed = Promise.withResolvers<void>();

  const change = () => {
    changed.resolve();
    changed = Promise.withResolvers();
  };

  const close = () => {
    shutdown.abort();
    change();

    // Plan reviews never read stdin. Closing fd 0 can make process.execve fail with EBADF during a stalled exit.
    if (!review) process.stdin.destroy();

    if (session) {
      closing ??= session.close();

      void closing.catch((error: unknown) => {
        failure ??= errorMessage(error);
      });
    } else abort.abort();
  };

  const fail = (error: unknown) => {
    failure ??= errorMessage(error);
    close();
  };

  const stop = () => {
    stopped = true;
    close();
  };

  const reports = new FamiliarReports(binding, run, fail);
  let questionFailure: string | undefined;

  const inputClosed = (reason: string) => {
    questionFailure = reason;

    if (
      !closing &&
      [...requests.values()].some(
        (pending) =>
          pending.input.replyAsPrompt &&
          !pending.acknowledged &&
          !pending.resolved,
      )
    )
      fail(questionFailure);
  };

  const resolveRequest = async (id: string) => {
    await reports.whileHostRuns((validated) =>
      callFamiliar(
        binding,
        { kind: 'familiar-request-resolved', run, id },
        { validated },
      ),
    );
  };

  const request = (input: UserRequest) => {
    const { signal } = shutdown;
    const earlier = requests.get(input.id);

    if (signal.aborted || (earlier && !earlier.resolved)) return;

    if (input.replyAsPrompt && questionFailure) return fail(questionFailure);

    if (earlier) retired.push(earlier.work);

    const pending = {
      input,
      // the host keeps a retired id, so a request under a reused RPC id needs a new one
      mailbox: input.instance ?? (earlier ? randomUUID() : input.id),
      sent: false,
      acknowledged: false,
      resolved: false,
      work: Promise.resolve(),
    };

    requests.set(input.id, pending);

    pending.work = (async () => {
      while (!pending.resolved && !signal.aborted) {
        const action: FamiliarAction = pending.sent
          ? { kind: 'familiar-request-poll', run, id: pending.mailbox }
          : {
              kind: 'familiar-request',
              run,
              request: { ...pending.input, id: pending.mailbox },
            };

        pending.sent = true;

        const outcome = await interruptibleRead(
          () =>
            reports.whileHostRuns((validated) =>
              callFamiliar(binding, action, { validated, signal }),
            ),
          signal,
        );

        if (pending.resolved || signal.aborted) return;

        if (outcome.kind === 'familiar-response') {
          if (input.replyAsPrompt) {
            if (outcome.response.decision === 'accept' && input.questions) {
              const prompt = questionReply(input.questions, outcome.response);
              const delivery = await session!.steerInput({ text: prompt });
              pending.acknowledged = delivery === 'consumed';

              if (delivery === 'unread') prompts.push(prompt);
              else if (delivery === 'unconfirmed')
                fail(
                  new Error('Codex did not acknowledge the question response.'),
                );
            } else if (outcome.response.decision === 'cancel') stop();

            await resolveRequest(pending.mailbox);
            pending.resolved = true;
          } else session!.respond(input.id, outcome.response);

          return;
        }

        if (outcome.kind !== 'familiar-request-pending')
          throw new Error(`Unexpected familiar request reply: ${outcome.kind}`);

        await delay(100, undefined, { signal });
      }
    })()
      .catch((error: unknown) => {
        if (!pending.resolved && !signal.aborted) fail(error);
      })
      .finally(change);
  };

  const commandOutput = new Map<string, MarkerLine>();

  // nested wrappers register with the owning host, which sees only this wrapper's stdout.
  const forwardMarkers = (event: Extract<AgentEvent, { type: 'tool' }>) => {
    if (event.done) {
      commandOutput.delete(event.id);

      return;
    }

    if (event.command && !event.append) {
      if (!commandOutput.has(event.id))
        commandOutput.set(event.id, { partial: '', discarding: false });

      return;
    }

    const output = event.append && commandOutput.get(event.id);

    if (!output) return;

    scanMarkers(output, event.text, binding, (marker) =>
      process.stdout.write(familiarMarker({ ...marker, relayed: true })),
    );
  };

  const receive = (event: AgentEvent) => {
    if (ending) return;

    if (event.type === 'tool') forwardMarkers(event);

    if (event.type === 'info') {
      reported = {
        effort: event.info.nativeEffort ?? undefined,
        model: event.info.effortModel,
      };

      progress = withEffort(
        { ...progress, model: event.info.model || undefined },
        matchingEffort(event.info.model, reported.effort, reported.model),
      );
    } else if (event.type === 'tool' && !event.done && !event.append) {
      tools.add(event.id);
      progress = { ...progress, tools: tools.size, activity: event.title };
    } else if (
      event.type === 'notice' &&
      event.protocolError &&
      readOnlyReview
    ) {
      fail(new Error(event.text));

      return;
    } else if (event.type === 'notice' && event.transient)
      progress = {
        ...progress,
        notices: [...(progress.notices ?? []), event.text],
      };
    else if (event.type === 'spell' || event.type === 'subagent') {
      const spells = mergeCasts(
        progress.spells,
        event.type === 'spell' ? [event.cast] : (event.subagent.spells ?? []),
      );

      if (!spells) return;

      progress = { ...progress, spells };
    } else if (event.type === 'request') {
      if (readOnlyReview) fail(new Error('A reviewer cannot request input.'));
      else request(event.request);

      return;
    } else if (
      event.type === 'request-resolved' ||
      event.type === 'requests-changed'
    ) {
      if (event.type === 'requests-changed')
        for (const update of event.updated) {
          const pending = requests.get(update.id);

          if (pending && !pending.resolved) {
            pending.input = update;
            pending.sent = false;
          }
        }

      for (const id of event.type === 'request-resolved'
        ? [event.id]
        : event.resolved) {
        const pending = requests.get(id);

        if (pending && !pending.resolved) {
          pending.resolved = true;

          pending.work = pending.work
            .then(() => resolveRequest(pending.mailbox))
            .catch((error: unknown) => {
              if (!ending) fail(error);
            });
        }
      }

      change();

      return;
    } else if (event.type === 'running') {
      resumed = event.running;
      unfinished ||= event.run === 'unfinished';
      change();

      return;
    } else return;

    reports.push(progress);
  };

  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  let report = '';
  /** the latest turn's final message, separate from the accumulated report. */
  let answer = '';
  let answerModel: string | undefined;
  let tool: FindingsTool | undefined;
  /** the latest answer came from an accepted findings tool call. */
  let fromTool = false;
  let status: FamiliarProgress['status'] = 'failed';
  let exhausted = false;
  let nativeErrorCode: string | undefined;
  let registered = false;
  const stoppedBeforeTurn = 'Codex familiar stopped before its turn.';
  const suspension = watchSuspension();

  try {
    const registration = await registerFamiliar(
      binding,
      run,
      name,
      'codex',
      () => stopped,
      review?.inputs,
      !lean && !readOnlyReview,
    );

    registered = true;
    reports.watch(registration.host);
    readOnlyReview ||= registration.readOnlyReview === true;

    const resendFindings =
      registration.reviewTargets &&
      findingsResend(
        registration.reviewTargets,
        registration.reviewCitationDirectory ?? process.cwd(),
        registration.reviewModel,
        registration.verificationBlockers,
      );

    tool = await startReviewTool(review, registration);

    // expiry cancels report setup and startup and prevents dispatch
    startup = setTimeout(() => {
      if (failure || stopped) return;

      stalled = true;

      fail(
        new Error(
          `Codex familiar did not send its turn within ${elapsed(startupDeadlineMs)}; waiting for ${waiting}`,
        ),
      );
    }, startupDeadlineMs);

    const attempt = review
      ? await review.openReport(
          reportFile,
          registration.reviewScope,
          abort.signal,
        )
      : undefined;

    if (attempt) {
      file = attempt.file;
      waiting = 'the plan draft and brief';
    }

    reports.push(progress);
    heartbeat = setInterval(() => reports.push(progress), 2000);
    const prepared = attempt ? await reports.prepareReview(attempt) : undefined;
    let prompt = prepared?.prompt ?? '';

    if (!review) {
      process.stdin.setEncoding('utf8');

      for await (const chunk of process.stdin) prompt += chunk as string;
    }

    abort.signal.throwIfAborted();
    const codex = nativeExecutable('codex');

    if (!codex) throw new Error('Native executable not found: codex');

    const adapter = new CodexAdapter((executable, cwd, signal) => {
      const child = nativeLaunch(executable, (command) =>
        spawn(command, argv, {
          cwd,
          signal,
          stdio: 'pipe',
          detached: false,
        }),
      );

      native = child;
      // only failures include the app-server's log tail.
      const output = watchChild(child);

      child.once('close', (code, signal) => {
        childExit = { code, signal, tail: output.tail() };

        inputClosed(
          withTail(
            'Codex exited while awaiting a question response',
            childExit.tail,
          ),
        );
      });

      return child;
    });

    if (denied.length && !readOnlyReview)
      throw new Error(
        'Only a registered reviewer can request checkout isolation.',
      );

    let reviewControlDirectory: string | undefined;

    if (readOnlyReview) {
      waiting = 'the Witch mailbox';
      reviewControlDirectory = await controlRoot(binding, abort.signal);
    }

    const verifyDirectory = async () => {
      if (prepared) {
        waiting = 'the admitted checkout';

        await interruptibleRead(
          prepared.verifyDirectory,
          shutdown.signal,
        ).catch((error: unknown) => {
          if (!shutdown.signal.aborted || error !== shutdown.signal.reason)
            throw error;
        });
      }

      if (stopped || failure) throw new Error(failure ?? stoppedBeforeTurn);
    };

    await verifyDirectory();
    waiting = 'Codex to start';

    session = await adapter.connect(
      {
        executable: codex,
        cwd: prepared?.cwd ?? process.cwd(),
        memoryDirectories: [],
        familiarWarnings:
          !lean && !readOnlyReview && registration.warnings?.directories.length
            ? registration.warnings
            : undefined,
        lean,
        // an older host drops a managed approval's decisions and command, or ignores its ownership updates
        requiredHumanApproval:
          !readOnlyReview && registration.managedApprovals === true,
        findingsTool: tool && {
          url: tool.url,
          authorization: tool.authorization,
        },
        reviewControlDirectory,
        reviewDenied: denied,
        signal: abort.signal,
        onEvent: receive,
        onProcess: async () => {},
      },
      {
        onSignal: (signal) => stopSignals.add(signal),
        onInputClosed: () =>
          inputClosed('Codex closed stdin while awaiting a question response.'),
        onFailure: (error) => {
          rpcFailure = error;
        },
      },
    );

    if (stopped || failure) throw new Error(failure ?? stoppedBeforeTurn);

    if (registration.processReport && native?.pid !== undefined) {
      waiting = 'Witch to accept the process report';
      reports.hold();

      const accepted = await reportNativeChild({
        binding,
        run,
        pid: native.pid,
        child: native,
        signal: abort.signal,
        reports,
        ended: () => stopped || !!failure,
      });

      if (typeof accepted === 'object') throw new Error(accepted.refused);

      if (!accepted) throw new Error(failure ?? stoppedBeforeTurn);
    }

    if (!readOnlyReview) {
      waiting = 'the spell listing';
      // only to recognize the spells it casts, so a failed listing costs only that
      await session.skills().catch(() => {});
    }

    await verifyDirectory();
    clearTimeout(startup);

    for (;;) {
      const result = await session.send(prompt);
      report = [report, result.text, result.error].filter(Boolean).join('\n\n');
      status = result.status === 'interrupted' ? 'stopped' : result.status;
      exhausted = !!result.exhausted;
      nativeErrorCode = result.nativeErrorCode;

      if (readOnlyReview) {
        let confirmed: { answer: string; model: string } | undefined;

        // the newest call the native turn confirmed and named a model for wins, or the fenced answer stands
        for (const call of tool?.take() ?? []) {
          const model = result.reviewReports?.find(
            ({ receipt }) => receipt === call.receipt,
          )?.model;

          if (model) confirmed = { answer: call.answer, model };
        }

        fromTool = !!confirmed;
        answer = confirmed?.answer ?? result.reviewAnswer?.text ?? '';
        answerModel = confirmed?.model ?? result.reviewAnswer?.model;

        if (status === 'completed') {
          if (!answer) failure ??= 'Codex completed without a final answer.';
          else if (!answerModel)
            failure ??=
              'Codex did not identify the model that returned the review.';
        }

        const resend =
          status === 'completed' &&
          !failure &&
          !stopped &&
          (review
            ? review.resend(answerModel, answer)
            : resendFindings?.(answerModel, answer));

        if (!resend) break;

        prompt = resend;

        continue;
      }

      answer = result.final ?? '';
      await saveCheckpoint(file!, report, shutdown.signal);
      const completed = result.status === 'completed';

      // a question's answer is the next prompt, which only a completed turn takes; a surviving approval's answer resumes its own native turn
      while (
        !prompts.length &&
        !stopped &&
        !failure &&
        (resumed ||
          [...requests.values()].some(
            ({ input, resolved }) =>
              !resolved &&
              (input.instance !== undefined ||
                (completed && input.replyAsPrompt)),
          ))
      )
        await changed.promise;

      if (!completed || stopped || failure || !prompts.length) break;

      prompt = prompts.splice(0).join('\n');
    }
  } catch (error) {
    // destroying stdin to stop a pending prompt rejects the stream iterator.
    if (
      !stopped ||
      (error as NodeJS.ErrnoException)?.code !== 'ERR_STREAM_PREMATURE_CLOSE'
    )
      failure ??= errorMessage(error);
  } finally {
    clearTimeout(startup);
    close();

    await closing?.catch((error: unknown) => {
      failure ??= errorMessage(error);
    });

    ending = true;
    clearInterval(heartbeat);

    await Promise.all([
      ...retired,
      ...[...requests.values()].map((pending) => pending.work),
    ]);

    if (!review) {
      process.off('SIGINT', stop);
      process.off('SIGTERM', stop);
    }
  }

  try {
    // the stall fails before cleanup, and only cleanup's close captures the app-server's stderr
    if (stalled && failure) failure = withTail(failure, childExit?.tail ?? '');

    const matchesStop = childExit?.signal && stopSignals.has(childExit.signal);

    if (status === 'completed' && rpcFailure)
      failure ??= withTail(rpcFailure.message, childExit?.tail ?? '');

    if (unfinished)
      failure ??= 'A native turn that an approval resumed did not finish.';

    if (stopped) status = 'stopped';
    else if (failure) status = 'failed';
    else if (status === 'completed' && childExit?.code !== 0 && !matchesStop) {
      status = 'failed';

      failure = withTail(
        `Codex exited (${childExit?.signal ?? childExit?.code ?? 'unknown'})`,
        childExit?.tail ?? '',
      );
    } else if (status === 'completed' && childExit?.signal === 'SIGKILL') {
      const warning = 'Codex did not exit within its stop grace.';

      if (review)
        progress = {
          ...progress,
          notices: [...(progress.notices ?? []), warning],
        };
      else report = [report, warning].filter(Boolean).join('\n\n');
    }

    report = [
      report,
      status === 'failed' &&
        nativeErrorCode &&
        `Codex error code: ${nativeErrorCode}`,
      // the saved answer is the accepted call, which the native report doesn't show
      fromTool && !review && answer,
      failure,
      stopped && failure !== stoppedBeforeTurn && 'Codex familiar stopped.',
      suspension(),
    ]
      .filter(Boolean)
      .join('\n\n');

    const terminal: FamiliarProgress = {
      ...(readOnlyReview && answer
        ? withEffort(
            { ...progress, model: answerModel || undefined },
            matchingEffort(answerModel, reported.effort, reported.model),
          )
        : progress),
      status,
      report,
      // codex names no limit, so routing holds the whole runtime
      ...(exhausted && status === 'failed' && { exhausted: {} }),
    };

    return await finishFamiliar({
      file,
      review,
      reportFile,
      terminal,
      answer,
      stopped: () => stopped,
      failure,
      reports: registered ? reports : undefined,
    });
  } finally {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
    await tool?.close();
    await closeReport(file);
  }
}
