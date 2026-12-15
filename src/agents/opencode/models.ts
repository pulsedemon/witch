import type { Model } from '../types.js';

/**
 * OpenRouter models with zero-retention endpoints that answer tool calls, billed to the user's OpenRouter credits;
 * familiar prompts carry the user's memory, so opencode runs no other model, and every request asks for zero retention
 * (`server.ts`). OpenRouter lists each model's ZDR endpoints at https://openrouter.ai/api/v1/endpoints/zdr; a candidate
 * needs a tool-capable one with `safety_retention` false, since OpenRouter applies the strictest applicable account or
 * guardrail setting when deciding whether a request may use the others. efforts are each model's variants in opencode's
 * catalog, and each lists one at or below the default review effort.
 */
export const opencodeModels: readonly Model[] = [
  {
    id: 'z-ai/glm-5.3-flash',
    label: 'GLM 5.3 Flash',
    efforts: ['low', 'high', 'max'],
  },
  {
    id: 'deepseek/deepseek-v4.1-flash',
    label: 'DeepSeek V4.1 Flash',
    efforts: ['none', 'low', 'high', 'max'],
  },
  {
    id: 'z-ai/glm-5.3',
    label: 'GLM 5.3',
    efforts: ['low', 'high', 'max'],
  },
  {
    id: 'moonshotai/kimi-k3.1-pro',
    label: 'Kimi K3.1 Pro',
    efforts: ['none', 'low', 'high', 'max'],
  },
];

/** direct aliases, each without a digit, since routing reads a name with a version as one model. */
export const opencodeFamilies: Readonly<Record<string, string>> = {
  glm: 'z-ai/glm-5.3-flash',
  deepseek: 'deepseek/deepseek-v4.1-flash',
  glmfull: 'z-ai/glm-5.3',
  kimi: 'moonshotai/kimi-k3.1-pro',
};

/** the opencode provider that serves every allowlisted model. */
export const opencodeProvider = 'openrouter';
