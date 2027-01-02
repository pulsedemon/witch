import { proofKey } from './registered-head.js';
import type { Run } from './repository.js';

/**
 * status runs a clean filter on a file whose stat data changed. keep user filters and blank repository drivers.
 * an empty `process` stops `clean` too, and `required` would fail the read.
 * set through the environment because `-c` splits a name at its `=`.
 */
export async function readStatusConfig(
  run: Run,
  cwd: string,
  env: NodeJS.ProcessEnv,
) {
  const { stdout } = await run(
    'git',
    ['config', '-z', '--name-only', '--show-scope', '--list'],
    { cwd, timeout: 10_000, env },
  );

  const entries = stdout.split('\0');
  const drivers = new Set<string>();
  let hasProof = false;

  for (let index = 0; index + 1 < entries.length; index += 2) {
    const scope = entries[index];
    const key = entries[index + 1]!;

    if (scope !== 'local' && scope !== 'worktree') continue;

    if (scope === 'local' && key === proofKey) hasProof = true;

    const name = /^filter\.(.*)\.(?:clean|process)$/s.exec(key)?.[1];

    if (name === undefined) continue;

    if (name.includes('\uFFFD'))
      throw new Error("a filter driver's name isn't valid UTF-8");

    drivers.add(name);
  }

  if (!drivers.size) return { filtersDisabled: false, hasProof };

  let count = Number(env.GIT_CONFIG_COUNT) || 0;

  const set = (key: string, value: string) => {
    env[`GIT_CONFIG_KEY_${count}`] = key;
    env[`GIT_CONFIG_VALUE_${count++}`] = value;
  };

  for (const name of drivers) {
    set(`filter.${name}.process`, '');
    set(`filter.${name}.required`, 'false');
  }

  env.GIT_CONFIG_COUNT = String(count);

  return { filtersDisabled: true, hasProof };
}
