// commands lead sessions, but the MCP server only leads a group, so its detached helper must stay untracked
import { spawn } from 'node:child_process';
import process from 'node:process';
import { appendFileSync } from 'node:fs';
import { setInterval } from 'node:timers';

// a test that shortens the poll also gets a record of each parent check, so it can wait on them instead of the clock
const poll = Number(process.env.PROCESS_TREE_POLL_SECONDS ?? 1);
const recorded = process.env.PROCESS_TREE_POLL_SECONDS !== undefined;

const loop = (name) =>
  recorded
    ? `while (getppid() != 1) { open(my $f, ">>", "checks-${name}"); print $f "."; close($f); select(undef, undef, undef, ${poll}) }`
    : 'sleep 1 while getppid() != 1';

const command = (script) =>
  spawn('/bin/sh', ['-c', script], { detached: true, stdio: 'ignore' });

// SIGTERM must leave a member alive so stop has to escalate
const stuck = command(`sh -c 'trap "" TERM; exec sleep 60.5' & wait`);

// the leader waits for the sleep alone, since the other process waits for the leader to exit
const running = command(
  `sleep 61.5 & s=$!; perl -e 'setpgrp(0, 0); ${loop('running')}' witch-jobs-fixture & wait $s`,
);

const server = spawn(
  '/usr/bin/perl',
  [
    '-e',
    `use POSIX; setpgrp(0, 0); if (!fork) { setsid(); ${loop('helper')}; exit } ${loop('server')}`,
    'witch-jobs-fixture',
  ],
  { stdio: 'ignore' },
);

process.stdout.write(`${stuck.pid} ${running.pid} ${server.pid}\n`);

setInterval(() => {
  if (process.ppid === 1) process.exit(0);

  if (!recorded) return;

  try {
    appendFileSync('checks-fixture', '.');
  } catch (error) {
    // a timed-out test's scratch is removed while its parent still runs, so the test is over
    if (error.code === 'ENOENT') process.exit(0);

    throw error;
  }
}, poll * 1000);
