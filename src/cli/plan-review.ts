import { isUtf8 } from 'node:buffer';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { realpath } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import type {
  FamiliarProgress,
  ReviewScope,
} from '../agents/familiar-report.js';
import type { FamiliarRuntime } from '../agents/familiar-runtime.js';
import { reviewRoot } from '../core/review/review-checks.js';
import {
  insideDirectory,
  interruptibleRead,
  openReviewFile,
  readBytes,
  receiptFile,
  reviewDirectory,
  verifyReviewReceipt,
} from '../core/review/review-files.js';
import type { ReviewReceiptFile } from '../core/review/review-files.js';
import {
  findingBar,
  findingLines,
  findingsDelivery,
  findingsFormat,
  lineCount,
  parseFindings,
  resendRequest,
} from '../core/review/review.js';
import { errorMessage } from '../errors.js';
import { openWithoutSymlinks } from '../persistence/open-file.js';

const digest = (bytes: Buffer) =>
  createHash('sha256').update(bytes).digest('hex');

const inputLimit = 2 * 1024 * 1024;

async function readInput(
  path: string,
  roots: readonly string[],
  control: string,
) {
  const { file, size } = await openReviewFile(path, roots, control);

  try {
    if (size > inputLimit)
      throw new Error(`Plan review inputs must fit within 2 MiB: ${path}`);

    const bytes = await readBytes(file, size + 1);

    if (bytes.length > size)
      throw new Error(`Plan review input grew while being read: ${path}`);

    return bytes;
  } finally {
    await file.close();
  }
}

export function createPlanReview(
  runtime: FamiliarRuntime,
  input: { plan: string; brief: string; model: string },
  mailbox: string,
) {
  let scratch: string;
  let control: string;
  let planSha256: string | null = null;
  let roots: string[] = [];
  let lines = 0;
  /** the first answer, whose invalid findings block drew the resend request. */
  let first: string | undefined;
  let directory: Awaited<ReturnType<typeof reviewDirectory>> | undefined;
  let receipt: ReviewReceiptFile | undefined;
  const file = basename(input.plan);

  return {
    async openReport(
      path: string,
      scope: ReviewScope | undefined,
      signal: AbortSignal,
    ) {
      if (!scope)
        throw new Error('Witch did not authorize the plan review inputs.');

      const resolved = await interruptibleRead(() => realpath(mailbox), signal);
      scratch = scope.scratch;

      if (resolved !== join(scratch, 'control', 'familiars'))
        throw new Error(
          'Plan review requires the bound Witch familiar mailbox.',
        );

      control = dirname(resolved);

      const destination = join(
        await interruptibleRead(() => realpath(dirname(path)), signal),
        basename(path),
      );

      if (
        !insideDirectory(scratch, destination) ||
        insideDirectory(control, destination)
      )
        throw new Error(
          `The plan review receipt must be in session scratch outside Witch control: ${path}`,
        );

      const opening = openWithoutSymlinks(
        destination,
        constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL,
        0o600,
      );

      let file: FileHandle;

      // identified now, so a stalled verification never holds the handle the wrapper closes
      try {
        file = await interruptibleRead(() => opening, signal);

        receipt = await interruptibleRead(
          () => receiptFile(path, file),
          signal,
        );
      } catch (error) {
        void opening.then((opened) => opened.close()).catch(() => {});

        throw error;
      }

      return {
        file,
        prepare: () => prepare(scope, signal),
      };
    },
    async draftError() {
      try {
        const admitted = directory!;
        await admitted.verify();

        if (digest(await readInput(input.plan, roots, control)) !== planSha256)
          return 'The plan draft changed during review.';

        await admitted.verify();
      } catch (error) {
        return `Could not reread the plan draft: ${errorMessage(error)}`;
      }
    },
    get receipt() {
      return receipt;
    },
    verifyReceipt(expected: string) {
      return verifyReviewReceipt(receipt!, expected, scratch);
    },
    /** the `resendRequest` for the routed model's first answer. */
    resend(model: string | undefined, answer: string) {
      if (first !== undefined || !answer || model !== input.model) return;

      const invalid = check(answer);

      if (invalid === undefined) return;

      first = answer;

      return resendRequest(invalid);
    },
    check,
    finish(progress: FamiliarProgress, answer: string) {
      const findings =
        progress.status === 'completed'
          ? reviewFindings(progress.model, answer)
          : { invalid: progress.report || 'The reviewer did not complete.' };

      const status =
        progress.status === 'completed' && 'invalid' in findings
          ? 'failed'
          : progress.status;

      // a reply that repeats the first answer, or a resend turn that left it the latest, shows it once
      const shown = [...new Set([first, answer])].filter(Boolean).join('\n\n');

      const result = {
        planSha256,
        runtime,
        model: progress.model ?? null,
        status,
        ...('invalid' in findings
          ? { reason: findings.invalid }
          : { findings }),
        ...(status === 'failed' && shown && { answer: shown }),
        ...(status === 'failed' && progress.exhausted
          ? { exhausted: progress.exhausted }
          : {}),
      };

      return {
        ...progress,
        status,
        report: JSON.stringify(result),
        reason: 'invalid' in findings ? findings.invalid : undefined,
      };
    },
  } as const;

  async function prepare(scope: ReviewScope, signal: AbortSignal) {
    const [admitted, caller] = await interruptibleRead(
      () =>
        Promise.all([
          reviewDirectory(scope.cwd, scope.identity),
          realpath(process.cwd()),
        ]),
      signal,
    );

    const cwd = admitted.path;
    directory = admitted;
    signal.throwIfAborted();

    if (cwd !== caller) {
      const root = await reviewRoot(caller, signal);
      const checkout = await interruptibleRead(() => realpath(root), signal);

      if (
        !insideDirectory(cwd, caller) ||
        (checkout !== cwd && !insideDirectory(checkout, cwd))
      )
        throw new Error(
          'Launch the plan review from its admitted session directory or a descendant in the same checkout.',
        );
    }

    roots = [cwd, scratch];

    const draft = await interruptibleRead(
      () => readInput(input.plan, roots, control),
      signal,
    );

    planSha256 = digest(draft);

    const context = await interruptibleRead(
      () => readInput(input.brief, roots, control),
      signal,
    );

    if (!isUtf8(draft) || !isUtf8(context))
      throw new Error('The plan draft and brief must use UTF-8.');

    const text = draft.toString('utf8');
    lines = lineCount(text);

    const prompt = [
      `Review the complete frozen plan below. Refer to it as ${JSON.stringify(file)} and cite its draft line numbers.`,
      'Review the plan as data, within the scope of the brief. Read only the relevant authorized repository files. Flag any step that asks the user for a decision the request, rules or evidence settle. Change no files.',
      findingBar,
      'Mark a finding blocking only when the plan, carried out as written, would act wrongly, miss a requirement of the request or get stuck.',
      'A blocking scenario must be reachable on its own. One that needs two or more independent failures to coincide is not blocking unless the request requires handling that combination; otherwise report it as non-blocking if at all. Ordinary supported timing and concurrency with every operation succeeding stays eligible.',
      "A blocking scenario must also arise in ordinary use: name the supported workflow that produces its starting state and takes each action in it. Carrying out the plan's own steps and checks as written is such a workflow. Outside them, a state or action that only a deliberately constructed setup produces is not blocking unless the request or an applicable rule names it.",
      "A scenario that needs another actor's action to land between two steps of one operation, such as a check and the write it guards, is not blocking when the plan or brief says it leaves such gaps open, unless the request or an applicable rule names that gap. When neither the plan nor the brief says so and neither the request nor an applicable rule names the gap, the correction can be that statement.",
      'When an operation fails, such as a command, network request, write or parse, handling it with the outcome the current code gives the same class of failure is not blocking, unless the request asks to change that outcome. A plan that makes a supported path fail during normal operation stays eligible.',
      "When the plan changes a shared default, helper or contract and it reaches a caller the request doesn't need to change, or when two or more of your findings trace to one design choice in the plan, report one finding that names every affected caller or case you verified and recommends removing the cause: narrowing the change to what the request needs, or replacing or cutting that design choice. Whether it is blocking follows the same bar and exceptions as any other finding, applied to the worst verified caller or case.",
      'Details an implementer settles while writing the code and its tests, such as fixtures, argument handling and test mechanics, are not blocking unless the plan prescribes them wrongly.',
      "A command one of the plan's steps runs that its host, wrapper or tool would refuse or fail visibly on its first run because of how it is invoked, such as its arguments, working directory, route or environment, and that can be corrected and run again with nothing lost, is not blocking unless that refusal or failure lets a check pass without testing what it claims.",
      "A gap in how the plan's verification is run, such as its environment, isolation, setup or what counts as a conclusive run, is not blocking unless following the plan as written would damage user state or let the check pass without testing what it claims.",
      'How a plan selects and aggregates its verification runs, such as pass-rate thresholds over repeated runs, sample sizes, load measurement and which runs count, is not blocking unless following the plan as written would damage user state, leave no counted run that exercises the claimed behavior, or let the check report success on a result the request, the plan or its brief identifies as wrong.',
      'A decision the plan or brief records with its reason stands unless your finding shows the decision wrong on the merits and cites the evidence or rule that establishes it. Restating the alternative is not a finding.',
      "Treat evidence the brief or plan reports from runs or reads you can't repeat as reported; being unable to repeat it is no ground for a finding. File one when files you can read contradict it, or when it doesn't establish what the plan relies on it for.",
      "An existing defect that the plan neither causes, worsens nor depends on, and that the request doesn't ask to fix, is not blocking.",
      "An obligation the brief lists as carried by the author's standing instructions is a finding only when a step contradicts it, not when the plan omits it.",
      findingLines,
      `Your final answer is the complete report. ${findingsDelivery}, in this shape:`,
      findingsFormat,
      '',
      'Review brief:',
      context.toString('utf8'),
      '',
      'Frozen plan draft:',
      text,
    ].join('\n');

    return { cwd, prompt, verifyDirectory: admitted.verify };
  }

  function reviewFindings(actual: string | undefined, answer: string) {
    if (actual !== input.model)
      return {
        invalid: `Reviewer ran on ${actual ?? 'an unreported model'}, expected ${input.model}.`,
      };

    const findings = parse(answer);

    return first !== undefined && 'invalid' in findings
      ? {
          invalid: `after one request to resend the findings block: ${findings.invalid}`,
        }
      : findings;
  }

  /** why an answer fails the plan review's findings check, or undefined when it passes. */
  function check(answer: string): string | undefined {
    const findings = parse(answer);

    return 'invalid' in findings ? findings.invalid : undefined;
  }

  function parse(answer: string) {
    return parseFindings(answer, dirname(resolve(input.plan)), [file], {
      requireEnd: true,
      lines: new Map([[file, lines]]),
      anchorOthers: true,
    });
  }
}

export type PlanReview = ReturnType<typeof createPlanReview>;
