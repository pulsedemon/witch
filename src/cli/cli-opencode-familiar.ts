import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { writeSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { dirname, parse } from 'node:path';
import { z } from 'zod';
import { localSettings } from '../agents/local/models.js';
import { DelegationStore } from '../persistence/delegation.js';
import type { FamiliarProgress } from '../agents/familiar-report.js';
import { withEffort } from '../agents/familiar-requests.js';
import { nativeExecutable } from '../agents/executable.js';
import type { OpencodeEvent } from '../agents/opencode/client.js';
import { OpencodeUsage, saveUsage } from '../agents/opencode/usage.js';
import { lmstudio, openrouter } from '../agents/opencode/providers.js';
import type { FamiliarProvider } from '../agents/opencode/providers.js';
import {
  launchOverlap,
  launchRefusal,
} from '../agents/opencode/launch-directory.js';
import { startServer } from '../agents/opencode/server.js';
import type { OpencodeServer } from '../agents/opencode/server.js';
import {
  beforeDeadline,
  NativeStopTimeout,
  stopDeadline,
} from '../agents/shutdown.js';
import { withTail } from '../agents/stderr.js';
import { toolTitle } from '../agents/tool-title.js';
import type { TaskStatus } from '../agents/types.js';
import { interruptibleRead } from '../core/review/review-files.js';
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
  startReviewTool,
} from './familiar-run.js';
import type { PlanReview } from './plan-review.js';
import {
  findingsAcknowledgement,
  type FindingsTool,
} from '../core/review/findings-tool.js';
import { findingsResend } from '../core/review/review.js';

/** the wrapper owns the server, agent and permissions. a familiar chooses only a model `provider` lists and its variant. */
function providerArguments(
  { runtime, models, restriction }: FamiliarProvider,
  args: readonly string[],
): {
  model: string;
  effort?: string;
} {
  const values: { model?: string; effort?: string } = {};

  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!;
    const [flag, inline] = arg.split(/=(.*)/s) as [string, string?];

    if (flag !== '--model' && flag !== '--effort')
      throw new Error(
        `${runtime} familiar mode cannot include ${arg}; it takes only --model and --effort.`,
      );

    const value = inline ?? args[index + 1];

    if (!value || (inline === undefined && value.startsWith('--')))
      throw new Error(`${runtime} option ${flag} requires a value.`);

    if (inline === undefined) index++;

    values[flag === '--model' ? 'model' : 'effort'] = value;
  }

  const { model, effort } = values;
  const listed = models.find(({ id }) => id === model);

  if (!model) throw new Error(`${runtime} familiar mode requires --model.`);

  if (!listed)
    throw new Error(
      `${runtime} runs only ${new Intl.ListFormat('en-GB').format(models.map(({ id }) => id))}, ${restriction}; ${model} is not one.`,
    );

  if (effort && !listed.efforts.includes(effort))
    throw new Error(
      listed.efforts.length
        ? `${listed.label} lists no ${effort} effort; use ${listed.efforts.join(', ')}.`
        : `${listed.label} takes no effort setting; leave --effort out.`,
    );

  return { model, effort };
}

async function localLaunch(homes: string, model: string) {
  const overrides = await DelegationStore.readLocal(dirname(homes));

  const { seconds, tokens, repeat, ...sampling } = localSettings(
    model,
    overrides,
  );

  return {
    seconds,
    body: {
      ...sampling,
      repeat_penalty: repeat,
      max_completion_tokens: tokens,
    },
  };
}

const tokenCount = z.int().nonnegative().catch(0);

const localStep = z.object({
  sessionID: z.string(),
  finish: z.string().optional().catch(undefined),
  tokens: z
    .object({ output: tokenCount, reasoning: tokenCount })
    .optional()
    .catch(undefined),
});

const usageWaitMs = 500;

export const opencodeArguments = (args: readonly string[]) =>
  providerArguments(openrouter, args);

export const localArguments = (args: readonly string[]) =>
  providerArguments(lmstudio, args);

/** a familiar runner for `provider`'s runtime: one opencode server per launch, on a model the provider lists. */
function providerFamiliar(provider: FamiliarProvider) {
  return async (
    binding: ControlBinding,
    name: string,
    reportFile: string,
    args: readonly string[],
    _lean: boolean,
    review?: PlanReview,
    homes?: string,
    denied: readonly string[] = [],
  ): Promise<number> => {
    const { model, effort } = providerArguments(provider, args);
    let file = review ? undefined : await open(reportFile, 'wx', 0o600);
    const run = randomUUID();
    const abort = new AbortController();
    let stopped = false;
    let failure: string | undefined;
    let usage: OpencodeUsage | undefined;
    /** when the run's last execution ended, which dates its usage record. */
    let runEnded: Date | undefined;
    let server: OpencodeServer | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let registered = false;
    let progress: FamiliarProgress = { status: 'running', tools: 0 };
    let status = 'failed' as TaskStatus;
    let outcome: string | undefined;
    /** OpenRouter refused the run for credits. */
    let creditRefused = false as boolean;
    /** a reasoning-only message supersedes earlier text but contributes no text of its own. */
    let answer: { message?: string; texts: string[] } = { texts: [] };
    let tool: FindingsTool | undefined;
    /** the answer of the findings call accepted in the latest run, which a run without one leaves unset. */
    let accepted: string | undefined;
    /** the arguments of each findings call the stream showed the tool acknowledging, since the tool records a call before its reply can be lost. */
    const acknowledged: unknown[] = [];

    const nativeText = () => {
      const text = answer.texts.join('\n\n');

      return text.trim() ? text : '';
    };

    const answerText = () => accepted ?? nativeText();

    const accept = () => {
      const taken = tool?.take();

      return taken &&
        acknowledged.some((input) => isDeepStrictEqual(input, taken.arguments))
        ? taken.answer
        : undefined;
    };

    const fail = (error: unknown) => {
      failure ??= errorMessage(error);
      abort.abort();
    };

    const stopInput = () => {
      // plan reviews never read stdin. a blocked filesystem request may require execve with fd 0 intact.
      if (!review) process.stdin.destroy();
    };

    /** ends the usage save early when a stop lands during it. */
    let interrupt: (() => void) | undefined;
    let limitHit = false;
    let checkDeadline: (() => void) | undefined;

    const limit = (message: string) => {
      if (abort.signal.aborted) return;

      limitHit = true;
      fail(new Error(message));
    };

    const stop = () => {
      checkDeadline?.();

      if (limitHit) return;

      stopped = true;
      stopInput();
      abort.abort();
      interrupt?.();
    };

    const reports = new FamiliarReports(binding, run, (error) => {
      stopInput();
      fail(error);
    });

    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
    const suspension = watchSuspension();

    try {
      const registration = await registerFamiliar(
        binding,
        run,
        name,
        provider.runtime,
        () => stopped,
        !!review,
      );

      registered = true;
      reports.watch(registration.host);

      const resendFindings =
        registration.reviewTargets &&
        findingsResend(
          registration.reviewTargets,
          registration.reviewCitationDirectory ?? process.cwd(),
          registration.reviewModel,
          registration.verificationBlockers,
        );

      tool = await startReviewTool(review, registration);

      timer = setTimeout(
        () =>
          fail(
            new Error(
              `opencode startup did not complete within ${elapsed(startupDeadlineMs)}.`,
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
        prepared?.prompt ??
        (await stdinPrompt(
          provider.runtime,
          () => stopped,
          () => reports.error,
        ));

      const control = await controlRoot(binding, abort.signal);
      const executable = nativeExecutable(provider.runtime);

      if (!executable) throw new Error('Native executable not found: opencode');

      const verifyDirectory = async () => {
        if (prepared)
          await interruptibleRead(prepared.verifyDirectory, abort.signal);
      };

      await verifyDirectory();
      const cwd = prepared?.cwd ?? process.cwd();
      const refused = await launchRefusal(cwd, control, abort.signal, denied);

      if (refused) throw new Error(refused);

      abort.signal.throwIfAborted();

      if (!homes)
        throw new Error(
          "This familiar command names no directory for opencode's server. /restart Witch and launch the familiar with the command it gives then.",
        );

      const local =
        provider === lmstudio
          ? await interruptibleRead(
              () => localLaunch(homes, model),
              abort.signal,
            )
          : undefined;

      await provider.prepare?.(model, abort.signal, homes);
      // the admitted checkout may have been replaced while waiting for the model lock.
      await verifyDirectory();
      abort.signal.throwIfAborted();

      server = await startServer({
        executable,
        cwd,
        homes,
        model,
        provider: local ? { ...provider, body: local.body } : provider,
        denied: [control, ...denied],
        signal: abort.signal,
        findings: tool && { url: tool.url, authorization: tool.authorization },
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

      // opencode's Git lookup can differ from ours. a project at the filesystem root grants its tools nothing
      const overlap = launchOverlap(
        [
          location.directory,
          location.project === parse(location.project).root
            ? undefined
            : location.project,
        ],
        control,
        denied,
      );

      if (overlap) throw new Error(overlap);

      const names = new Map<string, string>();
      const inputs = new Map<string, unknown>();
      const connected = Promise.withResolvers<void>();
      const selected = Promise.withResolvers<void>();
      let session: string | null = null;
      let ended = Promise.withResolvers<void>();

      const receive = (event: OpencodeEvent) => {
        if (event.type === 'server.connected') {
          connected.resolve();

          return;
        }

        if (checkDeadline) {
          checkDeadline();

          if (abort.signal.aborted) return;
        }

        switch (event.type) {
          case 'session.model.selected': {
            if (event.data.sessionID !== session) return;

            const { id, providerID, variant } = event.data.model;

            // another provider's copy of the model would run elsewhere, without what this one promises for the prompt
            if (id !== model || providerID !== provider.id)
              fail(
                new Error(
                  `opencode selected ${providerID}/${id} in place of ${provider.id}/${model}.`,
                ),
              );
            else if (effort && variant !== effort)
              fail(
                new Error(
                  `opencode selected ${variant ?? 'no'} effort in place of ${effort}.`,
                ),
              );
            else selected.resolve();

            progress = withEffort({ ...progress, model: id }, variant);

            break;
          }

          case 'session.tool.input.started':
            names.set(event.data.id, event.data.name);

            return;

          case 'session.tool.success':
            if (
              event.data.content.some(
                ({ text }) => text === findingsAcknowledgement,
              )
            )
              acknowledged.push(inputs.get(event.data.id));

            return;

          case 'session.tool.called':
            inputs.set(event.data.id, event.data.input);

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

          case 'session.reasoning.ended':

          case 'session.text.ended':
            if (answer.message !== event.data.assistantMessageID)
              answer = { message: event.data.assistantMessageID, texts: [] };

            if (event.type === 'session.text.ended')
              answer.texts.push(event.data.text);

            return;

          case 'session.execution.succeeded':
            status = 'completed';
            runEnded = new Date();
            ended.resolve();

            return;

          case 'session.execution.failed': {
            const { message, type, status } = event.data.error;
            outcome = message;
            // opencode also types an upstream 429 quota answer `provider.quota`
            creditRefused = type === 'provider.quota' && status === 402;
            runEnded = new Date();
            ended.resolve();

            return;
          }

          case 'session.execution.interrupted':
            outcome = `opencode interrupted the run: ${event.data.reason}`;
            runEnded = new Date();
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
        throw new Error(
          withTail('opencode exited during the run', exit.tail()),
        );
      });

      void closed.catch(() => {});

      const listening = client
        .listen(receive, abort.signal, (data) => {
          if (!local) return usage?.add(data);

          checkDeadline?.();
          const cap = local.body.max_completion_tokens;
          const step = localStep.safeParse(data);

          if (!step.success || step.data.sessionID !== session) return;

          const { finish, tokens } = step.data;

          if (
            finish === 'length' ||
            (tokens && tokens.output + tokens.reasoning > cap)
          )
            limit(`Local familiar reached its ${cap}-token response limit.`);
        })
        .then(() => {
          throw new Error('opencode closed its event stream during the run.');
        });

      void listening.catch(() => {});

      const duringRun = <T>(...work: Promise<T>[]) =>
        Promise.race([...work, listening, closed, aborted]);

      // subscribe before selecting the model. the event and the HTTP response can arrive in either order
      await duringRun(connected.promise);
      session = await duringRun(client.createSession(abort.signal));
      await duringRun(client.setModel(session, model, effort, abort.signal));
      await duringRun(selected.promise);

      const verify = async () => {
        if (provider.verify)
          await duringRun(provider.verify(model, abort.signal));

        // the startup timer has already ended on a resend. bound the final checkout read as for receipt checks.
        if (prepared)
          await beforeDeadline(
            duringRun(verifyDirectory()),
            stopDeadline(),
          ).catch((error: unknown) => {
            if (!(error instanceof NativeStopTimeout)) throw error;

            throw new Error('Checking the plan review directory timed out.', {
              cause: error,
            });
          });

        abort.signal.throwIfAborted();
      };

      await verify();

      if (provider === openrouter) usage = new OpencodeUsage(session);

      if (local) {
        // execution can begin while the prompt POST is still open.
        clearTimeout(timer);
        const duration = local.seconds * 1000;
        const cutoff = performance.now() + duration;

        const timeout = () =>
          limit(
            `Local familiar reached its ${local.seconds}-second run limit.`,
          );

        checkDeadline = () => {
          if (performance.now() >= cutoff) timeout();
        };

        timer = setTimeout(timeout, duration);
      }

      // a terminal event also confirms delivery when the prompt response stays open
      await duringRun(
        client.prompt(session, prompt, abort.signal),
        ended.promise,
      );

      if (!local) clearTimeout(timer);

      reports.push(progress);
      await duringRun(ended.promise);
      accepted = accept();
      const text = answerText();

      const resend =
        !failure &&
        status === 'completed' &&
        (review
          ? review.resend(progress.model, text)
          : resendFindings?.(progress.model, text));

      if (resend) {
        status = 'failed';
        answer = { texts: [] };
        accepted = undefined;
        acknowledged.length = 0;
        ended = Promise.withResolvers<void>();
        await verify();
        checkDeadline?.();
        abort.signal.throwIfAborted();
        // the stream can finish the resend before its POST returns. only an earlier failure should end the wait
        void client.prompt(session, resend, abort.signal).catch(ended.reject);
        await duringRun(ended.promise);
        accepted = accept();
      }
    } catch (error) {
      checkDeadline?.();

      if (!stopped) failure ??= errorMessage(error);
    } finally {
      runEnded ??= new Date();
      clearTimeout(timer);
      abort.abort();

      await server?.stop().catch((error: unknown) => {
        failure ??= `Could not stop opencode: ${errorMessage(error)}`;
      });

      await tool?.close();
    }

    try {
      const text = answerText();

      if (status === 'completed' && !text) {
        const reason = answer.texts.length
          ? "the text of the model's last message was blank"
          : answer.message
            ? "the model's last message held only reasoning"
            : 'it sent no message text';

        failure ??= `opencode completed without a final answer: ${reason}.`;
      }

      status = stopped ? 'stopped' : failure ? 'failed' : status;

      const terminal: FamiliarProgress = {
        ...progress,
        status,
        // no reset: the retry time a 402 carries only waits out requests in flight, and a low balance refuses again after it
        ...(status === 'failed' && creditRefused && { exhausted: {} }),
        report: [
          nativeText(),
          accepted,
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
        failure,
        reports: registered ? reports : undefined,
      });
    } finally {
      if (usage && homes) {
        const interrupted = new Promise<void>(
          (resolve) => (interrupt = resolve),
        );

        // Witch kills the wrapper soon after a stop, and a review receipt waits on its exit
        await beforeDeadline(
          Promise.race([
            saveUsage(homes, usage.record(model, runEnded)),
            interrupted,
          ]),
          performance.now() + usageWaitMs,
        ).catch((error: unknown) => {
          const cause =
            error instanceof NativeStopTimeout
              ? 'the write did not finish in time'
              : errorMessage(error);

          try {
            writeSync(2, `Could not save opencode usage: ${cause}\n`);
          } catch {
            // a settled review exits 0 even when its stderr reader has gone
          }
        });
      }

      process.off('SIGINT', stop);
      process.off('SIGTERM', stop);
      await closeReport(file);
    }
  };
}

export const runOpencodeFamiliar = providerFamiliar(openrouter);
export const runLocalFamiliar = providerFamiliar(lmstudio);
