import { createHash } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { delimiter, isAbsolute, join } from 'node:path';
import { launchable } from '../../agents/executable.js';
import { NativeStopTimeout } from '../../agents/shutdown.js';
import { quote } from '../../shell.js';
import { runCommand, streamCommand } from '../repository/command.js';
import type { ConflictReview } from '../repository/pr-repair.js';
import { interruptibleDirectory, interruptibleRead } from './review-files.js';
import type { ReviewHost } from './review-host.js';
import { ExpandedReviewRefusal } from './review-staging.js';

export const patchOptions = [
  '--patch',
  '--text',
  '--no-ext-diff',
  '--no-textconv',
  '--no-color',
  '--no-renames',
  '--ignore-submodules=none',
];

const git = (process.env.PATH ?? '')
  .split(delimiter)
  .filter(isAbsolute)
  .map((dir) => `${dir}/git`)
  .find(launchable);

const clean = {
  LC_ALL: 'C',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_ATTR_NOSYSTEM: '1',
  GIT_GRAFT_FILE: '/dev/null',
  GIT_NO_LAZY_FETCH: '1',
  GIT_ALLOW_PROTOCOL: '',
  GIT_TERMINAL_PROMPT: '0',
};

const initialize = ['init', '--bare', '--template='];

const log = [
  '--no-replace-objects',
  '-c',
  'core.attributesFile=/dev/null',
  '-c',
  'core.quotePath=false',
  '-c',
];

const patches = [
  'log',
  '--first-parent',
  '--reverse',
  '--remerge-diff',
  ...patchOptions,
  '--unified=0',
  '--no-relative',
  '--full-index',
  '--no-notes',
  '--no-decorate',
  '--no-show-signature',
  '--format=commit %H %P',
  '--src-prefix=a/',
  '--dst-prefix=b/',
];

export function screeningCommand() {
  if (!git)
    return 'Witch found no absolute Git executable. Stop and report this.';

  const env = `env -i PATH="$PATH" ${Object.entries(clean)
    .map(([k, v]) => k + '=' + v)
    .join(' ')}`;

  const binary = quote(git);

  return [
    `Set published and head to the full lower-case commit IDs, width to their hex length (40 or 64) and format to sha1 or sha256 accordingly. At the checkout root read ${binary} --no-replace-objects rev-parse --path-format=absolute --git-path objects and set alternate to that single absolute path in Git C quotes, escaping backslashes and double quotes.`,
    'Run these commands in an empty private scratch directory. Require both to succeed and capture the complete stdout of the second command in a separate scratch file.',
    `${env} ${binary} ${initialize.join(' ')} --object-format="$format" .`,
    `${env} GIT_ALTERNATE_OBJECT_DIRECTORIES="$alternate" ${binary} ${log.join(' ')} core.abbrev="$width" ${patches.map((arg) => (arg.includes(' ') ? quote(arg) : arg)).join(' ')} "$published..$head" --`,
  ].join('\n');
}

/** check headers even past the input limit without keeping a potentially unbounded hunk line. */
async function screenedLog(
  output: AsyncIterable<Buffer>,
  rows: string[],
  digest: string,
  limit: number,
) {
  const hash = createHash('sha256');
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  let size = 0;
  let text = '';
  // a prefix longer than any three full IDs distinguishes even a header with trailing text
  const prefix = 'commit '.length + 3 * (64 + 1);
  let header = '';
  let count = 0;

  for await (const chunk of output) {
    if (chunk.includes(0)) throw new Error();

    hash.update(chunk);
    size += chunk.length;
    const part = decoder.decode(chunk, { stream: true });

    if (size <= limit) text += part;

    for (const [i, line] of part.split('\n').entries()) {
      if (i) {
        if (header.startsWith('commit ')) {
          if (header !== 'commit ' + rows[count]) throw new Error();

          count++;
        }

        header = '';
      }

      header += line.slice(0, prefix - header.length);
    }
  }

  decoder.decode();

  if (header || count !== rows.length || hash.digest('hex') !== digest)
    throw new Error();

  return size <= limit ? text : undefined;
}

export type RepairStaging = Pick<ReviewHost, 'staging' | 'contextCleanup'>;

/** git log --remerge-diff writes temporary objects and can run configured merge drivers. */
export async function remergeLog(
  host: RepairStaging,
  objects: string,
  { published, head, digest }: ConflictReview,
  rows: string[],
  signal: AbortSignal,
  limit: number,
) {
  if (!git || !isAbsolute(objects))
    throw new ExpandedReviewRefusal(
      'Cannot locate Git or the repository objects for a repair review.',
    );

  const cwd = await interruptibleDirectory(
    join(host.staging, 'remerge-'),
    signal,
  );

  const env = { ...clean, PATH: process.env.PATH };
  const options = { cwd, signal, timeout: 60_000, env };

  try {
    await runCommand(
      git,
      [
        ...initialize,
        '--object-format=' + (head.length === 64 ? 'sha256' : 'sha1'),
        '.',
      ],
      options,
    );

    const cmd = streamCommand(
      git,
      [
        ...log,
        `core.abbrev=${head.length}`,
        ...patches,
        `${published}..${head}`,
        '--',
      ],
      {
        ...options,
        env: {
          ...env,
          GIT_ALTERNATE_OBJECT_DIRECTORIES: `"${objects.replace(/[\\"]/g, '\\$&')}"`,
        },
      },
    );

    cmd.input.on('error', () => {});
    cmd.input.end();

    try {
      const text = await screenedLog(cmd.output, rows, digest, limit);
      await cmd.finished;

      return text;
    } finally {
      await cmd.close();
    }
  } catch (error) {
    if (signal.aborted || error instanceof NativeStopTimeout) throw error;

    // neither stderr nor the unmatched log has been screened
    throw new ExpandedReviewRefusal(
      'Could not verify the screened remerge log and its digest. Screen the complete range again.',
    );
  } finally {
    const removal = rm(cwd, { recursive: true, force: true });

    await interruptibleRead(() => removal, signal).catch((error: unknown) => {
      if (!signal.aborted) throw error;

      // leave Git's stop result intact and report any late removal failure to the owner
      void host.contextCleanup()(removal, cwd);
    });
  }
}
