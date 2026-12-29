import { createHash, randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Correction } from './review.js';
import type { Unsettled } from './review-host.js';

// Codex keeps report entries verbatim through compaction.
const inlineBytes = 16 * 1024;
export const correctionReportType = 'witch-correction-report';

const fileInstruction = [
  'Witch review: the attached JSON locates the correction report. Follow the standing rule for correction report files.',
  'Use verified sections for the targets, findings, declines and relevant patch hunks.',
  'If you verified and read the file, start your final message with "Read <UUID>" on its own line, using the UUID from the first line of the file. Then use the reply format below. Omit the acknowledgement if the check failed.',
].join(' ');

export async function prepareCorrection(
  correction: Correction,
  directory: string,
  signal: AbortSignal,
): Promise<{ correction: Correction; receipt?: string }> {
  if (Buffer.byteLength(correction.report) <= inlineBytes)
    return { correction };

  if (!correction.report.isWellFormed())
    throw new Error('The correction report cannot be preserved as UTF-8.');

  // keep the receipt independent of everything a turn can read from the locator
  const receipt = randomUUID();
  const bytes = Buffer.from(`${receipt}\n${correction.report}`);
  const path = join(directory, `correction-${randomUUID()}.md`);

  const report = JSON.stringify({
    type: correctionReportType,
    path,
    bytes: bytes.length,
    sha256: createHash('sha256').update(bytes).digest('hex'),
  });

  if (Buffer.byteLength(report) > inlineBytes)
    throw new Error(
      `The correction report locator exceeds ${inlineBytes} bytes.`,
    );

  await writeFile(path, bytes, { flag: 'wx', mode: 0o600, signal });

  return {
    correction: {
      ...correction,
      instruction: `${fileInstruction}\n\n${correction.instruction}`,
      report,
      byFile: true,
    },
    receipt,
  };
}

export function correctionReply(
  answer: string,
  receipt: string,
): string | Unsettled {
  const line = /^Read ([^\r\n]+)(?:\r?\n|$)/.exec(answer);

  return line?.[1] === receipt
    ? answer.slice(line[0].length)
    : { unsettled: 'the correction did not acknowledge the report file' };
}
