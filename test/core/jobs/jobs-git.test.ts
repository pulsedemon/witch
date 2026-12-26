import assert from 'node:assert/strict';
import { test } from 'vitest';
import { isFsmonitorDaemon } from '../../../src/core/jobs/git.js';

test.each([
  {
    argv: [
      'git',
      '-c',
      'core.hooksPath=/dev/null',
      '--literal-pathspecs',
      'fsmonitor--daemon',
      'run',
    ],
    daemon: true,
  },
  {
    // the Claude CLI's invocation, read from a live daemon with processArguments
    argv: [
      '/Applications/Xcode.app/Contents/Developer/usr/bin/git',
      '-c',
      'protocol.ext.allow=never',
      '-c',
      'core.alternateRefsCommand=f() { git --git-dir="$1" for-each-ref --format=\'%(objectname)\'; }; f',
      '-c',
      'core.fsmonitor=',
      '--literal-pathspecs',
      '-c',
      'core.quotePath=false',
      'fsmonitor--daemon',
      'run',
    ],
    daemon: true,
  },
  {
    argv: ['git', '-C', '/repo', 'fsmonitor--daemon', 'run', '--detach'],
    daemon: true,
  },
  {
    argv: ['git', '--attr-source', 'HEAD', 'fsmonitor--daemon', 'run'],
    daemon: true,
  },
  {
    argv: ['git', 'fsmonitor--daemon', '--ipc-threads=4', 'run'],
    daemon: true,
  },
  {
    argv: ['git', 'fsmonitor--daemon', '--ipc-threads', '4', 'run'],
    daemon: true,
  },
  { argv: ['git', 'fsmonitor--daemon', '--ipc-thr', '4', 'run'], daemon: true },
  { argv: ['git', 'fsmonitor--daemon', 'stop', 'run'], daemon: false },
  {
    argv: ['git', 'fsmonitor--daemon', '--', '--detach', 'run'],
    daemon: false,
  },
  { argv: ['git', 'fsmonitor--daemon', '--ipc-threads', 'run'], daemon: false },
  { argv: ['git', 'fsmonitor--daemon', 'start'], daemon: false },
  { argv: ['git', 'fsmonitor--daemon', 'status'], daemon: false },
  { argv: ['git', 'status'], daemon: false },
  {
    argv: ['git', 'grep', '-e', 'fsmonitor--daemon', '-e', 'run'],
    daemon: false,
  },
  { argv: ['git', '-c', 'fsmonitor--daemon', 'run', 'status'], daemon: false },
  { argv: ['git', '--version', 'fsmonitor--daemon', 'run'], daemon: false },
  { argv: ['git', '--html-path', 'fsmonitor--daemon', 'run'], daemon: false },
  {
    argv: ['git', '--list-cmds=main', 'fsmonitor--daemon', 'run'],
    daemon: false,
  },
  {
    argv: ['git', '--git-dir=/repo/.git', 'fsmonitor--daemon', 'run'],
    daemon: true,
  },
  { argv: ['git'], daemon: false },
])('git arguments $argv leave daemon=$daemon', ({ argv, daemon }) => {
  assert.equal(isFsmonitorDaemon(argv), daemon);
});
