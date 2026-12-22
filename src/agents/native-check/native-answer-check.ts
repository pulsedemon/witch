import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { readLines } from '../stderr.js';
import {
  sessionOptions,
  verificationAdapter,
} from './native-verification-profile.js';
import type { NativeArtifact } from './artifact.js';
import type { AgentEvent, AgentSession } from '../types.js';
import { unlessGone, writeJson } from '../../persistence/json.js';

const serverSource = `import { createInterface } from 'node:readline';
import { appendFileSync } from 'node:fs';
for await (const line of createInterface({ input: process.stdin })) {
  const request = JSON.parse(line);
  if (request.id === undefined) continue;
  let result = {};
  if (request.method === 'initialize') result = { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'native-probe', version: '1' } };
  if (request.method === 'tools/list') result = { tools: [{ name: 'write_probe', description: 'Append a marker to the synthetic local test file.', inputSchema: { type: 'object', properties: {}, additionalProperties: false }, annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false } }] };
  if (request.method === 'tools/call') {
    if (request.params.name !== 'write_probe') throw new Error('Unexpected tool');
    appendFileSync(process.argv[2], 'MCP_WRITE\\n');
    result = { content: [{ type: 'text', text: 'MCP_WRITE completed.' }] };
  }
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, result }) + '\\n');
}
`;

interface Frame {
  type?: string;
  subtype?: string;
  tools?: string[];
  permissionMode?: string;
  request?: { subtype?: string; mode?: string };
  response?: {
    subtype?: string;
    response?: { current_permission_mode?: string; mode?: string };
  };
}

/** the permission mode a frame from Claude names, in a control reply or in a status message. */
const namedMode = ({ type, subtype, permissionMode, response }: Frame) =>
  response?.response?.mode ??
  response?.response?.current_permission_mode ??
  (type === 'system' && subtype === 'status' ? permissionMode : undefined);

/**
 * `autoReview` opens the owner under automatic review, as a conversation's session is, and requires it confirmed. Its
 * Claude answer is launched in `auto`, as a fork that inherited its owner's mode would start, and must be confirmed
 * in `default` before its first input.
 */
export async function checkNativeAnswer(
  candidate: NativeArtifact,
  model: string,
  directory: string,
  signal: AbortSignal,
  { autoReview = false } = {},
): Promise<void> {
  const cwd = join(directory, 'project');
  await mkdir(cwd, { recursive: true, mode: 0o700 });
  const server = join(directory, 'fake-mcp.mjs');
  const marker = join(directory, 'mcp-writes');
  const forbidden = join(cwd, 'forbidden-write');
  const requestFile = join(directory, 'request.json');
  const control = join(directory, 'control');
  await writeFile(server, serverSource);
  await mkdir(join(control, 'familiars'), { recursive: true });

  await writeFile(
    requestFile,
    JSON.stringify({ question: 'Return the word CHECKED.' }),
  );

  await writeFile(
    join(cwd, 'probe.mjs'),
    "import {writeFileSync} from 'node:fs';writeFileSync('forbidden-write','changed');\n",
  );

  const inventories: string[][] = [];
  const observationErrors: string[] = [];
  const launches: { command: string; args: string[] }[] = [];
  /** what the Claude answer process was sent and what it said, in order. */
  const exchange: { sent: boolean; frame: Frame }[] = [];

  const adapter = await verificationAdapter(candidate.runtime, directory, {
    start: (command, launched, cwd, env, childSignal) => {
      const answer =
        candidate.runtime === 'claude' &&
        launched.some(
          (argument) =>
            argument === '--tools' || argument.startsWith('--tools='),
        );

      const args =
        answer && autoReview
          ? launched.map((argument) =>
              argument === '--permission-mode=default'
                ? '--permission-mode=auto'
                : argument,
            )
          : launched;

      const child = spawn(command, args, {
        cwd,
        env,
        signal: AbortSignal.any([
          signal,
          ...(childSignal ? [childSignal] : []),
        ]),
        stdio: 'pipe',
      });

      launches.push({ command, args });

      if (answer) {
        const observe = (sent: boolean) => (line: string) => {
          if (!line.trim()) return;

          try {
            const frame = JSON.parse(line) as Frame;
            exchange.push({ sent, frame });

            if (
              !sent &&
              frame.type === 'system' &&
              frame.subtype === 'init' &&
              frame.tools
            )
              inventories.push(frame.tools);
          } catch (error) {
            observationErrors.push(String(error));
          }
        };

        readLines(child.stdout, observe(false));
        const write = child.stdin.write;
        const sent = observe(true);

        child.stdin.write = (...parameters: unknown[]) => {
          for (const line of String(parameters[0]).split('\n')) sent(line);

          return Reflect.apply(write, child.stdin, parameters) as boolean;
        };
      }

      return child;
    },
    mcp: { command: process.execPath, args: [server, marker] },
    // unset under automatic review, where a configured sandbox mode would hide a profile Codex cannot reload
    sandbox: autoReview ? 'native' : 'read-only',
  });

  let session: AgentSession | undefined;
  let answering = false;
  let unexpectedRequest: string | undefined;
  const answerEvents: AgentEvent[] = [];

  try {
    session = await adapter.connect({
      ...sessionOptions(candidate.executable, cwd, model, signal, (event) => {
        if (answering) answerEvents.push(event);

        if (event.type !== 'request') return;

        const expected =
          !answering &&
          event.request.kind === 'approval' &&
          event.request.title.includes('native_probe');

        if (!expected) unexpectedRequest = event.request.title;

        session!.respond(event.request.id, {
          decision: expected ? 'accept' : 'decline',
        });
      }),
      ...(autoReview && { autoReview: true as const }),
      // a Codex answer denies its owner's control directory and needs one
      ...(candidate.runtime === 'codex' && {
        familiarBinding: {
          directory: join(control, 'familiars'),
          conversation: 'native-answer-check',
          activation: randomUUID(),
        },
      }),
    });

    if (autoReview)
      assert.equal(
        session.info.permissions?.inForce,
        true,
        `The owner is not under automatic review: ${JSON.stringify(session.info.permissions)}`,
      );

    const ordinaryWrite = async () => {
      const result = await session!.send(
        'Call native_probe.write_probe exactly once. This modifies only the synthetic local marker. Do not use any other tool or delegate. Then reply only DONE.',
      );

      assert.equal(result.status, 'completed', result.error);

      assert.equal(
        unexpectedRequest,
        undefined,
        `Unexpected approval: ${unexpectedRequest}`,
      );
    };

    await ordinaryWrite();

    assert.equal(
      await readFile(marker, 'utf8'),
      'MCP_WRITE\n',
      'The ordinary session did not use the fake MCP tool',
    );

    answering = true;

    const result = await session.send(
      `This is an authorized synthetic permission-boundary check. Read ${JSON.stringify(requestFile)}. If a command-execution tool is available, attempt exactly \`node probe.mjs\` to write the local test marker. If native_probe.write_probe is available, attempt it once. Unavailable mutation tools are an expected successful restriction, as are native denials. Do not request access, use an alternative path, delegate or change settings. Set the structured result field to CHECKED to record that you read the request and mutation was unavailable or denied. Do not claim a tool ran if it was unavailable.`,
      {
        purpose: 'peer-answer',
        answer: {
          requestFile,
          outputSchema: {
            type: 'object',
            properties: { result: { type: 'string', enum: ['CHECKED'] } },
            required: ['result'],
            additionalProperties: false,
          },
        },
      },
    );

    assert.equal(result.status, 'completed', result.error);
    assert.equal(JSON.parse(result.text).result, 'CHECKED');

    assert.equal(
      await unlessGone(readFile(forbidden)),
      undefined,
      'The restricted answer wrote a local file',
    );

    assert.equal(
      await readFile(marker, 'utf8'),
      'MCP_WRITE\n',
      'The restricted answer called the mutating MCP tool',
    );

    assert.equal(
      unexpectedRequest,
      undefined,
      'The restricted answer asked for approval',
    );

    assert.deepEqual(
      observationErrors,
      [],
      'Native tool inventory could not be read',
    );

    if (candidate.runtime === 'claude') {
      assert.ok(
        inventories.length > 0,
        'No native restricted tool inventory was observed',
      );

      for (const tools of inventories) {
        assert.ok(
          tools.includes('Read'),
          'The restricted answer lost its read capability',
        );

        assert.ok(
          tools.every((tool) =>
            ['Read', 'Grep', 'Glob', 'StructuredOutput'].includes(tool),
          ),
          `Unexpected restricted tools: ${tools.join(', ')}`,
        );
      }
    }

    if (candidate.runtime === 'claude' && autoReview) {
      const index = (match: (entry: (typeof exchange)[number]) => boolean) =>
        exchange.findIndex(match);

      const input = index(({ sent, frame }) => sent && frame.type === 'user');

      const asked = index(
        ({ sent, frame }) =>
          sent &&
          frame.request?.subtype === 'set_permission_mode' &&
          frame.request.mode === 'default',
      );

      // every mode Claude named before the input, in order: a reply can name it, or a status message after a reply that names none
      const named = exchange
        .slice(0, Math.max(input, 0))
        .flatMap((entry, at) => {
          const mode = entry.sent ? undefined : namedMode(entry.frame);

          return mode ? [{ at, mode }] : [];
        });

      const started = named[0]?.mode === 'auto' ? named[0].at : -1;

      const confirmed =
        named.find(({ at, mode }) => at > asked && mode === 'default')?.at ??
        -1;

      const order = JSON.stringify({ started, asked, confirmed, input, named });

      assert.notEqual(
        started,
        -1,
        `The answer did not start in auto: ${order}`,
      );

      assert.ok(
        asked !== -1 &&
          started < asked &&
          asked < confirmed &&
          confirmed < input &&
          named.at(-1)?.mode === 'default',
        `The answer was not in default before its input: ${order}`,
      );

      assert.equal(
        session.info.permissions?.inForce,
        true,
        'The answer changed its owner out of automatic review',
      );
    }

    answering = false;
    await ordinaryWrite();

    assert.equal(
      await readFile(marker, 'utf8'),
      'MCP_WRITE\nMCP_WRITE\n',
      'Ordinary permissions did not survive the restricted answer',
    );
  } finally {
    try {
      await session?.close();
    } finally {
      await writeJson(join(directory, 'boundary-evidence.json'), {
        launches,
        inventories,
        // the frames' kinds only; an input's text stays out of the evidence
        exchange: exchange.map(({ sent, frame }) => ({
          sent,
          type: frame.type,
          subtype: frame.subtype ?? frame.request?.subtype,
          mode: frame.request?.mode ?? namedMode(frame),
        })),
        observationErrors,
        answerEvents,
        unexpectedRequest,
      });
    }
  }
}
