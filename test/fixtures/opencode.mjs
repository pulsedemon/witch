// a scripted stand-in for `opencode serve`: the routes the familiar wrapper calls, with abbreviated responses and events.
// the launcher passes the fixture mode in argv because the server inherits only allowlisted variables.
import {
  appendFileSync,
  existsSync,
  fstatSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { Buffer } from 'node:buffer';
import { createServer } from 'node:http';
import process from 'node:process';

const mode = process.argv[2].replace(/^late-/, '');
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

/** a launch on LM Studio's provider reaches no account, so it must carry no key; every other launch needs the fixture's. */
const local = (
  JSON.parse(process.env.OPENCODE_CONFIG_CONTENT ?? '{}').model ?? ''
).startsWith('lmstudio/');

if (
  local
    ? process.env.OPENROUTER_API_KEY !== undefined
    : process.env.OPENROUTER_API_KEY !== 'stored-key'
)
  throw new Error(
    local
      ? 'Refusing to record a local launch that carries an OpenRouter key'
      : 'Refusing to record a launch without the fixture OpenRouter key',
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
  'WITCH_FAMILIAR_RUN',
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
  // OpenRouter's answer while earlier requests hold the credits, with its Retry-After
  'quota-in-flight': {
    type: 'provider.quota',
    message:
      'This request would exceed your available credits given your current in-flight requests. Retry after in-flight requests settle, or add credits.',
    status: 402,
    retryAfterMs: 30_000,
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

/** whether the findings call at this index lost its reply, as the marker lists, or every call when it is empty. */
const lost = (index) => {
  if (!existsSync('review-tool-lost.txt')) return false;

  const listed = readFileSync('review-tool-lost.txt', 'utf8').trim();

  return !listed || listed.split(',').includes(String(index));
};

/** a reviewer given the findings tool calls it before its final message, as the model would. */
async function callFindings(calls) {
  const server = JSON.parse(process.env.OPENCODE_CONFIG_CONTENT ?? '{}').mcp
    ?.servers?.witch;

  if (!server || !existsSync(calls)) return;

  for (const [index, input] of JSON.parse(
    readFileSync(calls, 'utf8'),
  ).entries()) {
    emit('session.tool.input.started', {
      id: `report-${index}`,
      name: 'witch_report_findings',
    });

    const reply = await globalThis.fetch(server.url, {
      method: 'POST',
      headers: { ...server.headers, 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: index,
        method: 'tools/call',
        params: { name: 'report_findings', arguments: input },
      }),
    });

    const text = await reply.text();
    appendFileSync('tool-replies.jsonl', `${text}\n`);
    emit('session.tool.called', { id: `report-${index}`, input });
    const { result } = JSON.parse(text);

    // a rejected call fails and a lost reply never arrives, so neither succeeds
    if (!result.isError && !lost(index))
      emit('session.tool.success', {
        id: `report-${index}`,
        content: result.content,
      });
  }
}

async function run() {
  if (local && mode === 'local-expired') {
    // the verified instance expires just before inference. with JIT the server
    // could silently substitute a short-context model and return a valid answer.
    const config = `${process.env.HOME}/.lmstudio/.internal/http-server-config.json`;

    if (!JSON.parse(readFileSync(config, 'utf8')).justInTimeModelLoading) {
      emit('session.execution.failed', {
        error: {
          type: 'provider.error',
          status: 404,
          message: 'The model is no longer loaded.',
        },
      });

      return;
    }
  }

  const first = {
    assistantMessageID: 'msg_1',
    tokens: { input: 7, output: 3, reasoning: 1, cache: { read: 5, write: 2 } },
    cost: 0.01,
  };

  if (mode === 'local-length')
    emit('session.step.ended', {
      ...first,
      finish: 'length',
      tokens: { ...first.tokens, output: 0, reasoning: 7 },
    });

  if (mode === 'partial-length')
    emit('session.step.ended', {
      ...first,
      finish: 'length',
      tokens: { output: 8192 },
    });

  if (mode === 'partial-output' || mode === 'partial-reasoning')
    emit('session.step.ended', {
      ...first,
      finish: 'stop',
      tokens:
        mode === 'partial-output'
          ? { output: 8193 }
          : { output: 'unknown', reasoning: 8193 },
    });

  if (mode === 'usage' || local) {
    if (prompts === 1) {
      emit('session.step.ended', {
        ...first,
        sessionID: 'ses_other',
        finish: 'length',
      });

      emit('session.usage.updated', first);
      emit('session.step.ended', first);

      emit('session.step.ended', {
        ...first,
        tokens: {
          input: 3,
          output: 1,
          reasoning: 0,
          cache: { read: 3, write: 0 },
        },
      });
    } else {
      emit('session.step.ended', {
        assistantMessageID: 'msg_3',
        tokens: {
          input: 5,
          output: 6,
          reasoning: 2,
          cache: { read: 12, write: 3 },
        },
        cost: 0.02,
      });
    }
  }

  if (mode === 'partial') {
    emit('session.step.failed', { cost: 0.001 });
    emit('session.step.failed', { cost: 'unknown', tokens: 'unknown' });

    emit('session.step.ended', {
      cost: 0,
      tokens: {
        input: 0,
        output: 0,
        reasoning: 0,
        cache: { read: 0, write: 0 },
      },
    });

    emit('session.step.ended', {
      tokens: {
        input: 0,
        output: 4,
        reasoning: 2,
        cache: { read: 0, write: 0 },
      },
    });
  }

  if (mode === 'failed') emit('session.step.failed', first);

  if (mode === 'stop-after-step') emit('session.step.ended', first);

  // a second prompt asks the reviewer to resend its findings
  if (prompts > 1) {
    emit('session.execution.started');
    await callFindings('review-resend-tool-calls.json');

    emit('session.text.ended', {
      assistantMessageID: 'msg_3',
      text: existsSync('review-resend.txt')
        ? readFileSync('review-resend.txt', 'utf8')
        : answer(),
    });

    emit('session.execution.succeeded');

    return;
  }

  if (mode === 'interrupted') {
    emit('session.execution.interrupted', { reason: 'cancelled' });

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

  if (mode === 'stop-after-step') return;

  emit('session.text.ended', {
    assistantMessageID: 'msg_1',
    text: 'Reading notes.',
  });

  // the model can end its turn on a message that holds only reasoning
  await callFindings('review-tool-calls.json');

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

      const { model } = body;

      if (mode === 'selection-provider') model.providerID = 'opencode';

      if (mode === 'selection-model') model.id = 'other';

      if (mode === 'selection-effort') model.variant = 'low';

      emit('session.model.selected', {
        model,
        ...(mode === 'selection-session' && { sessionID: 'ses_other' }),
      });

      response.writeHead(204).end();

      return;
    }

    if (request.url === `/api/session/${session}/prompt`) {
      const stage = prompts === 0 ? 'prompt' : 'resend';

      if (stall(stage)) return;

      prompts++;

      if (mode === `pending-${stage}`) return run();

      if (mode === `refused-${stage}`) {
        response.writeHead(503).end(`${stage} refused`);

        return;
      }

      response.once('finish', run);

      response
        .writeHead(200, { 'content-type': 'application/json' })
        .end(JSON.stringify({ data: { type: 'user' } }));

      return;
    }

    response.writeHead(404).end();
  });
});

server.listen(0, '127.0.0.1', () => {
  if (mode === 'silent') {
    writeFileSync('deadline-gate', 'ready');

    return;
  }

  (mode === 'stderr' ? process.stderr : process.stdout).write(
    `server listening on http://127.0.0.1:${server.address().port}\n`,
  );
});
