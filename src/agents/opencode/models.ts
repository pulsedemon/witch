import type { Model } from '../types.js';

/**
 * Zen's free models that Zen documents as zero retention with no training use; familiar prompts carry the user's memory,
 * so opencode runs no other model. efforts are each model's variants.
 */
export const opencodeModels: readonly Model[] = [
  {
    id: 'deepseek-v4.1-flash-free',
    label: 'DeepSeek V4.1 Flash Free',
    efforts: ['low', 'high', 'max'],
  },
  { id: 'hy4-flash-free', label: 'Hy4 Flash Free', efforts: ['none', 'high'] },
];

/** family names without a digit, since routing reads a name with a version as one model. */
export const opencodeFamilies: Readonly<Record<string, string>> = {
  deepseek: 'deepseek-v4.1-flash-free',
  hy: 'hy4-flash-free',
};
