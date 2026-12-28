import type { SessionOptions } from '../types.js';
import { warningConfiguration } from './memory-warnings.js';
import { answerConfiguration } from './answer.js';
import { CodexCompactionPolicy } from './compaction-policy.js';
import type { readContextCatalog } from './compaction-policy.js';
import { withoutSpells } from './spells.js';
import { findingsServerName, readConfig, withoutMcp } from './config.js';
import {
  requireReadOnlySession,
  reviewPermissionSettings,
} from './session-info.js';
import type { JsonRpc } from './json-rpc.js';
import type { CodexPermissions } from './permissions.js';

/** opens the session's thread: a new one, the resumed one or an answer's fork. `permissions` is set for a thread under automatic review. */
export async function startThread(
  rpc: JsonRpc,
  options: SessionOptions,
  contextCatalog: typeof readContextCatalog,
  permissions?: CodexPermissions,
) {
  const { cwd, effort, memoryDirectories, model } = options;
  const input = options.answer;
  const answer = input && (await answerConfiguration(rpc, cwd, input));
  const review = reviewPermissionSettings(options);

  const source =
    !answer && options.lean ? await readConfig(rpc, cwd) : undefined;

  const findings = source &&
    options.findingsTool && {
      ...options.findingsTool,
      name: findingsServerName(source),
    };

  const base = {
    cwd,
    // an omitted selection restores the thread's saved workspace roots
    runtimeWorkspaceRoots: [...new Set([cwd, ...memoryDirectories])],
    // in the thread's config, so app-server's own children stay unmarked
    config: {
      ...answer?.config,
      ...(source && {
        ...withoutMcp(source, findings),
        ...(await withoutSpells(rpc, cwd)),
      }),
      ...review?.config,
      ...Object.fromEntries(
        Object.entries(options.mark?.environment ?? {}).map(([key, value]) => [
          `shell_environment_policy.set.${key}`,
          value,
        ]),
      ),
    },
  };

  const automaticCompaction = await CodexCompactionPolicy.read(
    rpc,
    options,
    base,
    contextCatalog,
  );

  const warnings = warningConfiguration(rpc, options).then((config) =>
    Object.assign(base.config, config),
  );

  const parameters = {
    ...answer,
    ...review,
    ...(answer && options.resume ? { excludeTurns: true } : {}),
    ...base,
    model,
    ...(options.resume ? { threadId: options.resume } : {}),
  };

  const open = async (
    fields: Record<string, unknown>,
    accept?: (reply: unknown) => void,
  ) => {
    await warnings;

    return rpc.request(
      options.resume
        ? answer
          ? 'thread/fork'
          : 'thread/resume'
        : 'thread/start',
      {
        ...parameters,
        config: {
          ...base.config,
          ...automaticCompaction?.configuration(
            model,
            automaticCompaction.initialChoice,
          ),
          ...(!options.resume && effort && { model_reasoning_effort: effort }),
        },
        ...fields,
      },
      { accept },
    );
  };

  const started = permissions ? await permissions.open(open) : await open({});

  if (review) requireReadOnlySession(started, review.permissions, 'review');

  if (answer) requireReadOnlySession(started, answer.permissions, 'answer');

  return { started, automaticCompaction, findings };
}
