import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { open } from 'node:fs/promises';
import { familiarEnvironment } from '../agents/claude/familiar-environment.js';
import {
  ClaudeTask,
  findingsToolClaudeName,
  taskInput,
} from '../agents/claude/task.js';
import type { FamiliarProgress } from '../agents/familiar-report.js';
import { withEffort } from '../agents/familiar-requests.js';
import { nativeExecutable } from '../agents/executable.js';
import { nativeLaunch } from '../agents/native-launch.js';
import { running, terminateGraceMs } from '../agents/shutdown.js';
import { errorMessage } from '../errors.js';
import { readLines } from '../agents/stderr.js';
import {
  closeReport,
  controlRoot,
  exitCode,
  FamiliarReports,
  registerFamiliar,
  reportAvailable,
  reportNativeChild,
  saveFinalReport,
  settlePlanReview,
  startupDeadlineMs,
  stdinPrompt,
  watchSuspension,
  startReviewTool,
} from './familiar-run.js';
import { runId } from './familiar-detach.js';
import type { PlanReview } from './plan-review.js';
import { interruptibleRead } from '../core/review/review-files.js';
import type { FindingsTool } from '../core/review/findings-tool.js';
import { warningCommand } from '../memory/warning-command.js';
import { confirmClaudeWarning } from '../agents/claude/memory-warnings.js';
import { findingsResend } from '../core/review/review.js';
import type { ControlBinding } from '../persistence/control.js';
import { elapsed } from '../ui/status/elapsed.js';

/**
 * writes its marker argument and the main thread's effort; a subagent's hook carries `agent_id` and writes nothing. a
 * skill's effort applies from the next request, so its own call reports none.
 */
const effortScript = `let input='';process.stdin.setEncoding('utf8').on('data',(chunk)=>{input+=chunk}).on('end',()=>{const hook=JSON.parse(input);if(hook.agent_id===undefined)process.stdout.write(process.argv[1]+(hook.tool_name==='Skill'?'':(hook.effort?.level??'')))})`;

function effortHook(marker: string) {
  return [
    {
      hooks: [
        {
          type: 'command',
          command: process.execPath,
          args: ['-e', effortScript, marker],
        },
      ],
    },
  ];
}

/** supplies the familiar environment and hooks at CLI settings priority. */
function settings(
  lean: boolean,
  directories: readonly string[] = [],
  marker?: string,
  warning?: string,
) {
  const deny = directories.flatMap((directory) => {
    const path = directory.replace(/[\\*?[\]]/g, '\\$&');

    return [`Read(/${path})`, `Read(/${path}/**)`];
  });

  return JSON.stringify({
    env: familiarEnvironment,
    ...(lean && { disableAllHooks: true }),
    ...(marker && {
      hooks: {
        PreToolUse: [
          ...effortHook(marker),
          ...(warning
            ? [{ hooks: [{ type: 'command', command: warning }] }]
            : []),
        ],
        Stop: effortHook(marker),
      },
    }),
    ...(deny.length && { permissions: { deny } }),
  });
}

/** a later successful nonempty result replaces the saved answer, and native output cannot identify an acknowledgement. */
export const repeatAnswerInstruction =
  'Your last reply is saved as your final answer. If a background task notification starts a turn after you have answered, end that turn by repeating your complete answer exactly, with nothing else.';

/** the wrapper owns the stream protocol. stream-json ignores positional prompts, so the task comes only from stdin. */
export function claudeArguments(
  args: readonly string[],
  lean = false,
  marker?: string,
): string[] {
  const conflicting = new Set([
    '--settings',
    // a second one replaces the wrapper's instead of adding to it
    '--append-system-prompt',
    '-p',
    '--print',
    '--verbose',
    '--output-format',
    '--input-format',
    '--include-partial-messages',
    '--replay-user-messages',
    '--remote-control',
    '--permission-prompt-tool',
    '--help',
    '-h',
    '--version',
    '-v',
  ]);

  for (const arg of args) {
    if (arg === '--') break;

    if (conflicting.has(arg.split('=')[0]!))
      throw new Error(
        `Claude familiar mode cannot include ${arg}; it supplies its own print/stream protocol, settings and appended system prompt.`,
      );
  }

  return [
    '--print',
    '--verbose',
    '--input-format',
    'stream-json',
    '--output-format',
    'stream-json',
    '--settings',
    settings(lean, undefined, marker),
    ...(marker ? ['--include-hook-events'] : []),
    '--append-system-prompt',
    repeatAnswerInstruction,
    ...(lean ? ['--strict-mcp-config', '--disable-slash-commands'] : []),
    ...args,
  ];
}

/** the arguments that give a reviewer Witch's findings tool, the one MCP server a lean Claude keeps. */
export function findingsToolArguments({
  url,
  authorization,
}: Pick<FindingsTool, 'url' | 'authorization'>): string[] {
  return [
    '--mcp-config',
    JSON.stringify({
      mcpServers: {
        witch: { type: 'http', url, headers: { Authorization: authorization } },
      },
    }),
    '--allowedTools',
    findingsToolClaudeName,
  ];
}

export async function runClaudeFamiliar(
  binding: ControlBinding,
  name: string,
  reportFile: string,
  args: readonly string[],
  lean: boolean,
  review?: PlanReview,
  _homes?: string,
  denied: readonly string[] = [],
): Promise<number> {
  // lean familiars run without hooks and keep the effort Claude reports at launch
  const marker = lean ? undefined : `witch-effort-${randomUUID()}:`;
  const argv = claudeArguments(args, lean, marker);
  let file = review ? undefined : await open(reportFile, 'wx', 0o600);
  const run = runId();
  const preparation = new AbortController();
  let stopped: NodeJS.Signals | undefined;
  let child: ReturnType<typeof spawn> | undefined;
  let escalation: ReturnType<typeof setTimeout> | undefined;
  let drain: ReturnType<typeof setTimeout> | undefined;
  let unsent: ReturnType<typeof setTimeout> | undefined;
  let sending: ReturnType<typeof setTimeout> | undefined;
  let warnings: Awaited<ReturnType<typeof warningCommand>> | undefined;
  let written = false;
  let sent = review ? 'the plan draft' : 'the prompt';
  /** a plan or file review keeps stdin open until its first result, which can need one resend request. */
  let awaitingResult = !!review;
  let startup: ReturnType<typeof setTimeout> | undefined;
  let expired: Error | undefined;
  /** signals the wrapper sent after a failure; a child that exits on one before any stop arrived failed rather than stopped. */
  const failureSignals = new Set<NodeJS.Signals>();

  const terminate = (signal: NodeJS.Signals) => {
    if (!child || !running(child)) return;

    const failed = !stopped;

    if (child.kill(signal) && failed) failureSignals.add(signal);

    escalation ??= setTimeout(() => {
      if (child && running(child) && child.kill('SIGKILL') && failed)
        failureSignals.add('SIGKILL');
    }, terminateGraceMs);
  };

  const interrupt = () => {
    stopped = 'SIGINT';
    preparation.abort();
    process.stdin.destroy();
    terminate('SIGINT');
  };

  const stop = () => {
    stopped = 'SIGTERM';
    preparation.abort();
    process.stdin.destroy();
    terminate('SIGTERM');
  };

  process.on('SIGINT', interrupt);
  process.on('SIGTERM', stop);
  const suspension = watchSuspension();
  let registered = false;
  let activeTask: ClaudeTask | undefined;
  let tool: FindingsTool | undefined;
  /** the answer of the latest findings call Witch's tool accepted, which a later turn's call replaces. */
  let reported: { text: string; model: string } | undefined;
  let seenResults = 0;

  const reports = new FamiliarReports(binding, run, (error) => {
    activeTask?.failed(error.message);
    preparation.abort(error);
    // unerrored, since a plan review never reads stdin and an error with no reader would end the wrapper
    process.stdin.destroy();
    terminate('SIGTERM');
  });

  try {
    const {
      reviewScope,
      readOnlyReview,
      warnings: warningScope,
      reviewTargets,
      reviewCitationDirectory,
      reviewModel,
      verificationBlockers,
      processReport,
      host,
    } = await registerFamiliar(
      binding,
      run,
      name,
      'claude',
      () => !!stopped,
      review?.inputs,
      !lean && !review,
    );

    registered = true;
    reports.watch(host);
    const reviewing = !!review || readOnlyReview === true;

    if (denied.length && !reviewing)
      throw new Error(
        'Only a registered reviewer can request checkout isolation.',
      );

    const resendFindings =
      reviewTargets &&
      findingsResend(
        reviewTargets,
        reviewCitationDirectory ?? process.cwd(),
        reviewModel,
        verificationBlockers,
      );

    awaitingResult ||= !!resendFindings;

    tool = await startReviewTool(review, {
      reviewTargets,
      reviewCitationDirectory,
      verificationBlockers,
    });

    if (tool) argv.push(...findingsToolArguments(tool));

    if (review)
      startup = setTimeout(() => {
        expired = new Error(
          `Claude plan review inputs were not ready within ${elapsed(startupDeadlineMs)}.`,
        );

        preparation.abort(expired);
      }, startupDeadlineMs);

    if (!lean && !reviewing && warningScope?.directories.length) {
      try {
        warnings = await warningCommand(
          'claude',
          warningScope.directories,
          warningScope.cwd,
          warningScope.stateRoot,
          preparation.signal,
        );

        argv[argv.indexOf('--settings') + 1] = settings(
          lean,
          undefined,
          marker,
          warnings.command,
        );
      } catch (error) {
        if (stopped || preparation.signal.aborted) throw error;

        reports.push({
          status: 'running',
          tools: 0,
          notices: [
            `Claude memory warnings unavailable: ${errorMessage(error)}`,
          ],
        });
      }
    }

    if (reviewing)
      argv[argv.indexOf('--settings') + 1] = settings(
        lean,
        [await controlRoot(binding, preparation.signal), ...denied],
        marker,
      );

    const attempt = review
      ? await review.openReport(reportFile, reviewScope, preparation.signal)
      : undefined;

    if (attempt) file = attempt.file;

    const prepared = attempt ? await reports.prepareReview(attempt) : undefined;

    if (stopped) throw new Error('Familiar stopped before launch.');

    const input = taskInput(
      prepared?.prompt ??
        (await stdinPrompt(
          'Claude',
          () => !!stopped,
          () => reports.error,
        )),
      lean,
    );

    const cwd = prepared?.cwd ?? process.cwd();

    const task = new ClaudeTask(
      cwd,
      (progress) => reports.push(progress),
      reviewing,
      marker,
    );

    activeTask = task;
    const claude = nativeExecutable('claude');

    if (!claude) throw new Error('Native executable not found: claude');

    if (prepared)
      await interruptibleRead(prepared.verifyDirectory, preparation.signal);

    clearTimeout(startup);

    if (reports.error) throw reports.error;
    if (stopped) throw new Error('Familiar stopped before launch.');

    child = nativeLaunch(claude, (executable) =>
      spawn(executable, argv, {
        cwd,
        ...(reviewing && {
          env: { ...process.env, CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS: '1' },
        }),
        stdio: ['pipe', 'pipe', 'pipe'],
        detached: false,
      }),
    );

    const stderr = child.stderr!;
    stderr.pipe(process.stderr, { end: false });

    // a closed stderr reader unpipes Claude's stderr, which would then fill and block Claude
    const resumeStderr = (source: unknown) => {
      if (source === stderr) stderr.resume();
    };

    process.stderr.on('unpipe', resumeStderr);
    stderr.once('close', () => process.stderr.off('unpipe', resumeStderr));
    const childPid = processReport ? child.pid : undefined;

    // progress waits for Witch to accept the process report, so a stalled send can't hold the wrapper past it
    if (childPid !== undefined) reports.hold();

    readLines(child.stdout!, (text) => {
      if (!text.trim()) return;

      try {
        const message: unknown = JSON.parse(text);
        task.message(message);

        if (warnings) {
          try {
            confirmClaudeWarning(warnings.directory, message);
          } catch (error) {
            task.notice(
              `Claude memory warning acknowledgement unavailable: ${errorMessage(error)}`,
            );
          }
        }
      } catch (error) {
        task.failed(`Invalid Claude task JSON: ${errorMessage(error)}`);
      }

      if (reviewing && task.hasFailure) terminate('SIGTERM');

      if (tool && task.results !== seenResults) {
        seenResults = task.results;

        // the newest call the native turn confirmed wins, and a later turn without one, such as a background repeat of the reply, keeps it
        for (const call of tool.take()) {
          const model = task.reportModel(call.receipt);

          if (model) reported = { text: call.answer, model };
        }
      }

      if (!awaitingResult || !task.hasResult) return;

      awaitingResult = false;
      const latest = task.latestAnswer && (reported ?? task.latestAnswer);

      // a stop or a stream failure already terminates the child; a denied tool fails the review whatever the reply says
      const resend =
        !stopped &&
        !task.hasFailure &&
        !task.permissionDenials.length &&
        latest &&
        (review
          ? review.resend(latest.model, latest.text)
          : resendFindings!(latest.model, latest.text));

      if (resend) sent = 'the findings resend request';

      child!.stdin!.end(resend ? taskInput(resend, false) : undefined);
    });

    child.once('error', (error) =>
      task.failed(`Claude could not start: ${error.message}`),
    );

    const sendFailed = (reason: string) => {
      task.failed(`Could not send ${sent}: ${reason}`);
      terminate('SIGTERM');
    };

    // a child exiting on its own or handling a stop also breaks the pipe; its exit, which a loaded host can deliver late, keeps its own reason
    child.stdin!.on('error', (error) => {
      unsent ??= setTimeout(() => {
        if (stopped || !running(child!)) return;

        sendFailed(error.message);
      }, 1000);
    });

    child.once('exit', () => {
      clearTimeout(unsent);
      clearTimeout(escalation);

      // descendants can hold the output pipes open after Claude exits, so the streams are ended here, not waited on
      drain = setTimeout(() => {
        for (const stream of [child!.stdout!, child!.stderr!]) {
          stream.push(null);
          stream.destroy();
        }
      }, 100);
    });

    const exit = new Promise<{
      code: number | null;
      signal: NodeJS.Signals | null;
    }>((resolve) => {
      child!.once('close', (code, signal) => resolve({ code, signal }));
    });

    /** whether Witch accepted the child's report in time for the prompt to go out; a refusal fails the task and stops the child. */
    const reportProcesses = async (pid: number): Promise<boolean> => {
      const outcome = await reportNativeChild({
        binding,
        run,
        pid,
        child: child!,
        signal: preparation.signal,
        reports,
        ended: () => !!stopped || !!escalation,
      });

      if (typeof outcome === 'boolean') return outcome;

      task.failed(outcome.refused);
      terminate('SIGTERM');

      return false;
    };

    if (childPid === undefined || (await reportProcesses(childPid))) {
      child.stdin!.write(input, (error) => {
        written = !error;
      });

      if (!awaitingResult) child.stdin!.end();

      // a failed write leaves stdin destroyed; destroying without an error keeps the child's later close from failing the send twice
      sending = setTimeout(() => {
        if (
          written ||
          child!.stdin!.destroyed ||
          escalation ||
          !running(child!)
        )
          return;

        child!.stdin!.destroy();

        sendFailed(
          `its write did not finish within ${elapsed(startupDeadlineMs)}.`,
        );
      }, startupDeadlineMs);
    }

    const { code, signal } = await exit;
    clearTimeout(drain);
    const suspended = suspension();

    const closed = (signal: NodeJS.Signals | null) => {
      const terminal = task.closed(code, signal);

      return suspended
        ? {
            ...terminal,
            report: [terminal.report, suspended].filter(Boolean).join('\n\n'),
          }
        : terminal;
    };

    // a plan review's receipt can omit the report that carries this diagnostic, and /review reads only the saved answer and stderr
    if (reviewing && task.effortFailure)
      process.stderr.write(`witch: ${task.effortFailure}\n`);

    const failedOut = !!signal && failureSignals.has(signal);

    let terminal = closed(
      stopped ?? (reports.error || failedOut ? null : signal),
    );

    let receiptAvailable: boolean;
    const settled = reviewing ? task.latestAnswer : undefined;
    const result = settled && (reported ?? settled);
    const answer = reviewing ? (result?.text ?? '') : task.answer;

    if (reviewing && terminal.status === 'completed') {
      const reason = task.permissionDenials.length
        ? task.permissionDenials.join('\n')
        : !result
          ? 'Claude exited before the final review turn returned a result.'
          : !result.model
            ? 'Claude ran on an unreported model.'
            : undefined;

      terminal = withEffort(
        {
          ...terminal,
          model: result?.model,
          ...(reason && {
            status: 'failed',
            report: [reason, task.effortFailure].filter(Boolean).join('\n\n'),
          }),
          exhausted: task.pendingExhaustion,
        },
        task.effortFor(result?.model),
      );
    }

    // the saved answer is the accepted call, which the native report doesn't show
    const withFindings = (progress: FamiliarProgress): FamiliarProgress =>
      !review && reported && settled
        ? {
            ...progress,
            report: [progress.report, answer].filter(Boolean).join('\n\n'),
          }
        : progress;

    terminal = withFindings(terminal);

    if (review) {
      const settled = await settlePlanReview(
        file,
        review,
        terminal,
        answer,
        () => !!stopped,
        reports,
      );

      terminal = settled;
      receiptAvailable = settled.receiptAvailable;
    } else {
      terminal = await saveFinalReport(file!, terminal, answer);

      try {
        await reports.finish(terminal);
      } catch (error) {
        if (reportAvailable(file)) {
          task.failed(errorMessage(error));

          terminal = await saveFinalReport(
            file!,
            withFindings(closed(stopped ?? null)),
            answer,
          );
        } else {
          // rebuilding from the native task would drop the failed save from the only remaining copy.
          terminal = {
            ...terminal,
            status: stopped ? 'stopped' : 'failed',
            report: [terminal.report, errorMessage(error)]
              .filter(Boolean)
              .join('\n\n'),
          };
        }
      }

      receiptAvailable = reportAvailable(file);
    }

    const savedPath = receiptAvailable ? `\n\nSaved report: ${reportFile}` : '';
    process.stdout.write(`${terminal.report ?? ''}${savedPath}\n`);

    return exitCode(terminal.status);
  } catch (error) {
    // Git cleanup after the deadline's abort can throw its own error in place of the deadline's
    const message =
      expired && !stopped && error !== expired
        ? `${expired.message}\n${errorMessage(error)}`
        : errorMessage(error);

    let progress: FamiliarProgress = {
      status: stopped ? 'stopped' : 'failed',
      report: message,
    };

    let diagnostic = message;
    let receiptAvailable: boolean;

    try {
      if (review) {
        const result = await settlePlanReview(
          file,
          review,
          progress,
          activeTask?.latestAnswer?.text ?? '',
          () => !!stopped,
          registered ? reports : undefined,
        );

        diagnostic = result.reason ?? message;
        receiptAvailable = result.receiptAvailable;
      } else {
        progress = await saveFinalReport(file!, progress, '');
        diagnostic = progress.report ?? message;
        receiptAvailable = reportAvailable(file);

        // the end row shows the reason, such as a missing prompt, instead of a bare failure
        if (registered && !reports.error)
          await reports.finish(progress).catch((error: unknown) => {
            diagnostic += `\n${errorMessage(error)}`;
          });
      }
    } finally {
      process.stderr.write(`witch: ${diagnostic}\n`);
    }

    if (receiptAvailable) process.stderr.write(`Saved report: ${reportFile}\n`);

    // a stop during an ordinary familiar's failure report leaves the published failure in place
    return review ? (stopped ? 130 : 1) : exitCode(progress.status);
  } finally {
    clearTimeout(startup);
    clearTimeout(sending);
    clearTimeout(unsent);
    clearTimeout(escalation);
    clearTimeout(drain);
    await tool?.close();
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', stop);

    if (warnings) {
      if (child && running(child))
        child.once('close', () => {
          void warnings?.remove();
        });
      else await warnings.remove();
    }

    await closeReport(file);
  }
}
