import { createHash } from 'node:crypto';
import type { FileHandle } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { errorMessage } from '../../errors.js';
import { warningCommand } from '../../memory/warning-command.js';
import { z } from 'zod';
import { object } from './config.js';
import type { JsonRpc } from './json-rpc.js';
import type { SessionOptions } from '../types.js';

const layers = z.object({
  layers: z
    .array(
      z.object({
        name: z.object({ type: z.string() }),
        config: object,
      }),
    )
    .nullish(),
});

export async function warningConfiguration(
  rpc: JsonRpc,
  options: SessionOptions,
) {
  const {
    answer,
    cwd,
    familiarWarnings,
    lean,
    memoryDirectories,
    reviewControlDirectory,
    warningStateRoot,
  } = options;

  const directories = familiarWarnings?.directories ?? memoryDirectories;
  const stateRoot = familiarWarnings?.stateRoot ?? warningStateRoot;

  if (
    answer ||
    lean ||
    reviewControlDirectory ||
    !directories.length ||
    !stateRoot
  )
    return;

  try {
    const config = layers.parse(
      await rpc.request(
        'config/read',
        { cwd, includeLayers: true },
        {
          deadline: {
            milliseconds: 10_000,
            message: 'Codex config/read timed out.',
            optionalReply: true,
          },
        },
      ),
    );

    const flags = config.layers?.find(
      ({ name }) => name.type === 'sessionFlags',
    );

    const hooks = object.parse(flags?.config.hooks ?? {});
    const preToolUse = z.array(z.unknown()).parse(hooks.PreToolUse ?? []);
    const state = object.parse(hooks.state ?? {});

    const warning = await warningCommand(
      familiarWarnings ? 'codex-familiar' : 'codex',
      directories,
      familiarWarnings?.cwd ?? cwd,
      stateRoot,
      options.signal,
    );

    void rpc.closed.then(warning.remove);

    const handler = {
      additionalContextLimit: 0,
      command: warning.command,
      timeout: 10,
      type: 'command',
    };

    // codex 0.179 hashes the normalized hook as sorted JSON, including its default async flag.
    const hash = createHash('sha256')
      .update(
        JSON.stringify({
          event_name: 'pre_tool_use',
          hooks: [
            {
              additionalContextLimit: 0,
              async: false,
              command: handler.command,
              timeout: handler.timeout,
              type: handler.type,
            },
          ],
        }),
      )
      .digest('hex');

    return {
      hooks: {
        ...hooks,
        PreToolUse: [...preToolUse, { hooks: [handler] }],
        state: {
          ...state,
          [`/<session-flags>/config.toml:pre_tool_use:${preToolUse.length}:0`]:
            {
              trusted_hash: `sha256:${hash}`,
            },
        },
      },
    };
  } catch (error) {
    warningsUnavailable(options, error);
  }
}

function warningsUnavailable(options: SessionOptions, error: unknown): void {
  options.onEvent({
    type: 'notice',
    transient: true,
    text: `Codex memory warnings unavailable: ${errorMessage(error)}`,
  });
}

/** the paths an `apply_patch` body writes: added, updated, deleted and move destinations. */
export function patchPaths(patch: string): string[] {
  const paths: string[] = [];
  let updating = false;
  let header = false;

  for (const line of patch.split(/\r?\n/)) {
    // codex trims leading whitespace outside update hunks, where a space marks context. a move header sits
    // right after its update header and is trimmed too.
    const move = header && /^\*\*\* Move to: (.+)$/.exec(line.trim());
    const text = updating ? line.trimEnd() : line.trim();
    const file = /^\*\*\* (Add File|Update File|Delete File): (.+)$/.exec(text);
    header = false;

    if (move) paths.push(move[1]!);
    else if (file) {
      updating = file[1] === 'Update File';
      header = updating;
      paths.push(file[2]!);
    }
  }

  return paths;
}

const codexReceipt = z.object({
  type: z.literal('response_item'),
  payload: z.object({
    role: z.literal('developer'),
    content: z.array(
      z.object({ type: z.literal('input_text'), text: z.string() }),
    ),
  }),
});

export async function seenReceipt(
  file: FileHandle,
  offset: number,
  receipt: string,
): Promise<boolean> {
  const stream = file.createReadStream({ start: offset, autoClose: false });
  const lines = createInterface({ input: stream, crlfDelay: Infinity });

  try {
    for await (const line of lines) {
      if (!line.includes(receipt.slice(-64))) continue;

      const row: unknown = JSON.parse(line);
      const texts = codexReceipt.safeParse(row).data?.payload.content;

      if (texts?.some(({ text }) => text.endsWith(receipt))) return true;
    }

    return false;
  } finally {
    lines.close();
    stream.destroy();
  }
}
