import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { access, open, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { z } from 'zod';
import {
  reserveClaudeWarning,
  toolTarget,
} from '../agents/claude/memory-warnings.js';
import { patchPaths, seenReceipt } from '../agents/codex/memory-warnings.js';
import {
  warningCall,
  warningOutput,
  warningReceiptPrefix,
} from '../memory/warning-tool.js';
import { replaceFile, unlessGone } from '../persistence/json.js';
import {
  loadWarnings,
  warningContext,
  warningRetry,
} from '../memory/warnings.js';

const hookInput = z.object({
  hook_event_name: z.literal('PreToolUse'),
  cwd: z.string(),
  tool_name: z.string(),
  transcript_path: z.string().nullish(),
  tool_input: z.unknown(),
  review_only: z.literal(false).optional(),
});

type WarningDecision = 'already-warned' | 'deny' | 'advise';

/** only native history spends a refusal. a cancelled hook can leave a scan offset without a receipt. */
async function codexWarning(
  marker: string,
  transcript: string | null | undefined,
  receipt: string,
): Promise<WarningDecision> {
  const saved = await unlessGone(readFile(marker, 'utf8'));

  if (saved === 'spent') return 'already-warned';

  if (!transcript) return 'advise';

  const file = await open(
    transcript,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );

  try {
    const metadata = await file.stat();

    if (!metadata.isFile()) return 'advise';

    const { size, ino, dev, birthtimeMs } = metadata;
    const identity = `${dev}:${ino}:${birthtimeMs}:`;

    const offset = saved?.startsWith(identity)
      ? Number(saved.slice(identity.length))
      : 0;

    if (
      saved !== undefined &&
      (await seenReceipt(file, offset <= size ? offset : 0, receipt))
    ) {
      await replaceFile(marker, 'spent');

      return 'already-warned';
    }

    if (saved === undefined) {
      await writeFile(marker, identity + size, {
        flag: 'wx',
        mode: 0o600,
      }).catch((error: unknown) => {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      });
    }

    return 'deny';
  } finally {
    await file.close();
  }
}

async function run(
  runtime: string,
  state: string,
  cwd: string,
  directories: string[],
) {
  process.stdin.setEncoding('utf8');
  let raw = '';

  for await (const part of process.stdin) raw += part as string;

  const input = hookInput.safeParse(JSON.parse(raw)).data;

  if (!input) return;

  const {
    tool_name: name,
    tool_input: args,
    transcript_path: transcript,
  } = input;

  const claude = runtime === 'claude';

  const patch =
    name === 'apply_patch'
      ? z.object({ command: z.string() }).safeParse(args).data?.command
      : undefined;

  const target =
    patch === undefined ? toolTarget(name, args) : { paths: patchPaths(patch) };

  if (!target) return;

  const resolved =
    'paths' in target
      ? { paths: target.paths.map((path) => resolve(input.cwd, path)) }
      : target;

  const context = warningContext(
    await loadWarnings(directories),
    resolved,
    cwd,
    undefined,
    runtime !== 'codex',
  );

  if (!context) return;

  let text = context.text;
  let refuse = context.refuse;

  if (context.refuse) {
    const digest = createHash('sha256')
      .update(warningCall(name, input.cwd, args))
      .digest('hex');

    const token = createHash('sha256')
      .update(join(state, digest))
      .digest('hex');

    const receipt = warningReceiptPrefix + token;

    const decision: WarningDecision = claude
      ? await access(join(state, token)).then(
          () => 'already-warned' as const,
          async () =>
            (await reserveClaudeWarning(state, token))
              ? ('deny' as const)
              : ('advise' as const),
        )
      : await codexWarning(join(state, digest), transcript, receipt).catch(
          () => 'advise' as const,
        );

    if (decision === 'already-warned') return;

    refuse = decision === 'deny';
    text = refuse ? text + receipt : text.slice(0, -warningRetry.length);
  }

  const { hookSpecificOutput } = warningOutput(
    claude || !refuse ? text : context.text,
    refuse,
  );

  process.stdout.write(
    JSON.stringify({
      hookSpecificOutput: {
        ...hookSpecificOutput,
        ...(!claude && { additionalContext: text }),
      },
    }),
  );
}

const [runtime, state, cwd, ...directories] = process.argv.slice(2);

if (runtime && state && cwd && directories.length)
  await run(runtime, state, cwd, directories).catch(() => {});
