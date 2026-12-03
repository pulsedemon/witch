import { registerHooks } from 'node:module';
import { extname } from 'node:path';
import { pathToFileURL } from 'node:url';

export const shortControlWindow = 4000;
export const shortStopWindow = 4000;
const reviewCheckWindow = 1500;

const familiarUpdate = {
  file: 'cli/familiar-run',
  match: /deadline = Date\.now\(\) \+ controlWindow/,
};

const patches = {
  'progress-report': {
    ...familiarUpdate,
    replacement: `deadline = Date.now() + (action.kind === 'familiar-update' && action.progress.status === 'running' ? ${shortControlWindow} : controlWindow)`,
  },
  'final-report': {
    ...familiarUpdate,
    replacement: `deadline = Date.now() + (action.kind === 'familiar-update' && action.progress.status !== 'running' ? ${shortControlWindow} : controlWindow)`,
  },
  'control-window': {
    file: 'persistence/control-window',
    match: /controlWindow = 30_?000/,
    replacement: `controlWindow = ${shortControlWindow}`,
  },
  'selection-request': {
    file: 'persistence/control',
    match: /deadline\s*=\s*Date\.now\(\)\s*\+\s*controlWindow/,
    replacement: `deadline = Date.now() + ${shortControlWindow}`,
  },
  'draft-check': {
    file: 'cli/familiar-run',
    match: /(review\.draftError\(\),\s*)stopDeadline\(\)/,
    replacement: `$1stopDeadline(performance.now() + ${reviewCheckWindow})`,
  },
  'stop-window': {
    file: 'agents/shutdown',
    match: /nativeStopTimeoutMs = 8_?000/,
    replacement: `nativeStopTimeoutMs = ${shortStopWindow}`,
  },
  // for children that ignore SIGTERM, whose stop always runs the whole grace before the kill
  'kill-escalation': {
    file: 'agents/shutdown',
    match: /terminateGraceMs = 2_?000/,
    replacement: 'terminateGraceMs = 500',
  },
  'receipt-check': {
    file: 'cli/familiar-run',
    match: /(review\.verifyReceipt\(expected\),\s*)stopDeadline\(\)/,
    replacement: `$1stopDeadline(performance.now() + ${reviewCheckWindow})`,
  },
};

type Deadline = keyof typeof patches;

export function cliDeadlineHook(deadline: Deadline): string {
  const url = new URL(import.meta.url);
  url.hash = deadline;

  return url.href;
}

const deadline = new URL(import.meta.url).hash.slice(1) as Deadline | '';

if (deadline) {
  const { file, match, replacement } = patches[deadline];
  const cli = process.argv[1]!;
  const target = new URL(file + extname(cli), pathToFileURL(cli)).href;

  registerHooks({
    load(url, context, nextLoad) {
      const loaded = nextLoad(url, context);

      if (url !== target) return loaded;

      const source = String(loaded.source);
      const patched = source.replace(match, replacement);

      // not node:assert, whose import makes a piped stderr nonblocking before the CLI records its inherited flags
      if (patched === source)
        throw new Error(`${deadline} deadline missing in ${file}`);

      return { ...loaded, source: patched };
    },
  });
}
