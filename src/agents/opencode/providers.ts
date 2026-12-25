import type { FamiliarRuntime } from '../familiar-runtime.js';
import { prepareLocal, verifyLoaded } from '../local/load.js';
import { localModels, localProvider } from '../local/models.js';
import type { Model } from '../types.js';
import { requireKey } from './connection.js';
import { opencodeModels, opencodeProvider } from './models.js';

/** a model provider the pinned opencode runs read-only familiars on, each as a runtime of its own. */
export interface FamiliarProvider {
  runtime: Extract<FamiliarRuntime, 'opencode' | 'local'>;
  /** opencode's id for the provider that serves every listed model. */
  id: string;
  models: readonly Model[];
  /** why the runtime runs only the models it lists. */
  restriction: string;
  /** fields opencode adds to the body of each request to the provider. */
  body?: Readonly<Record<string, unknown>>;
  /** the familiar agent's system prompt, in place of opencode's coding agent prompt. */
  system?: string;
  /** what the server's environment needs to reach the provider, read at each launch; throws when it can't be reached. */
  environment(): NodeJS.ProcessEnv;

  /** readies `model` at the provider before the server starts, where the provider doesn't do so itself on the first request. */
  prepare?(model: string, signal: AbortSignal, homes: string): Promise<void>;

  /** recheck the provider without changing its state immediately before each prompt. */
  verify?(model: string, signal: AbortSignal): Promise<void>;
}

export const openrouter: FamiliarProvider = {
  runtime: 'opencode',
  id: opencodeProvider,
  models: opencodeModels,
  restriction: 'the models it can run with zero retention',
  // ask OpenRouter for zero retention and no training data collection, including for session titles
  body: { provider: { zdr: true, data_collection: 'deny' } },
  environment: () => ({ OPENROUTER_API_KEY: requireKey() }),
};

export const lmstudio: FamiliarProvider = {
  runtime: 'local',
  id: localProvider,
  models: localModels,
  restriction: 'the models Witch lists for LM Studio',
  system:
    'You are a read-only familiar working for Witch. Use only read, grep and glob. Report your findings or proposed changes in the requested format. Never edit files or run commands.',
  // opencode finds LM Studio's server on its default local port, which takes no key
  environment: () => ({}),
  prepare: prepareLocal,
  verify: verifyLoaded,
};
