import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import { fileURLToPath } from 'node:url';
import type { AgentAdapter } from '../../src/agents/types.js';
import { until } from './within.js';

export interface WireFrame {
  direction: 'client' | 'server';
  message: unknown;
}

/** `config` is a capture's isolated native home, which sits outside `cwd`. */
export function normalizeWire(
  value: unknown,
  cwd: string,
  home: string,
  config?: string,
  temporary?: string,
): unknown {
  const identities: Record<string, string> = {
    '/message/response/response/account/email': 'native@example.invalid',
    '/message/response/response/account/organization': 'native account',
    '/message/result/accountId': 'native-account',
    '/message/params/serverName': 'native-machine.invalid',
    '/message/params/installationId': 'native-installation',
    '/message/credential_expires_at': '2000-01-01T00:00:00.000Z',
  };

  const encoded = cwd.replace(/[^a-zA-Z0-9]/g, '-');
  const billingPath = '/message/response/response/rate_limits/';

  const billingAmounts: Record<string, number> = {
    'extra_usage/used_credits': 1800,
    'extra_usage/monthly_limit': 2000,
    'extra_usage/utilization': 90,
    'spend/used/amount_minor': 1800,
    'spend/spent/credits/amount_minor': 1800,
    'spend/limit/amount_minor': 2000,
    'spend/cap/credits/amount_minor': 2000,
    'spend/percent': 90,
  };

  const normalize = (input: unknown, path: string): unknown => {
    if (typeof input === 'number' && path.startsWith(billingPath))
      return billingAmounts[path.slice(billingPath.length)] ?? input;

    if (typeof input === 'string') {
      const text = temporary
        ? input.replaceAll(temporary, '/native/tmp')
        : input;

      return (
        identities[path] ??
        (config ? text.replaceAll(config, '/native/config') : text)
          .replaceAll(encoded, '-native-project')
          .replaceAll(cwd, '/native/project')
          .replaceAll(home, '/home/native')
      );
    }

    if (Array.isArray(input))
      return input.map((child) => normalize(child, path));

    if (input && typeof input === 'object')
      return Object.fromEntries(
        Object.entries(input).map(([key, child]) => [
          key,
          normalize(child, `${path}/${key}`),
        ]),
      );

    return input;
  };

  return normalize(value, '');
}

export function replayWire(
  files: string[],
  cwd: string,
  options: { fragmentBytes?: number; gates?: number[][] } = {},
): {
  /** `args` are Claude's launch arguments; a `--session-id=<id>` or `--resume=<id>` among them binds the recording's first `session_id` to `<id>`. */
  launch(args?: readonly string[]): ChildProcessWithoutNullStreams;

  finished(): Promise<void>;

  paused(stream: number, frame: number): Promise<void>;

  release(stream: number): void;
} {
  const children: ChildProcessWithoutNullStreams[] = [];
  const completions: Promise<void>[] = [];

  const pauses = new Map<
    string,
    ReturnType<typeof Promise.withResolvers<void>>
  >();

  const pause = (stream: number, frame: number) => {
    const key = `${stream}/${frame}`;

    if (!pauses.has(key)) pauses.set(key, Promise.withResolvers<void>());

    return pauses.get(key)!;
  };

  return {
    launch(args = []) {
      const index = children.length;
      assert.ok(files[index], `Unexpected native process ${index}`);

      const session = args
        .map((arg) => /^--(?:session-id|resume)=(.+)$/.exec(arg)?.[1])
        .find(Boolean);

      const child = spawn(
        process.execPath,
        [
          fileURLToPath(new URL('./native-replay.mjs', import.meta.url)),
          files[index]!,
          String(options.fragmentBytes ?? 0),
          JSON.stringify(options.gates?.[index] ?? []),
          session ?? '',
        ],
        { cwd, stdio: ['pipe', 'pipe', 'pipe', 'ipc'] },
      ) as ChildProcessWithoutNullStreams;

      children.push(child);
      let stderr = '';

      child.stderr.on('data', (chunk) => {
        stderr += String(chunk);
      });

      child.on('message', (message: { paused?: number }) => {
        if (message.paused !== undefined)
          pause(index, message.paused).resolve();
      });

      const completion = new Promise<void>((resolve, reject) => {
        child.once('error', reject);

        child.once('close', (code, signal) => {
          if (code === 0) resolve();
          else
            reject(new Error(`Replay ${index}: ${stderr || signal || code}`));
        });
      });

      void completion.catch(() => {});
      completions.push(completion);

      return child;
    },
    paused: (stream, frame) => pause(stream, frame).promise,
    release: (stream) => {
      children[stream]!.send({ release: true });
    },
    async finished() {
      await Promise.all(completions);

      assert.equal(
        children.length,
        files.length,
        'Every recorded process must be replayed',
      );
    },
  };
}

export function observeWire(
  child: ChildProcessWithoutNullStreams,
  onFrame?: (frame: WireFrame) => void,
): {
  frames: WireFrame[];
  finished(): Promise<void>;
} {
  const frames: WireFrame[] = [];
  let failure: unknown;

  const append = (direction: WireFrame['direction'], line: string) => {
    const frame = { direction, message: JSON.parse(line) as unknown };
    frames.push(frame);
    onFrame?.(frame);
  };

  const readers = new Map<
    WireFrame['direction'],
    { decoder: StringDecoder; pending: string }
  >(
    ['client', 'server'].map((direction) => [
      direction as WireFrame['direction'],
      {
        decoder: new StringDecoder('utf8'),
        pending: '',
      },
    ]),
  );

  const read = (
    direction: WireFrame['direction'],
    chunk: string | Uint8Array,
  ) => {
    const reader = readers.get(direction)!;
    reader.pending += reader.decoder.write(Buffer.from(chunk));
    const lines = reader.pending.split('\n');
    reader.pending = lines.pop()!;

    for (const line of lines) {
      if (!line.trim()) continue;

      try {
        append(direction, line);
      } catch (error) {
        failure ??= error;
      }
    }
  };

  const write = child.stdin.write;

  child.stdin.write = (...args) => {
    read('client', args[0] as string | Uint8Array);

    return Reflect.apply(write, child.stdin, args) as boolean;
  };

  child.stdout.on('data', (chunk: Buffer | string) => read('server', chunk));

  child.on('error', (error) => {
    failure ??= error;
  });

  const closed = new Promise<void>((resolve) =>
    child.once('close', () => resolve()),
  );

  return {
    frames,
    async finished() {
      await closed;

      if (failure) throw failure;

      for (const [direction, reader] of readers) {
        const tail = reader.pending + reader.decoder.end();

        if (tail.trim()) append(direction, tail);

        reader.pending = '';
      }
    },
  };
}

type Wire = ReturnType<typeof observeWire>;

type Control = {
  request_id?: string;
  request?: { subtype?: string };
  response?: { subtype?: string; request_id?: string };
} | null;

/** only a successful reply to a `reload_skills` request counts, so the session's and a usage helper's captures don't. */
const reloadAnswered = ({ frames }: Wire) => {
  const messages = frames.map(({ direction, message }) => ({
    direction,
    message: message as Control,
  }));

  return messages.some(
    ({ direction, message }) =>
      direction === 'client' &&
      message?.request?.subtype === 'reload_skills' &&
      messages.some(
        (reply) =>
          reply.direction === 'server' &&
          reply.message?.response?.subtype === 'success' &&
          reply.message.response.request_id === message.request_id,
      ),
  );
};

/** wraps `connect` so each Claude connection waits for its skill reload's reply and the bundled skills the session applies from it, either of which a turn's init or the session's close would abort. */
export function requireReloadReplyOnConnect(
  adapter: AgentAdapter,
  captures: Wire[],
  attempts = 500,
): void {
  const connect = adapter.connect.bind(adapter);
  let sessions = 0;

  adapter.connect = async (options) => {
    let applied = false;

    const session = await connect({
      ...options,
      onEvent: (event) => {
        if (event.type === 'skills' && event.skills.some((s) => s.bundled))
          applied = true;

        options.onEvent(event);
      },
    });

    const reloaded = ++sessions;

    try {
      await until(
        'recorded skill reload answer',
        () => captures.filter(reloadAnswered).length >= reloaded && applied,
        attempts,
      );
    } catch (error) {
      await session.close();

      throw error;
    }

    return session;
  };
}
