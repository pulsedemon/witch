// a scripted stand-in for `opencode serve`: the routes the familiar wrapper calls, with abbreviated responses and events.
// the first argument is the mode, which the launcher script supplies since the wrapper passes the server no Witch variables.
import {
  appendFileSync,
  existsSync,
  fstatSync,
  readFileSync,
  statSync,
  watch,
  writeFileSync,
} from 'node:fs';
import { Buffer } from 'node:buffer';
import { createServer } from 'node:http';
import process from 'node:process';

const [mode] = process.argv.slice(2);
const authorization = `Basic ${Buffer.from(`opencode:${process.env.OPENCODE_PASSWORD}`).toString('base64')}`;
const streams = new Set();
const session = 'ses_fixture';

/** what the server process can read of each path `opencode-reads.json` lists: the text, or the error code. */
const reads = existsSync('opencode-reads.json')
  ? JSON.parse(readFileSync('opencode-reads.json', 'utf8')).map((path) => {
      try {
        return readFileSync(path, 'utf8');
      } catch (error) {
        return error.code;
      }
    })
  : [];

if (process.env.OPENROUTER_API_KEY !== 'stored-key')
  throw new Error(
    'Refusing to record a launch without the fixture OpenRouter key',
  );

/** whether descriptor 3 is the lock file beside the config home. this shows the descriptor arrived, not that it is locked. */
function inheritsLockFile() {
  try {
    const held = fstatSync(3);
    const file = statSync(`${process.env.XDG_CONFIG_HOME}.lock`);

    return held.dev === file.dev && held.ino === file.ino;
  } catch {
    return false;
  }
}

/** the variables whose values the tests read; the rest are recorded by name, so a leaked credential's value stays off disk. */
const inspected = new Set([
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'OPENROUTER_API_KEY',
  'OPENCODE_CONFIG_CONTENT',
]);

writeFileSync(
  'opencode-launch.json',
  JSON.stringify({
    pid: process.pid,
    env: Object.fromEntries(
      Object.entries(process.env).map(([name, value]) => [
        name,
        inspected.has(name) ? value : '',
      ]),
    ),
    reads,
    home: existsSync(process.env.XDG_CONFIG_HOME),
    lockFile: inheritsLockFile(),
  }),
);

process.once('SIGTERM', () => {
  writeFileSync('opencode-stopped', '');
  process.exit(0);
});

const emit = (type, data = {}) => {
  for (const stream of streams)
    stream.write(
      `data: ${JSON.stringify({ type, data: { sessionID: session, ...data } })}\n\n`,
    );
};

const answer = () =>
  existsSync('review-reply.txt')
    ? readFileSync('review-reply.txt', 'utf8')
    : 'The probe word is ember.';

/** each failing mode's error, in the shape opencode's `Session.StructuredError` takes. */
const failures = {
  failed: {
    type: 'provider.rate-limit',
    message: 'Rate limited by the provider',
    status: 429,
    retryAfterMs: 30_000,
  },
  quota: {
    type: 'provider.quota',
    message: 'Insufficient credits',
    status: 402,
  },
  'quota-reset': {
    type: 'provider.quota',
    message: 'Insufficient credits',
    status: 402,
    retryAfterMs: 3_600_000,
  },
  // an upstream's quota answer that OpenRouter relays as 429
  'quota-429': {
    type: 'provider.quota',
    message: 'Quota exceeded',
    status: 429,
    retryAfterMs: 60_000,
  },
};

let prompts = 0;

/** close the event stream while the selected request still awaits its response. */
function stall(stage) {
  if (mode !== `stall-${stage}`) return false;

  for (const stream of streams) stream.end();

  writeFileSync('event-stream-ended', stage);

  return true;
}

function run() {
  // a second prompt asks the reviewer to resend its findings
  if (prompts > 1) {
    emit('session.execution.started');

    emit('session.text.ended', {
      assistantMessageID: 'msg_3',
      text: existsSync('review-resend.txt')
        ? readFileSync('review-resend.txt', 'utf8')
        : answer(),
    });

    emit('session.execution.succeeded');

    return;
  }

  if (failures[mode]) {
    emit('session.execution.failed', { error: failures[mode] });

    return;
  }

  if (mode === 'hang') return;

  emit('session.execution.started');
  emit('session.tool.input.started', { id: 'call_1', name: 'read' });

  emit('session.tool.called', {
    id: 'call_1',
    input: { path: `${process.cwd()}/notes.txt` },
  });

  emit('session.text.ended', {
    assistantMessageID: 'msg_1',
    text: 'Reading notes.',
  });

  // the model can end its turn on a message that holds only reasoning
  if (mode === 'reasoning-only')
    emit('session.reasoning.ended', {
      assistantMessageID: 'msg_2',
      ordinal: 0,
      text: answer(),
    });
  else
    emit('session.text.ended', { assistantMessageID: 'msg_2', text: answer() });

  emit('session.execution.succeeded');
}

const server = createServer((request, response) => {
  if (request.headers.authorization !== authorization) {
    response.writeHead(401).end();

    return;
  }

  if (request.method === 'GET' && request.url === '/api/event') {
    response.writeHead(200, { 'content-type': 'text/event-stream' });

    response.write(
      `data: ${JSON.stringify({ type: 'server.connected', data: { stream: 'fixture' } })}\n\n`,
    );

    streams.add(response);
    request.once('close', () => streams.delete(response));

    return;
  }

  // keep startup events separate from the session requests callers read by position
  if (request.method === 'GET' && request.url === '/api/location') {
    appendFileSync('opencode-startup', 'location\n');

    const scripted = existsSync('opencode-location.json')
      ? JSON.parse(readFileSync('opencode-location.json', 'utf8'))
      : {};

    if (scripted.pending) return;

    response
      .writeHead(scripted.status ?? 200, { 'content-type': 'application/json' })
      .end(
        JSON.stringify({
          directory: scripted.directory ?? process.cwd(),
          project: { directory: scripted.project ?? process.cwd() },
        }),
      );

    return;
  }

  let text = '';
  request.setEncoding('utf8');
  request.on('data', (chunk) => (text += chunk));

  request.on('end', () => {
    const post = request.method === 'POST';
    const body = post && text ? JSON.parse(text) : undefined;

    appendFileSync(
      'opencode-requests.jsonl',
      `${JSON.stringify({ path: request.url, body })}\n`,
    );

    if (!post) {
      response.writeHead(405).end();

      return;
    }

    if (request.url === '/api/session') {
      if (stall('session')) return;

      response
        .writeHead(200, { 'content-type': 'application/json' })
        .end(JSON.stringify({ data: { id: session } }));

      return;
    }

    if (request.url === `/api/session/${session}/model`) {
      if (stall('model')) return;

      emit('session.model.selected', {
        model:
          mode === 'other-model'
            ? { id: body.model.id, providerID: 'opencode' }
            : body.model,
      });

      response.writeHead(204).end();

      return;
    }

    if (request.url === `/api/session/${session}/prompt`) {
      if (stall(prompts === 0 ? 'prompt' : 'resend')) return;

      prompts++;

      const accept = () =>
        response
          .writeHead(200, { 'content-type': 'application/json' })
          .end(JSON.stringify({ data: { type: 'user' } }));

      if (mode === 'instant') {
        // the event stream and prompt use separate connections, so write order alone cannot order receipt
        writeFileSync('completion-received', '');

        const gate = watch('completion-received', () => {
          if (readFileSync('completion-received', 'utf8') !== 'yes') return;

          gate.close();
          accept();
        });

        run();
      } else {
        response.once('finish', run);
        accept();
      }

      return;
    }

    response.writeHead(404).end();
  });
});

server.listen(0, '127.0.0.1', () => {
  if (mode === 'silent') {
    writeFileSync('startup-stalled', 'ready');

    return;
  }

  (mode === 'stderr' ? process.stderr : process.stdout).write(
    `server listening on http://127.0.0.1:${server.address().port}\n`,
  );
});
