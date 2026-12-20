// finishes as the CLI does right after an awaited file close, then prints the file requests each pending check saw
import { open } from 'node:fs/promises';
import {
  finishCommand,
  recordInheritedFlags,
} from '../../src/cli/blocked-exit.ts';

// importing node:process would read the stdio getters before the inherited flags are recorded
const { process, URL } = globalThis;
await recordInheritedFlags();
const checks = [];
const resources = process.getActiveResourcesInfo;

process.getActiveResourcesInfo = () => {
  const names = resources.call(process);
  checks.push(names.filter((name) => /^(FSReq|CloseReq)/.test(name)));

  return names;
};

const handle = await open(new URL(import.meta.url));
await handle.close();
process.exitCode = 0;
await finishCommand();
process.stdout.write(JSON.stringify(checks));
