import { execFileSync } from 'node:child_process';
import { chmodSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath, URL } from 'node:url';
import { buildId, buildIdName } from './build-id.ts';

const repository = fileURLToPath(new URL('../', import.meta.url));
const output = resolve(process.argv[2] ?? join(repository, 'dist'));

const execute = (module, args) =>
  execFileSync(
    process.execPath,
    [fileURLToPath(import.meta.resolve(module)), ...args],
    {
      cwd: repository,
      stdio: 'inherit',
    },
  );

execute('typescript/bin/tsc', [
  '-p',
  'tsconfig.build.json',
  '--outDir',
  output,
]);

execute('@babel/cli/bin/babel.js', [
  'src/ui',
  '--out-dir',
  join(output, 'ui'),
  '--extensions',
  '.ts,.tsx',
]);

const cli = join(output, 'cli.js');
chmodSync(cli, statSync(cli).mode | 0o111);
// last and atomic, so a running Witch sees a new id only once the build is complete
const temporary = join(output, `${buildIdName}.${process.pid}.tmp`);
writeFileSync(temporary, `${await buildId(output, repository)}\n`);
renameSync(temporary, join(output, buildIdName));
