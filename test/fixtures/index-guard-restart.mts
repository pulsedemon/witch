import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { guardBuild, gitIn } from '../../src/core/repository/checkout-git.js';
import { reapRestartChildren } from '../../src/restart-children.js';
import { watchGuard } from './lock-guard.js';

const cwd = process.cwd();

const head = execFileSync('git', ['rev-parse', 'HEAD'], {
  encoding: 'utf8',
}).trim();

const guard = watchGuard(cwd, (child) =>
  child.spawnargs.includes(cwd + '/.git/index.lock'),
);

await guardBuild(gitIn(cwd), 'main', head, async ({ input }) => {
  const build = spawn(
    '/usr/bin/perl',
    [
      '-e',
      `
my $pid = fork;
die $! unless defined $pid;
exit 0 if $pid;
use Fcntl qw(O_RDONLY O_NONBLOCK F_GETFL F_SETFL);
# a nonblocking open returns even when teardown closed the FIFO, so a late holder reads EOF and exits
sysopen(my $gate, 'go', O_RDONLY | O_NONBLOCK) or die $!;
my $flags = fcntl($gate, F_GETFL, 0) or die $!;
fcntl($gate, F_SETFL, $flags & ~O_NONBLOCK) or die $!;
readline $gate;
`,
    ],
    { stdio: [input, 'ignore', 'inherit'] },
  );

  assert.deepEqual(await once(build, 'exit'), [0, null]);
  const pid = await guard.pid();
  const launcher = guard.child().pid!;
  await reapRestartChildren();

  process.execve!(process.execPath, [
    process.execPath,
    '-e',
    `console.log(JSON.stringify({ pid: ${pid}, launcher: ${launcher} })); process.stdin.resume();`,
  ]);
});

assert.fail('the index guard did not prepare a build');
