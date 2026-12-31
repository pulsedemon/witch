import { z } from 'zod';

/** the runtimes a familiar wrapper can run. */
export const familiarRuntimeSchema = z.enum([
  'claude',
  'codex',
  'opencode',
  'local',
]);

export type FamiliarRuntime = z.infer<typeof familiarRuntimeSchema>;

export const familiarRunVariable = 'WITCH_FAMILIAR_RUN';
export const familiarRuntimes = familiarRuntimeSchema.options;

export const familiarRuntimeLabels: Readonly<Record<FamiliarRuntime, string>> =
  { claude: 'Claude', codex: 'Codex', opencode: 'opencode', local: 'local' };

/** runtimes whose attached wrapper reports its native child, so Witch can stop the child when the wrapper dies without stopping it. */
export const reportsNativeChild: ReadonlySet<string> = new Set<FamiliarRuntime>(
  ['claude', 'opencode', 'local'],
);

/** the wrapper option that selects `runtime`'s familiar mode. */
export function familiarOption(runtime: FamiliarRuntime) {
  return `familiar-${runtime}` as const;
}
