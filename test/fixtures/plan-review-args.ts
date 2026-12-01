/** the plan review preset's arguments, naming the files a test maps to its staged paths. */
export function reviewArgs(runtime: 'claude' | 'codex', model: string) {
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
    '--review-effort',
    'medium',
  ];
}
