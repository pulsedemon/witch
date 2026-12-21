import type { FamiliarRuntime } from '../../src/agents/familiar-runtime.js';

/** the plan review preset's arguments, naming the files a test maps to its staged paths. */
export function reviewArgs(runtime: FamiliarRuntime, model: string) {
  return [
    `--familiar-${runtime}`,
    'plan review',
    '--report-file',
    'attempt.json',
    '--review-plan',
    'plan.md',
    '--review-brief',
    'brief.md',
    '--review-model',
    model,
    // local has no variants and opencode's models list no medium variant
    ...(runtime === 'local'
      ? []
      : ['--review-effort', runtime === 'opencode' ? 'high' : 'medium']),
  ];
}
