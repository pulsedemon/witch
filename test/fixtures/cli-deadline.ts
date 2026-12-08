import { registerHooks } from 'node:module';
import { extname } from 'node:path';
import { pathToFileURL } from 'node:url';

export const shortControlWindow = 4000;
export const shortStopWindow = 4000;
const reviewCheckWindow = 1500;

const patches = {
  'progress-report': {
    file: 'cli/familiar-run',
    match: /deadline = Date\.now\(\) \+ controlWindow/,
    replacement: `deadline = Date.now() + (action.kind === 'familiar-update' && action.progress.status === 'running' ? ${shortControlWindow} : controlWindow)`,
    // the running update that timed out is dropped and the run goes on; `MARK` is the statement writing the marker file
    marker: {
      match: /(error instanceof ControlTimeoutError\s*\)\s*)continue;/,
      replacement: '$1{ MARK continue; }',
    },
  },
  'final-report': {
    file: 'cli/familiar-run',
    match: /completedReportWindows \* controlWindow/,
    replacement: `${shortControlWindow}`,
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

/** with a `marker` path, the child also writes that file at the deadline's marker point; only `progress-report` has one, where a running update times out. */
export function cliDeadlineHook(deadline: Deadline, marker?: string): string {
  const url = new URL(import.meta.url);
  url.hash = marker ? `${deadline}:${encodeURIComponent(marker)}` : deadline;

  return url.href;
}

const [deadline, markerPath] = new URL(import.meta.url).hash
  .slice(1)
  .split(':') as [Deadline | '', string?];

if (deadline) {
  const patch = patches[deadline];
  const { file, match, replacement } = patch;
  const marker = 'marker' in patch ? patch.marker : undefined;
  const cli = process.argv[1]!;
  const target = new URL(file + extname(cli), pathToFileURL(cli)).href;

  registerHooks({
    load(url, context, nextLoad) {
      const loaded = nextLoad(url, context);

      if (url !== target) return loaded;

      const source = String(loaded.source);
      let patched = source.replace(match, replacement);

      // not node:assert, whose import makes a piped stderr nonblocking before the CLI records its inherited flags
      if (patched === source)
        throw new Error(`${deadline} deadline missing in ${file}`);

      if (markerPath) {
        if (!marker) throw new Error(`${deadline} has no marker in ${file}`);

        const mark = `process.getBuiltinModule('node:fs').writeFileSync(${JSON.stringify(decodeURIComponent(markerPath))}, '');`;
        const before = patched;

        patched = patched.replace(
          marker.match,
          marker.replacement.replace('MARK', () => mark),
        );

        if (patched === before)
          throw new Error(`${deadline} marker missing in ${file}`);
      }

      return { ...loaded, source: patched };
    },
  });
}
