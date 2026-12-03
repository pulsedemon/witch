import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { open, realpath } from 'node:fs/promises';
import { dirname } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { ClaudeTask, taskInput } from '../agents/claude/task.js';
import type { FamiliarProgress } from '../agents/familiar-report.js';
import { withEffort } from '../agents/familiar-requests.js';
import { nativeExecutable } from '../agents/executable.js';
import { nativeLaunch } from '../agents/native-launch.js';
import { running, terminateGraceMs } from '../agents/shutdown.js';
import { errorMessage } from '../errors.js';
import { readLines } from '../agents/stderr.js';
import {
  callFamiliar,
  closeReport,
  exitCode,
  FamiliarReports,
  registerFamiliar,
  saveFinalReport,
  settlePlanReview,
  startupDeadlineMs,
  watchSuspension,
} from './familiar-run.js';
import type { PlanReview } from './plan-review.js';
import { interruptibleRead } from '../core/review/review-files.js';
import { controlWindow } from '../persistence/control-window.js';
import {
  ControlTimeoutError,
  ControlWithdrawn,
  type ControlBinding,
} from '../persistence/control.js';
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

/** outranks user, project and local settings, so the routed model runs as named and an overload doesn't switch it; lean turns hooks off, and `marker` adds the effort hook. */
function settings(lean: boolean, control?: string, marker?: string) {
  const path = control?.replace(/[\\*?[\]]/g, '\\$&');

  return JSON.stringify({
    env: {
      CLAUDE_CODE_DISABLE_LEGACY_MODEL_REMAP: '1',
      CLAUDE_CODE_NO_MODEL_FALLBACK: '1',
    },
    ...(lean && { disableAllHooks: true }),
    ...(marker && {
      hooks: { PreToolUse: effortHook(marker), Stop: effortHook(marker) },
    }),
    ...(path && {
      permissions: { deny: [`Read(/${path})`, `Read(/${path}/**)`] },
    }),
  });
}

/** a later successful nonempty result replaces the saved answer, and native output cannot identify an acknowledgement. */
export const repeatAnswerInstruction =
  'Your last reply is saved as your final answer. If a background task notification starts a turn after you have answered, end that turn by repeating your complete answer exactly, with nothing else.';

/** stream-json input ignores a positional prompt, so the task prompt comes only from stdin. */
async function stdinPrompt(stopped: () => boolean): Promise<string> {
  const missing = 'Supply the Claude familiar prompt on stdin.';

  if (process.stdin.isTTY) throw new Error(missing);

  let prompt = '';

  // a pipe left open, as a positional-prompt launch leaves it, would otherwise hold the admitted familiar
  const deadline = setTimeout(
    () =>
      process.stdin.destroy(
        new Error(
          `${missing} Its input did not end within ${elapsed(startupDeadlineMs)}.`,
        ),
      ),
    startupDeadlineMs,
  );

  try {
    process.stdin.setEncoding('utf8');

    for await (const chunk of process.stdin) prompt += chunk as string;
  } catch (error) {
    // a stop destroys stdin to end the read, which rejects it as a premature close
    if (stopped())
      throw new Error('Familiar stopped before launch.', { cause: error });

    throw error;
  } finally {
    clearTimeout(deadline);
  }

  if (!prompt.trim()) throw new Error(missing);

  return prompt;
}

/** the wrapper owns the stream protocol and model settings; the native model and permissions remain caller arguments. */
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

export async function runClaudeFamiliar(
  binding: ControlBinding,
  name: string,
  reportFile: string,
  args: readonly string[],
  lean: boolean,
  review?: PlanReview,
): Promise<number> {
  // lean familiars run without hooks and keep the effort Claude reports at launch
  const marker = lean ? undefined : `witch-effort-${randomUUID()}:`;
  const argv = claudeArguments(args, lean, marker);
  let file = review ? undefined : await open(reportFile, 'wx', 0o600);
  const run = randomUUID();
  const preparation = new AbortController();
  let stopped: NodeJS.Signals | undefined;
  let child: ReturnType<typeof spawn> | undefined;
  let escalation: ReturnType<typeof setTimeout> | undefined;
  let drain: ReturnType<typeof setTimeout> | undefined;
  let unsent: ReturnType<typeof setTimeout> | undefined;
  let sending: ReturnType<typeof setTimeout> | undefined;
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

  const reports = new FamiliarReports(binding, run, (error) => {
    activeTask?.failed(error.message);
    terminate('SIGTERM');
  });

  try {
    const { reviewScope, readOnlyReview, processReport } =
      await registerFamiliar(
        binding,
        run,
        name,
        'claude',
        () => !!stopped,
        !!review,
      );

    registered = true;
    const reviewing = !!review || readOnlyReview === true;

    if (review)
      startup = setTimeout(() => {
        expired = new Error(
          `Claude plan review inputs were not ready within ${elapsed(startupDeadlineMs)}.`,
        );

        preparation.abort(expired);
      }, startupDeadlineMs);

    if (reviewing)
      argv[argv.indexOf('--settings') + 1] = settings(
        lean,
        dirname(
          await interruptibleRead(
            () => realpath(binding.directory),
            preparation.signal,
          ),
        ),
        marker,
      );

    const attempt = review
      ? await review.openReport(reportFile, reviewScope, preparation.signal)
      : undefined;

    if (attempt) file = attempt.file;

    const prepared = await attempt?.prepare();

    if (stopped) throw new Error('Familiar stopped before launch.');

    const input = taskInput(
      prepared?.prompt ?? (await stdinPrompt(() => !!stopped)),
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

    child.stderr!.pipe(process.stderr, { end: false });
    const childPid = processReport ? child.pid : undefined;

    // progress waits for Witch to accept the process report, so a stalled send can't hold the wrapper past it
    if (childPid !== undefined) reports.hold();

    readLines(child.stdout!, (text) => {
      if (!text.trim()) return;

      try {
        task.message(JSON.parse(text));
      } catch (error) {
        task.failed(`Invalid Claude task JSON: ${errorMessage(error)}`);
      }

      if (reviewing && task.hasFailure) terminate('SIGTERM');
    });

    child.once('error', (error) =>
      task.failed(`Claude could not start: ${error.message}`),
    );

    const sendFailed = (reason: string) => {
      task.failed(
        `Could not send ${review ? 'the plan draft' : 'the prompt'}: ${reason}`,
      );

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

      // descendants can retain output pipes after Claude exits; native command cleanup owns that group.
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

    /** whether Witch accepted this wrapper's and its child's pids in time for the prompt to go out. each poll gets its own window. */
    const reportProcesses = async (pid: number): Promise<boolean> => {
      const exchange = new AbortController();
      const abandon = () => exchange.abort();
      child!.once('exit', abandon);
      child!.once('close', abandon);
      preparation.signal.addEventListener('abort', abandon, { once: true });

      const abandoned = new Promise<undefined>((resolve) =>
        exchange.signal.addEventListener('abort', () => resolve(undefined), {
          once: true,
        }),
      );

      const late = () =>
        new Error(`Witch did not accept it within ${elapsed(controlWindow)}.`);

      let timer: NodeJS.Timeout | undefined;
      let cutoff: number;
      // mailbox cleanup after a validated reply can run past the cutoff, so the reply's validation time decides
      let validatedAt: number;

      try {
        for (;;) {
          // the mailbox request carries a wall-clock deadline for the host; the wrapper's own cutoff is elapsed time
          const deadline = Date.now() + controlWindow;
          cutoff = performance.now() + controlWindow;
          validatedAt = Infinity;

          // a stalled mailbox operation never reaches callControl's own deadline checks
          const expired = new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(late()), controlWindow);
          });

          const call = callFamiliar(
            binding,
            { kind: 'familiar-process', run, wrapper: process.pid, child: pid },
            {
              deadline,
              signal: exchange.signal,
              validated: () => {
                validatedAt = performance.now();
                clearTimeout(timer);
              },
            },
          );

          const outcome = await Promise.race([call, abandoned, expired]);
          clearTimeout(timer);

          if (!outcome) return false;

          if (outcome.kind === 'familiar-updated') break;

          if (outcome.kind !== 'familiar-pending')
            throw new Error(`Unexpected familiar reply: ${outcome.kind}`);

          // a late pending reply must not open another window
          if (validatedAt >= cutoff) throw late();

          await Promise.race([delay(100), abandoned]);

          if (exchange.signal.aborted) return false;
        }
      } catch (error) {
        if (exchange.signal.aborted) return false;

        // under load the mailbox deadline can beat the window timer; both mean the window lapsed
        const lapsed =
          error instanceof ControlTimeoutError &&
          !(error instanceof ControlWithdrawn);

        task.failed(
          `Witch did not accept the familiar's process report: ${errorMessage(lapsed ? late() : error)}`,
        );

        terminate('SIGTERM');

        return false;
      } finally {
        clearTimeout(timer);
        exchange.abort();
        child!.off('exit', abandon);
        child!.off('close', abandon);
        preparation.signal.removeEventListener('abort', abandon);
      }

      if (stopped || escalation || !running(child!)) return false;

      // a reply validated after the cutoff can cancel a timer that hasn't run yet
      if (validatedAt >= cutoff) {
        task.failed(
          "Witch accepted the familiar's process report after its deadline.",
        );

        terminate('SIGTERM');

        return false;
      }

      reports.release();

      return true;
    };

    if (childPid === undefined || (await reportProcesses(childPid))) {
      child.stdin!.end(input);

      // a finished or failed write leaves stdin destroyed; destroying without an error keeps the child's later close from failing the send twice
      sending = setTimeout(() => {
        if (child!.stdin!.destroyed || escalation || !running(child!)) return;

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

    let receiptAvailable = !!file;
    const result = reviewing ? task.latestAnswer : undefined;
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
      await saveFinalReport(file!, terminal, answer);

      try {
        await reports.finish(terminal);
      } catch (error) {
        task.failed(errorMessage(error));
        terminal = closed(stopped ?? null);
        await saveFinalReport(file!, terminal, answer);
      }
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

    const progress: FamiliarProgress = {
      status: stopped ? 'stopped' : 'failed',
      report: message,
    };

    let diagnostic = message;
    let receiptAvailable = !!file;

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
        await saveFinalReport(file!, progress, '');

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
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', stop);
    await closeReport(file);
  }
}
