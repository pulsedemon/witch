import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { quote } from '../shell.js';

export async function warningCommand(
  runtime: 'claude' | 'codex' | 'codex-familiar',
  directories: readonly string[],
  cwd: string,
  stateRoot: string,
  signal?: AbortSignal,
) {
  const source = import.meta.url.endsWith('.ts');

  // a stalled filesystem must not hold a familiar's startup, so setup gives up after 5 s or on the caller's signal
  const gone = AbortSignal.any([
    AbortSignal.timeout(5_000),
    ...(signal ? [signal] : []),
  ]);

  const creation = mkdtemp(join(stateRoot, 'witch-warnings-'));

  const state = await Promise.race([
    creation,
    new Promise<never>((_, reject) =>
      gone.addEventListener('abort', () => reject(gone.reason as Error), {
        once: true,
      }),
    ),
  ]).catch(async (error: unknown) => {
    void creation.then(
      (late) => rm(late, { recursive: true, force: true }),
      () => {},
    );

    throw error;
  });

  const command = [
    process.execPath,
    ...(source ? ['--import', import.meta.resolve('tsx')] : []),
    fileURLToPath(
      new URL(
        source ? '../cli/warning-hook.ts' : '../cli/warning-hook.js',
        import.meta.url,
      ),
    ),
    runtime,
    state,
    cwd,
    ...directories,
  ]
    .map(quote)
    .join(' ');

  return {
    command,
    directory: state,
    remove: () => rm(state, { recursive: true, force: true }).catch(() => {}),
  };
}
