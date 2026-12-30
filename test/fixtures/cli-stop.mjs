import { appendFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import process from 'node:process';
import { performance } from 'node:perf_hooks';
import { URL, pathToFileURL } from 'node:url';

const cli = pathToFileURL(process.argv[1]);
const coordinator = new URL('core/coordinator.js', cli).href;
const shutdown = new URL('agents/shutdown.js', cli).href;

// the parent measures CLI exit on the same monotonic clock, after terminal input has reached the coordinator.
globalThis.recordStop = (event, deadline, pid) => {
  const time = Number(process.hrtime.bigint() / 1000000n);

  appendFileSync(
    'stop.jsonl',
    JSON.stringify({ event, deadline, pid, time, at: performance.now() }) +
      '\n',
  );
};

registerHooks({
  load(url, context, nextLoad) {
    const loaded = nextLoad(url, context);

    if (url === coordinator) {
      loaded.source = String(loaded.source)
        .replace(
          'this.cleanupStops.close(stop);',
          "globalThis.recordStop('exit', stop.deadline); $&",
        )
        .replace(
          'const pending = [this.delivery.interrupted(stop)];',
          "globalThis.recordStop('interrupt', stop.deadline); $&",
        )
        .replace(
          'return joinStops(pending);',
          "return joinStops(pending).finally(() => globalThis.recordStop('interrupted'));",
        )
        .replace(
          'await joinStops([...stops, disconnectOnFailure]);',
          "await joinStops([...stops, disconnectOnFailure]).finally(() => globalThis.recordStop('joined'));",
        );
    }

    if (url === shutdown) {
      loaded.source = String(loaded.source)
        .replace(
          '() => reject(new NativeStopTimeout())',
          "() => { globalThis.recordStop('expired', deadline); reject(new NativeStopTimeout()); }",
        )
        .replace(
          'if (running(child) && child.kill',
          "globalThis.recordStop('terminateChild-entry', deadline, child.pid); $&",
        );
    }

    return loaded;
  },
});
