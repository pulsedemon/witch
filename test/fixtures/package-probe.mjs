import { appendFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import process from 'node:process';

// only the host needs a terminal. its fixture agents inherit NODE_OPTIONS.
if (process.argv[1]?.endsWith('/cli.js')) {
  await import('./cli-terminal.mjs');
  process.env.WITCH_CHECK_RUNTIME = process.execPath;

  const trace = (record) =>
    appendFileSync('startup.jsonl', JSON.stringify(record) + '\n');

  trace({
    pid: process.pid,
    runtime: process.execPath,
    entry: process.argv[1],
    restart: process.env.WITCH_JOBS_RESUME === '1',
  });

  registerHooks({
    resolve(specifier, context, next) {
      const resolved = next(specifier, context);

      if (!context.parentURL?.endsWith('/Witch.js')) return resolved;

      const name = resolved.url.endsWith('/merge-watch.js')
        ? 'watchMerges'
        : resolved.url.endsWith('/build-watch.js')
          ? 'watchBuild'
          : undefined;

      if (!name) return resolved;

      const source = `
        import {appendFileSync} from 'node:fs';
        import {${name} as original} from ${JSON.stringify(resolved.url)};
        export function ${name}(...args) {
          (${trace})({${name}: args[${name === 'watchMerges' ? 2 : 0}] ?? null});
          return original(...args);
        }
      `;

      return {
        shortCircuit: true,
        url: 'data:text/javascript,' + encodeURIComponent(source),
      };
    },
  });
}
