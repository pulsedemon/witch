import type { Model } from '../types.js';

/**
 * models LM Studio serves on this machine, which the pinned opencode discovers through its `lmstudio` provider with no
 * configuration. Witch targets the loopback server without a hosted account. IDs are LM Studio model keys. opencode lists no
 * variants for a local model, so none takes an effort.
 */
export const localModels: readonly Model[] = [
  { id: 'qwen/qwen4-35b-a3b', label: 'Qwen4 35B', efforts: [] },
  { id: 'poolside/laguna-s-2.1', label: 'Laguna S 2.1', efforts: [] },
  { id: 'qwen3.5-4b-mlx', label: 'Qwen3.5 4B', efforts: [] },
  { id: 'qwen/qwen3-coder-next', label: 'Qwen3 Coder Next', efforts: [] },
];

/** direct aliases, each without a digit, since routing reads a name with a version as one model. */
export const localFamilies: Readonly<Record<string, string>> = {
  qwen: 'qwen/qwen4-35b-a3b',
  laguna: 'poolside/laguna-s-2.1',
  'qwen-small': 'qwen3.5-4b-mlx',
};

/** the opencode provider that serves every local model. */
export const localProvider = 'lmstudio';
/** Bound discovery and pre-prompt checks separately from cold model loading. */
export const localListWait = 1_500;
/** where LM Studio's server listens unless its port was changed, which is also where opencode's provider looks. */
export const localServer = 'http://127.0.0.1:1234';
