import { z } from 'zod';
import type { Model } from '../types.js';

export const localOverrides = z
  .strictObject({
    temperature: z.number().min(0).max(2),
    top_p: z.number().min(0).max(1),
    top_k: z.int().min(1).max(500),
    repeat: z.number().positive().max(2),
    tokens: z.int().min(1).max(32_000),
    seconds: z.int().min(1).max(86_400),
  })
  .partial();

type Overrides = z.infer<typeof localOverrides>;

/** LM Studio model keys. the pinned opencode lists no effort variants for local models. */
export const localModels: readonly (Model & { sampling: Overrides })[] = [
  {
    id: 'qwen/qwen4-35b-a3b',
    label: 'Qwen4 35B',
    efforts: [],
    sampling: { temperature: 1, top_p: 0.95, top_k: 20, repeat: 1 },
  },
  {
    id: 'poolside/laguna-s-2.1',
    label: 'Laguna S 2.1',
    efforts: [],
    sampling: { temperature: 0.7, top_p: 0.95 },
  },
  {
    id: 'qwen3.5-4b-mlx',
    label: 'Qwen3.5 4B',
    efforts: [],
    sampling: { temperature: 0.6, top_p: 0.95, top_k: 20, repeat: 1 },
  },
  {
    id: 'qwen/qwen3-coder-next',
    label: 'Qwen3 Coder Next',
    efforts: [],
    sampling: { temperature: 1, top_p: 0.95, top_k: 40 },
  },
];

export function localSettings(
  model: string,
  overrides?: Record<string, Overrides>,
) {
  return {
    ...localModels.find(({ id }) => id === model)!.sampling,
    tokens: 8192,
    seconds: 600,
    ...overrides?.[model],
  };
}

/** direct aliases, each without a digit, since routing reads a name with a version as one model. */
export const localFamilies: Readonly<Record<string, string>> = {
  qwen: 'qwen/qwen4-35b-a3b',
  laguna: 'poolside/laguna-s-2.1',
  'qwen-small': 'qwen3.5-4b-mlx',
  coder: 'qwen/qwen3-coder-next',
};

/** the opencode provider that serves every local model. */
export const localProvider = 'lmstudio';
/** bound discovery and pre-prompt checks separately from cold model loading. */
export const localListWait = 1_500;
/** where LM Studio's server listens unless its port was changed, which is also where opencode's provider looks. */
export const localServer = 'http://127.0.0.1:1234';
