import { availableParallelism } from 'node:os';
import { fileURLToPath } from 'node:url';
import { transformSync } from '@babel/core';
import { configDefaults, defineConfig } from 'vitest/config';

const ui = fileURLToPath(new URL('./src/ui/', import.meta.url));
const configFile = fileURLToPath(new URL('./babel.config.js', import.meta.url));
// leave headroom above the slowest cases under contention
const timeout = 60_000;
const workers = Math.min(8, availableParallelism());
const macOS = process.platform === 'darwin';
const include = ['test/**/*.test.ts'];
const shutdown = ['test/cli/cli-shutdown.test.ts'];

export default defineConfig({
  plugins: [
    {
      name: 'witch-ui-compiler',
      enforce: 'pre',
      transform(source, id) {
        if (!id.startsWith(ui) || !/\.tsx?$/.test(id)) return;

        const { code, map } = transformSync(source, {
          filename: id,
          configFile,
          sourceMaps: true,
        })!;

        return { code: code!, map };
      },
    },
  ],
  test: {
    // the restart's execve can stall under the load of a parallel macOS run.
    ...(macOS
      ? {
          projects: [
            { test: { name: 'suite', include, exclude: shutdown } },
            {
              test: {
                name: 'shutdown',
                include: shutdown,
                sequence: { groupOrder: 1 },
              },
            },
          ],
        }
      : { include }),
    exclude: [...configDefaults.exclude, 'test/fixtures/**'],
    forceRerunTriggers: [
      ...configDefaults.forceRerunTriggers,
      '**/test/fixtures/**',
    ],
    maxWorkers: macOS ? workers + 4 : workers,
    environment: 'node',
    pool: 'forks',
    isolate: true,
    globals: false,
    sequence: { concurrent: false, shuffle: false },
    retry: 0,
    allowOnly: false,
    passWithNoTests: false,
    testTimeout: timeout,
    hookTimeout: timeout,
    setupFiles: ['./test/fixtures/vitest-setup.ts'],
    globalSetup: [
      './test/fixtures/suite-gate.ts',
      './test/fixtures/cli-build.ts',
    ],
  },
});
