import { isAbsolute, normalize, relative } from 'node:path';
import { formatPatch, structuredPatch } from 'diff';
import { z } from 'zod';
import { errorMessage, issuesText } from '../../errors.js';
import { quote } from '../../shell.js';
import {
  familiarOption,
  familiarRuntimeSchema,
  type FamiliarRuntime,
} from '../../agents/familiar-runtime.js';
import type { CheckFailure } from './review-checks.js';
import type { Routed } from '../runtime/routing.js';

const finding = {
  file: z.string(),
  line: z.number().int().nonnegative(),
  blocking: z.boolean(),
  summary: z.string(),
  correction: z.string(),
};

/** a reviewer's stray key on one finding is dropped rather than failing its whole report. */
const findingsSchema = z.strictObject({
  findings: z.array(z.object(finding)),
});

export type Finding = z.infer<typeof findingsSchema>['findings'][number];

const completedReceipt = z.strictObject({
  findings: z.array(z.strictObject(finding)),
  status: z.literal('completed'),
  runtime: familiarRuntimeSchema,
  model: z.string().min(1),
  planSha256: z.string().regex(/^[a-f0-9]{64}$/),
});

export function readCompletedReceipt(report: string | undefined) {
  if (!report) return;

  try {
    return completedReceipt.safeParse(JSON.parse(report)).data;
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
}

/** what counts as a finding, for reviewers and for the turns that decline findings failing it. */
export const findingBar =
  'A finding must show that the reviewed text would mislead or slow a reader, act wrongly, or leave a concrete defect such as a typo, dead code or a stale comment. A preference, such as wording, naming or ordering, with no such effect is not a finding.';

export const findingLines =
  'In each finding, line is a line of the file named in file, never of a file it cites. Use line 0 for a finding about that file as a whole or something it leaves out.';

export const findingsFormat = [
  '```json',
  '{"findings":[{"file":"path","line":1,"blocking":true,"summary":"what is wrong","correction":"the minimal fix"}]}',
  '```',
].join('\n');

/** the one follow-up prompt for an answer whose findings block fails validation; resending can't fix any other failure. */
export function resendRequest(invalid: string): string {
  return [
    'Witch could not use your findings block:',
    invalid,
    'Resend your findings in exactly this shape, with a review target in each file, what is wrong in summary and the minimal fix in correction. Read and change nothing, and reply with only the fenced block.',
    findingsFormat,
  ].join('\n');
}

/** a file reviewer's `resendRequest` for its first answer that fails the findings check `/review` applies to its report. */
export function findingsResend(files: readonly string[], cwd: string) {
  let asked = false;

  return (answer: string) => {
    if (asked || !answer) return;

    const findings = parseFindings(answer, cwd, files);

    if (!('invalid' in findings)) return;

    asked = true;

    return resendRequest(findings.invalid);
  };
}

/** the parsed last fenced json block, unless a later json fence remains open. `requireEnd` permits only whitespace after it. */
function lastJsonBlock(
  report: string,
  requireEnd: boolean,
): { json: unknown } | { invalid: string } {
  let open:
    { start: number; marker: string; size: number; json: boolean } | undefined;

  let last: { start: number; end: number; after: number } | undefined;

  for (const fence of report.matchAll(
    /^[ \t]{0,3}(`{3,}|~{3,})([^\r\n]*)\r?$/gm,
  )) {
    const run = fence[1]!;
    const marker = run[0]!;
    const info = fence[2]!.trim();
    const after = fence.index + fence[0].length;

    if (!open) {
      if (marker === '`' && info.includes('`')) continue;

      open = {
        start: after,
        marker,
        size: run.length,
        json: /^json(?:\s|$)/.test(info),
      };
    } else if (!info && marker === open.marker && run.length >= open.size) {
      if (open.json) last = { start: open.start, end: fence.index, after };

      open = undefined;
    }
  }

  if (!last) return { invalid: 'no closed json block' };

  if (open?.json)
    return { invalid: 'a json block opens after the last closed one' };

  if (requireEnd && report.slice(last.after).trim())
    return { invalid: 'the findings block must end the final answer' };

  try {
    return { json: JSON.parse(report.slice(last.start, last.end)) };
  } catch (error) {
    return { invalid: errorMessage(error) };
  }
}

/** `lines`, each target's line count, moves a finding past its target's end to line 0 of that target, its citation prefixed to the summary. `anchorOthers` moves a finding on any other file onto the first target that way instead of failing the report. */
export function parseFindings(
  report: string,
  cwd: string,
  files: readonly string[],
  {
    requireEnd = false,
    lines,
    anchorOthers = false,
  }: {
    requireEnd?: boolean;
    lines?: ReadonlyMap<string, number>;
    anchorOthers?: boolean;
  } = {},
): Finding[] | { invalid: string } {
  const block = lastJsonBlock(report, requireEnd);

  if ('invalid' in block) return block;

  const result = findingsSchema.safeParse(block.json);

  if (!result.success)
    return {
      invalid: issuesText(result.error),
    };

  const findings: Finding[] = [];

  for (const finding of result.data.findings) {
    const file = normalize(
      isAbsolute(finding.file) ? relative(cwd, finding.file) : finding.file,
    );

    const target = files.includes(file);

    if (target && finding.line <= (lines?.get(file) ?? Infinity))
      findings.push({ ...finding, file });
    else if (target || anchorOthers)
      findings.push({
        ...finding,
        file: target ? file : files[0]!,
        line: 0,
        summary: `${located(finding)}: ${finding.summary}`,
      });
    else return { invalid: `${finding.file} is not a review target` };
  }

  return findings;
}

const declinesSchema = z.object({
  declined: z.array(
    z.object({
      blocker: z.number().int().positive(),
      reason: z.string().trim().min(1),
    }),
  ),
});

/** a blocking finding a correction turn declined as false or failing `findingBar`, with its reason. */
export interface Declined {
  finding: Finding;
  reason: string;
}

/** the blockers, numbered from 1 as `correctionPrompt` lists them, that a correction turn's reply declines; none when its block is missing, invalid or doesn't end the reply. */
export function parseDeclines(
  reply: string,
  blockers: readonly Finding[],
): Declined[] {
  const block = lastJsonBlock(reply, true);

  const result =
    'json' in block ? declinesSchema.safeParse(block.json) : undefined;

  const declined = new Map<number, string>();

  for (const { blocker, reason } of result?.data?.declined ?? [])
    if (blocker <= blockers.length) declined.set(blocker, reason);

  return [...declined].map(([blocker, reason]) => ({
    finding: blockers[blocker - 1]!,
    reason,
  }));
}

/** a text's lines, not counting the empty one after a final newline. */
export function lineCount(text: string): number {
  return text ? text.split('\n').length - Number(text.endsWith('\n')) : 0;
}

/** the targets' contents by cwd-relative path. */
export type Texts = Readonly<Record<string, string>>;

/** the diff between two snapshots, the after-side lines it added, and its added plus removed lines over the after side's length. */
export function changes(
  before: Texts,
  after: Texts,
): { diff: string; changed: Map<string, Set<number>>; ratio: number } {
  const patches = [];
  const changed = new Map<string, Set<number>>();
  let touched = 0;
  let total = 0;

  for (const file of new Set([...Object.keys(before), ...Object.keys(after)])) {
    const text = after[file] ?? '';
    total += lineCount(text);
    const patch = structuredPatch(file, file, before[file] ?? '', text);

    if (!patch.hunks.length) continue;

    patches.push(patch);
    const lines = new Set<number>();

    for (const hunk of patch.hunks) {
      let line = hunk.newStart;

      for (const row of hunk.lines) {
        if (row.startsWith('+')) {
          lines.add(line++);
          touched++;
        } else if (row.startsWith('-')) touched++;
        else if (row.startsWith(' ')) line++;
      }
    }

    if (lines.size) changed.set(file, lines);
  }

  return {
    diff: patches.length ? formatPatch(patches) : '',
    changed,
    ratio: total ? touched / total : touched ? Infinity : 0,
  };
}

/**
 * the blockers whose line a correction neither replaced, removed nor inserted beside; a line-0 blocker counts as applied
 * once its file changed. a hunk that replaces lines and adds more doesn't say which edge its added lines sit on, so a
 * blocker at either edge is uncertain rather than touched or untouched.
 */
export function untouched(
  blockers: readonly Finding[],
  before: Texts,
  after: Texts,
): { untouched: Finding[]; uncertain: Finding[] } {
  const result = { untouched: [] as Finding[], uncertain: [] as Finding[] };

  for (const file of new Set(blockers.map(({ file }) => file))) {
    const touched = new Set<number>();
    const edges = new Set<number>();

    for (const { oldStart, oldLines, newLines } of structuredPatch(
      file,
      file,
      before[file] ?? '',
      after[file] ?? '',
      '',
      '',
      { context: 0 },
    ).hunks) {
      touched.add(0);

      // a zero-line hunk inserts before `oldStart`
      if (!oldLines) touched.add(oldStart - 1).add(oldStart);
      else if (newLines > oldLines)
        edges.add(oldStart - 1).add(oldStart + oldLines);

      for (let line = oldStart; line < oldStart + oldLines; line++)
        touched.add(line);
    }

    for (const blocker of blockers)
      if (blocker.file === file && !touched.has(blocker.line))
        (edges.has(blocker.line) ? result.uncertain : result.untouched).push(
          blocker,
        );
  }

  return result;
}

type Scope = Round['scope'];

interface NextRound {
  number: number;
  closing: boolean;
}

export interface Round {
  number: number;
  scope: 'diff' | 'full';
  /** the runtimes whose reviewers ran, after sitting out was applied. */
  runtimes: readonly string[];
}

/** one reviewer's findings. */
export interface Review {
  runtime: string;
  findings: readonly Finding[];
}

export interface SitOut {
  runtime: string;
  why: string;
}

/** after a round's reviewers report: settle, or the blockers to correct and who sits out next. */
export function decide({
  round,
  reviews,
  previousChanges,
}: {
  round: Round;
  reviews: readonly Review[];
  previousChanges?: Map<string, Set<number>>;
}):
  | { stop: string }
  | { blockers: Finding[]; sittingOut: SitOut[]; stopAfter?: string } {
  const blockers = reviews.flatMap(({ findings }) =>
    findings.filter(({ blocking }) => blocking),
  );

  if (!blockers.length)
    return round.scope === 'full'
      ? {
          stop: `settled: round ${round.number} found no blockers in a full pass`,
        }
      : { blockers, sittingOut: [] };

  if (
    previousChanges &&
    blockers.every(({ file, line }) => previousChanges.get(file)?.has(line))
  )
    return {
      blockers,
      sittingOut: [],
      stopAfter: 'every blocker sat on lines corrected since the last round',
    };

  return {
    blockers,
    sittingOut: round.runtimes
      .filter((runtime) =>
        reviews
          .filter((review) => review.runtime === runtime)
          .every(({ findings }) => !findings.some(({ blocking }) => blocking)),
      )
      .map((runtime) => ({
        runtime,
        why: `its reviewers found no blockers in round ${round.number}`,
      })),
  };
}

/**
 * after `decide` keeps going, once its findings, if any, reached the correction turn: stop, or the next round.
 * when the turn declined every blocker and changed nothing, there is no diff to review, so a closing pass follows.
 * a regression stop has no later pass, so it succeeds only when the turn touched every blocker it didn't decline; an
 * uncertain one sends the review to another round instead.
 */
export function afterCorrection({
  round,
  blockers,
  declined,
  untouched,
  uncertain,
  sittingOut,
  stopAfter,
  changedDuring,
}: {
  round: Round;
  blockers: number;
  declined: number;
  /** the blockers the turn neither declined nor changed the line of. */
  untouched: number;
  /** the blockers the turn didn't decline that sit at the edge of a hunk that replaced and added lines. */
  uncertain: number;
  sittingOut: readonly SitOut[];
  stopAfter?: string;
  changedDuring: boolean;
}): { stop: string; ok: boolean } | { next: NextRound; sittingOut: SitOut[] } {
  if (blockers > declined && !changedDuring)
    return { stop: 'the blockers were not applied', ok: false };

  if (stopAfter && untouched)
    return {
      stop: `${stopAfter}, and the correction left ${untouched} of those lines unchanged`,
      ok: false,
    };

  if (stopAfter && !uncertain) return { stop: stopAfter, ok: true };

  return blockers && changedDuring
    ? {
        next: { number: round.number + 1, closing: false },
        sittingOut: [...sittingOut],
      }
    : { next: { number: round.number + 1, closing: true }, sittingOut: [] };
}

/** round 1, a closing pass and a large diff review the full text. */
export function scopeFor(next: NextRound, ratio: number): Scope {
  return next.number === 1 || next.closing || ratio > 0.5 ? 'full' : 'diff';
}

function located({ file, line }: { file: string; line: number }): string {
  return line ? `${file}:${line}` : file;
}

/** a correction turn's fixed instruction and the findings or failures it fixes, which quote untrusted text and travel as a report. */
export interface Correction {
  instruction: string;
  report: string;
}

/** the turn that applies a round's findings, or fixes the mechanical failures before any reviewer reads the text. */
export function correctionPrompt(
  input:
    { findings: readonly Finding[] } | { failures: readonly CheckFailure[] },
): Correction {
  // a failure message quotes the reviewed text, so it travels as a report too
  if ('failures' in input)
    return {
      instruction: [
        'Witch review: fix the mechanical check failures in the review targets, attached as a report. Edit only the targets. Leave a proper noun in its own case even when a check flags it.',
        '',
        'Reply with one line per changed file.',
      ].join('\n'),
      report: input.failures
        .map((failure) => `- ${located(failure)}: ${failure.message}`)
        .join('\n'),
    };

  const item = (finding: Finding, marker = '-') =>
    `${marker} ${located(finding)}: ${finding.summary}\n  Correction: ${finding.correction}`;

  const blockers = input.findings.filter(({ blocking }) => blocking);
  const others = input.findings.filter(({ blocking }) => !blocking);

  const instruction = [
    "Witch review: this round's reviewers reported findings, attached as a report. Edit only the review targets, and start no review of your own.",
    ...(blockers.length
      ? [
          '',
          `Blocking, numbered from 1 in the report. Verify each one against the code it cites and apply it. Decline one only when you verify it is false or fails this bar: ${findingBar}`,
        ]
      : []),
    ...(others.length
      ? [
          '',
          `Non-blocking. Decline in one line each one that fails ${blockers.length ? 'the bar above.' : `this bar: ${findingBar}`} Fix each other one whose change is small. For any other, search open and closed issues in this repository first and reuse a match; otherwise create one issue naming the location, the finding and a checkable completion condition.`,
        ]
      : []),
    '',
    'Reply with one line per changed file and one per issue reused or created.',
    ...(blockers.length
      ? [
          'End the reply with a fenced json block naming each blocker you declined by its number and the evidence that it is false or fails the bar, or an empty list:',
          '```json',
          '{"declined":[{"blocker":1,"reason":"why it is declined"}]}',
          '```',
        ]
      : []),
  ].join('\n');

  const report = [
    ...(blockers.length
      ? [
          'Blocking:',
          ...blockers.map((finding, index) => item(finding, `${index + 1}.`)),
        ]
      : []),
    ...(others.length
      ? [
          ...(blockers.length ? [''] : []),
          'Non-blocking:',
          ...others.map((finding) => item(finding)),
        ]
      : []),
  ].join('\n');

  return { instruction, report };
}

/** `text` in a backtick fence longer than any run inside it, so the text can't close it; its final newline is the fence's. */
function fenced(text: string, info = ''): string {
  const longest = (text.match(/`+/g) ?? []).reduce(
    (most, run) => Math.max(most, run.length),
    0,
  );

  const fence = '`'.repeat(Math.max(3, longest + 1));

  return `${fence}${info}\n${text.endsWith('\n') ? text.slice(0, -1) : text}\n${fence}`;
}

/** what a reviewer reads on stdin. */
export function brief({
  texts,
  scope,
  diff,
  known,
  declined,
}: {
  texts: Texts;
  scope: Scope;
  diff?: string;
  known: readonly CheckFailure[];
  declined: readonly Declined[];
}): string {
  return [
    'You are reviewing these files for Witch:',
    ...Object.keys(texts).map((file) => `- ${file}`),
    '',
    "The blocks below hold the complete frozen target text and are the only source for it. Use the path above each block in findings. Line numbers count from each block's first line. Read other repository files only for context.",
    ...Object.entries(texts).flatMap(([file, text]) => [
      '',
      file,
      fenced(text),
    ]),
    '',
    scope === 'diff' && diff
      ? `Review the changes since the last round, below. Verify every changed passage completely and spot-check the rest.\n\n${fenced(diff, 'diff')}`
      : 'Review the full text of every file.',
    '',
    findingBar,
    'Mark a finding blocking only when the text would mislead or act wrongly. File a finding about cited code on the target line that cites it. Change no file.',
    ...(known.length
      ? [
          '',
          'These mechanical failures are already reported. Do not file them again:',
          ...known.map(
            (failure) => `- ${located(failure)}: ${failure.message}`,
          ),
        ]
      : []),
    ...(declined.length
      ? [
          '',
          'Earlier corrections declined these blockers as false or failing the bar. Do not file one again unless a later change makes its recorded reason no longer hold:',
          ...declined.map(
            ({ finding, reason }) =>
              `- ${located(finding)}: ${finding.summary}\n  Declined: ${reason}`,
          ),
        ]
      : []),
    '',
    findingLines,
    'End your report with a fenced json block in exactly this shape, using the paths listed above:',
    '',
    findingsFormat,
  ].join('\n');
}

/** each runtime's native arguments for a lean read-only reviewer. */
const reviewers: Readonly<
  Record<FamiliarRuntime, (model: string, effort?: string) => string[]>
> = {
  claude: (model, effort) => [
    '--model',
    model,
    ...(effort ? ['--effort', effort] : []),
    '--tools',
    'Read',
    'Grep',
    'Glob',
    '--allowedTools',
    'Read',
    'Grep',
    'Glob',
    '--permission-prompts',
    'none',
    '--permission-mode',
    'dontAsk',
  ],
  codex: (model, effort) => [
    '-c',
    `model=${JSON.stringify(model)}`,
    ...(effort
      ? ['-c', `model_reasoning_effort=${JSON.stringify(effort)}`]
      : []),
    '-c',
    'sandbox_mode="read-only"',
    '-c',
    'approval_policy="never"',
    '-c',
    'features.hooks=false',
    '-c',
    'notify=[]',
  ],
  // the wrapper supplies opencode's read-only agent
  opencode: (model, effort) => [
    '--model',
    model,
    ...(effort ? ['--effort', effort] : []),
  ],
};

export function reviewerArguments(
  runtime: FamiliarRuntime,
  model: string,
  effort?: string,
): string[] {
  return reviewers[runtime](model, effort);
}

/** the familiar wrapper command for one routed reviewer, read-only and lean: no MCP server or spell catalog, every spell disabled on Codex, and no hooks on Claude. */
export function reviewerCommand({
  prefix,
  route,
  name,
  reportFile,
  briefFile,
}: {
  prefix: string;
  route: Routed;
  name: string;
  reportFile: string;
  briefFile: string;
}): string {
  const runtime = familiarRuntimeSchema.parse(route.runtime);

  return [
    prefix,
    `--${familiarOption(runtime)}`,
    quote(name),
    '--report-file',
    quote(reportFile),
    '--lean',
    '--',
    ...reviewerArguments(runtime, route.model, route.effort).map(quote),
    '<',
    quote(briefFile),
  ].join(' ');
}
