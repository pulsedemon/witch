import { writeFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { extname } from 'node:path';
import { pathToFileURL } from 'node:url';

export const shortControlWindow = 4000;
export const shortStopWindow = 4000;

const patches = {
  // a fixture host's doorbell watch is replaced, so tell it after publication without waiting for its reply.
  'inbox-posted': {
    file: 'persistence/control',
    match: /const wrote = Date\.now\(\) - writing;/,
    replacement: "$& process.send('posted');",
  },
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
    replacement: '$1globalThis.reviewDeadline(stopDeadline())',
  },
  'settle-window': {
    file: 'cli/blocked-exit',
    match: /settleWindow = 1_?000/,
    replacement: 'settleWindow = 0',
    // the finishing step's first statement
    marker: {
      match: /let deadline;/,
      replacement: 'MARK let deadline;',
    },
  },
  'stop-window': {
    file: 'agents/shutdown',
    match: /nativeStopTimeoutMs = 8_?000/,
    replacement: `nativeStopTimeoutMs = ${shortStopWindow}`,
  },
  'kill-escalation': {
    file: 'cli/cli-familiar',
    match: /escalation \?\?= setTimeout\(/,
    replacement: 'escalation ??= globalThis.killDeadline(',
  },
  'registration-retry': {
    file: 'cli/familiar-run',
    match:
      /await delay\((Math\.min\(100, remaining\)), undefined, \{ signal \}\);/,
    // even a reply available on the first read must expose a renewed registration deadline
    replacement: '{ const now = Date.now; Date.now = () => now() + $1; }',
  },
  'output-drain': {
    file: 'cli/cli-familiar',
    match: /drain = setTimeout\(/,
    replacement: 'drain = setImmediate(',
  },
  'receipt-check': {
    file: 'cli/familiar-run',
    match: /(review\.verifyReceipt\(expected\),\s*)stopDeadline\(\)/,
    replacement: '$1globalThis.reviewDeadline(stopDeadline())',
  },
  // the cutoff falls 1 ms after a process report's reply passes mailbox validation, and a held removal moves the clock a whole 1 s bound past
  // it; set beside the capture, `reportValidated` and `reportTimer` tell that removal whether validation was timed and its window timer cleared
  'validated-cutoff': {
    file: 'cli/familiar-run',
    match: /validatedAt = performance\.now\(\);/,
    replacement:
      'validatedAt = performance.now(); cutoff = validatedAt + 1; globalThis.reportValidated = true; globalThis.reportTimer = timer;',
  },
  'pending-retry': {
    file: 'cli/familiar-run',
    match: /await Promise\.race\(\[delay\(100\), abandoned\]\);/,
    replacement:
      'await Promise.race([new Promise((resolve) => setImmediate(resolve)), abandoned]);',
  },
  // the preload's `windowRetry` decides how the wait between process report polls ends
  'window-retry': {
    file: 'cli/familiar-run',
    match: /await Promise\.race\(\[delay\(100\), abandoned\]\);/,
    replacement: 'await Promise.race([globalThis.windowRetry(), abandoned]);',
  },
  'process-window': {
    file: 'cli/familiar-run',
    match: /timer = setTimeout\(\(\) => reject\(late\(\)\), controlWindow\);/,
    replacement:
      'timer = globalThis.processWindow(() => reject(late()), controlWindow);',
  },
  // trace points for the preload's `familiarTrace`: a process report's reply read and validated, and its refusal
  'reply-validated': {
    file: 'cli/familiar-run',
    match: /validatedAt = performance\.now\(\);/,
    replacement:
      "validatedAt = performance.now(); globalThis.familiarTrace('validated');",
  },
  'report-refused': {
    file: 'cli/cli-familiar',
    match: /task\.failed\(outcome\.refused\);/,
    replacement:
      "globalThis.familiarTrace('refused'); task.failed(outcome.refused);",
  },
  'send-deadline': {
    file: 'cli/cli-familiar',
    match: /sending = setTimeout\(/,
    replacement: 'sending = globalThis.sendDeadline(',
  },
  'closed-input': {
    file: 'cli/cli-familiar',
    match: /unsent \?\?= setTimeout\(/,
    // a timer, not an immediate, so the wrapper's `clearTimeout` still cancels it
    replacement: 'unsent ??= ((expire) => setTimeout(expire, 0))(',
    marker: {
      match: /setTimeout\(expire, 0\)/,
      replacement: 'setTimeout(() => { expire(); MARK }, 0)',
    },
  },
  'broken-pipe': {
    file: 'cli/cli-familiar',
    marker: {
      match: /unsent \?\?= setTimeout\(/,
      replacement: 'MARK unsent ??= setTimeout(',
    },
  },
  // a SIGUSR2 runs the host watch's check at once, so a test needn't wait out its poll; the handler is in place from launch
  'host-poll': {
    file: 'cli/familiar-run',
    match: /setInterval\(check, hostPollMs\)/,
    replacement: 'globalThis.hostPoll(check, hostPollMs)',
  },
  // marks only: the wrapper reaches its terminal report call here, which queues the snapshot unless reporting already failed
  'terminal-report': {
    file: 'cli/cli-familiar',
    marker: {
      match: /await reports\.finish\(terminal\);/,
      replacement: 'MARK await reports.finish(terminal);',
    },
  },
};

type Deadline = keyof typeof patches;

/** with a `marker` path, the child also writes that file at the deadline's marker point. */
export function cliDeadlineHook(deadline: Deadline, marker?: string): string {
  const url = new URL(import.meta.url);
  url.hash = marker ? `${deadline}:${encodeURIComponent(marker)}` : deadline;

  return url.href;
}

const [deadline, markerPath] = new URL(import.meta.url).hash
  .slice(1)
  .split(':') as [Deadline | '', string?];

if (deadline === 'kill-escalation') {
  // arm only after the wrapper sends SIGTERM. a prior SIGUSR2 can drive the prompt deadline.
  Object.assign(globalThis, {
    killDeadline: (expire: () => void) => {
      const cancel = globalThis.clearTimeout;
      const timer = {};
      process.once('SIGUSR2', expire);
      writeFileSync('kill-armed', 'ready');

      globalThis.clearTimeout = (handle) => {
        if (handle !== timer) return cancel(handle);

        process.off('SIGUSR2', expire);
        globalThis.clearTimeout = cancel;
      };

      return timer;
    },
  });
}

if (deadline === 'host-poll') {
  const checks = new Set<() => void>();
  process.on('SIGUSR2', () => checks.forEach((check) => check()));

  Object.assign(globalThis, {
    hostPoll: (check: () => void, milliseconds: number) => {
      checks.add(check);
      // in the wrapper's working directory, so a test can signal only once the check is in place
      writeFileSync('host-watched', 'ready');

      return setInterval(check, milliseconds);
    },
  });
}

if (deadline) {
  const patch = patches[deadline];
  const { file } = patch;
  const marker = 'marker' in patch ? patch.marker : undefined;

  // a marker-only hook loaded without its path would leave the source unchanged
  if (!('match' in patch) && !markerPath)
    throw new Error(`${deadline} needs a marker path`);

  const cli = process.argv[1]!;
  const target = new URL(file + extname(cli), pathToFileURL(cli)).href;

  registerHooks({
    load(url, context, nextLoad) {
      const loaded = nextLoad(url, context);

      if (url !== target) return loaded;

      const source = String(loaded.source);

      let patched =
        'match' in patch
          ? source.replace(patch.match, patch.replacement)
          : source;

      // not node:assert, whose import makes a piped stderr nonblocking before the CLI records its inherited flags
      if ('match' in patch && patched === source)
        throw new Error(`${deadline} deadline missing in ${file}`);

      if (markerPath) {
        if (!marker) throw new Error(`${deadline} has no marker in ${file}`);

        const mark = `process.getBuiltinModule('node:fs').writeFileSync(${JSON.stringify(decodeURIComponent(markerPath))}, '');`;
        const before = patched;

        // `$` in the marker path would otherwise read as a replacement pattern
        patched = patched.replace(
          marker.match,
          marker.replacement.replace('MARK', () =>
            mark.replaceAll('$', '$$$$'),
          ),
        );

        if (patched === before)
          throw new Error(`${deadline} marker missing in ${file}`);
      }

      return { ...loaded, source: patched };
    },
  });
}
