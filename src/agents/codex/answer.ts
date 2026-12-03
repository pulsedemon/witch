import { z } from 'zod';
import { pages } from './json-rpc.js';
import type { JsonRpc } from './json-rpc.js';
import { object, readConfig, withoutMcp } from './config.js';
import type { AnswerTokens, SessionInfo } from '../types.js';

const servers = z.object({
  data: z.array(
    z.object({ runtimeStatus: z.string().nullish(), tools: object }),
  ),
  nextCursor: z.string().nullish(),
});

/** config/read emits unset options as null; native TOML overrides require them to be absent. */
function tomlSettings(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(tomlSettings);

  if (value && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value)
        .filter(([, value]) => value !== null)
        .map(([name, value]) => [name, tomlSettings(value)]),
    );

  return value;
}

function readProfile(
  value: unknown,
  requestFile?: string,
): Record<string, unknown> {
  const profile = object.parse(tomlSettings(value));
  const filesystem = object.parse(profile.filesystem ?? {});

  return {
    ...profile,
    ...(profile.extends === ':workspace' ? { extends: ':read-only' } : {}),
    filesystem: {
      ...Object.fromEntries(
        Object.entries(filesystem).map(([path, access]) => [
          path,
          access === 'write'
            ? 'read'
            : typeof access === 'object' && access !== null
              ? Object.fromEntries(
                  Object.entries(object.parse(access)).map(([scope, mode]) => [
                    scope,
                    mode === 'write' ? 'read' : mode,
                  ]),
                )
              : access,
        ]),
      ),
      ...(requestFile ? { [requestFile]: 'read' } : {}),
    },
    network: { ...object.parse(profile.network ?? {}), enabled: false },
  };
}

export async function answerConfiguration(
  rpc: JsonRpc,
  cwd: string,
  requestFile: string,
  profile?: string,
): Promise<{
  config: Record<string, unknown>;
  approvalPolicy: 'never';
  ephemeral: true;
  permissions?: string;
  sandbox?: 'read-only';
}> {
  const source = await readConfig(rpc, cwd);

  const config: Record<string, unknown> = {
    ...withoutMcp(source),
    'features.hooks': false,
    notify: [],
    'features.multi_agent': false,
    'features.multi_agent_v2': false,
  };

  const named = profile !== undefined && !profile.startsWith(':');

  if (named) {
    const profiles = object.parse(source.permissions ?? {});

    if (!(profile in profiles))
      throw new Error(`Codex did not return permission profile ${profile}.`);

    config.permissions = Object.fromEntries(
      Object.entries(profiles).map(([name, value]) => [
        name,
        readProfile(value, name === profile ? requestFile : undefined),
      ]),
    );
  }

  return {
    config,
    approvalPolicy: 'never',
    ephemeral: true,
    ...(named ? { permissions: profile } : { sandbox: 'read-only' }),
  };
}

export async function checkNoMcpTools(
  rpc: JsonRpc,
  threadId: string,
  holder: string,
) {
  for await (const data of pages(
    rpc,
    'mcpServerStatus/list',
    { threadId, limit: 100 },
    servers,
  ))
    if (
      data.some(
        (server) =>
          server.runtimeStatus !== 'disabled' ||
          Object.keys(server.tools).length > 0,
      )
    )
      throw new Error(`Codex exposed MCP tools to ${holder}.`);
}

const breakdown = z.object({
  totalTokens: z.number(),
  inputTokens: z.number(),
  cachedInputTokens: z.number(),
  cacheWriteInputTokens: z.number().default(0),
  outputTokens: z.number(),
  reasoningOutputTokens: z.number(),
});

const usageUpdate = z.object({
  threadId: z.string(),
  turnId: z.string(),
  tokenUsage: z.object({ total: breakdown, last: breakdown }),
});

/**
 * a peer answer's spend from its own turn's responses. a fork starts at its parent's cumulative total without
 * replaying it, so each response adds its own `last`; an update whose total doesn't grow, such as a compaction's
 * context reading, adds nothing, and the compaction's own spend is left out.
 */
export class AnswerUsage {
  private total = 0;
  private readonly models = new Map<string, AnswerTokens>();

  /** `turn` is the answer's own turn, once its id is known. */
  receive(
    data: unknown,
    { id, model }: Pick<SessionInfo, 'id' | 'model'>,
    turn: string | undefined,
  ): void {
    const update = usageUpdate.safeParse(data);

    if (!update.success || update.data.threadId !== id) return;

    const { total, last } = update.data.tokenUsage;
    const grew = total.totalTokens > this.total;
    this.total = total.totalTokens;

    if (
      !grew ||
      update.data.turnId !== turn ||
      last.inputTokens + last.outputTokens === 0
    )
      return;

    const tokens = this.models.get(model) ?? {
      model,
      requests: 0,
      uncached: 0,
      write: 0,
      read: 0,
      output: 0,
      thinking: 0,
    };

    // Codex input includes its cached and written tokens
    tokens.requests++;

    tokens.uncached +=
      last.inputTokens - last.cachedInputTokens - last.cacheWriteInputTokens;

    tokens.write += last.cacheWriteInputTokens;
    tokens.read += last.cachedInputTokens;
    tokens.output += last.outputTokens;
    tokens.thinking += last.reasoningOutputTokens;
    this.models.set(model, tokens);
  }

  tokens(): AnswerTokens[] {
    return [...this.models.values()];
  }
}
