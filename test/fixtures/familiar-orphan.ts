import { spawn } from 'node:child_process';
import { once } from 'node:events';
import type { FamiliarProcesses } from '../../src/agents/familiar-process.js';
import { identifyProcess, runs } from '../../src/persistence/process.js';

/** an accepted pair whose wrapper already exited, with a child running `script` that Witch can stop. */
export async function orphan(script = 'setInterval(() => {}, 1000)') {
  // the stand-in wrapper runs until its stdin closes, so Witch can identify it first
  const lost = spawn(process.execPath, ['-e', 'process.stdin.resume()'], {
    stdio: ['pipe', 'ignore', 'ignore'],
  });

  const exited = once(lost, 'exit');
  const wrapper = (await identifyProcess(lost.pid!))!;
  lost.stdin.end();
  await exited;

  // it prints once its handlers are in place, so a signal can't beat them
  const launched = spawn(
    process.execPath,
    ['-e', `${script}; console.log('ready')`],
    { stdio: ['ignore', 'pipe', 'ignore'] },
  );

  await once(launched.stdout, 'data');
  const child = (await identifyProcess(launched.pid!))!;
  const processes: FamiliarProcesses = { wrapper, child };

  return {
    processes,
    child,
    [Symbol.asyncDispose]: async () => {
      if (await runs(child)) launched.kill('SIGKILL');
    },
  };
}
