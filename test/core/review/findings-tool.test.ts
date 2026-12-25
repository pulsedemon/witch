import assert from 'node:assert/strict';
import { request as httpRequest } from 'node:http';
import { test } from 'vitest';
import {
  findingsDelivery,
  structuredAnswer,
  findingsCheck,
} from '../../../src/core/review/review.js';
import { startFindingsTool } from '../../../src/core/review/findings-tool.js';

const finding = {
  file: 'plan.md',
  line: 3,
  blocking: true,
  summary: 'the guard is missing',
  correction: 'add the guard',
};

async function rpc(
  tool: { url: string; authorization: string },
  message: unknown,
  authorization = tool.authorization,
) {
  const response = await fetch(tool.url, {
    method: 'POST',
    headers: { authorization, 'content-type': 'application/json' },
    body: JSON.stringify(message),
  });

  return { status: response.status, body: await response.text() };
}

const call = (id: number, args: unknown) => ({
  jsonrpc: '2.0',
  id,
  method: 'tools/call',
  params: { name: 'report_findings', arguments: args },
});

async function started(verification = false, blockers = verification ? 1 : 0) {
  const tool = await startFindingsTool(
    verification,
    findingsCheck(['plan.md'], '/w/repo', verification ? blockers : undefined),
  );

  return Object.assign(tool, { [Symbol.asyncDispose]: () => tool.close() });
}

test('the tool answers initialize and lists one read-only tool with the discovery input schema', async () => {
  await using tool = await started();

  const initialized = await rpc(tool, {
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2025-06-18' },
  });

  assert.equal(
    JSON.parse(initialized.body).result.protocolVersion,
    '2025-06-18',
  );

  const listed = JSON.parse(
    (await rpc(tool, { jsonrpc: '2.0', id: 2, method: 'tools/list' })).body,
  ).result.tools;

  assert.equal(listed.length, 1);
  assert.equal(listed[0].name, 'report_findings');
  assert.equal(listed[0].annotations.readOnlyHint, true);
  assert.deepEqual(Object.keys(listed[0].inputSchema.properties), ['findings']);
});

test('a verification tool also takes verdicts', async () => {
  await using tool = await started(true);

  const listed = JSON.parse(
    (await rpc(tool, { jsonrpc: '2.0', id: 1, method: 'tools/list' })).body,
  ).result.tools;

  assert.deepEqual(Object.keys(listed[0].inputSchema.properties).sort(), [
    'findings',
    'verdicts',
  ]);
});

test('a request without the run token gets 401 and a notification gets 202', async () => {
  await using tool = await started();
  const list = { jsonrpc: '2.0', id: 1, method: 'tools/list' };
  assert.equal((await rpc(tool, list, 'Bearer wrong')).status, 401);
  assert.equal((await rpc(tool, list, '')).status, 401);

  assert.equal(
    (
      await rpc(tool, {
        jsonrpc: '2.0',
        method: 'notifications/initialized',
      })
    ).status,
    202,
  );
});

test('an accepted call answers with a receipt, and take returns its fenced answer and that receipt once', async () => {
  await using tool = await started();
  const args = { findings: [finding] };
  const reply = JSON.parse((await rpc(tool, call(1, args))).body).result;
  assert.equal(reply.isError, undefined);
  assert.match(reply.content[0].text, /^Recorded\./);
  const taken = tool.take();

  assert.deepEqual(taken, [
    {
      answer: structuredAnswer(JSON.stringify(args)),
      receipt: reply.content[0].text,
    },
  ]);

  assert.deepEqual(tool.take(), []);
});

test('a rejected call reports the reason and records nothing, and a later valid call is the one taken', async () => {
  await using tool = await started();
  const wrongFile = { findings: [{ ...finding, file: 'other.md' }] };
  const rejected = JSON.parse((await rpc(tool, call(1, wrongFile))).body);
  assert.equal(rejected.result.isError, true);
  assert.match(rejected.result.content[0].text, /other\.md/);
  assert.deepEqual(tool.take(), []);
  const args = { findings: [finding] };
  await rpc(tool, call(2, args));

  assert.deepEqual(
    tool.take().at(-1)?.answer,
    structuredAnswer(JSON.stringify(args)),
  );
});

test('every accepted call is held, oldest first, and an identical resubmission gets its own receipt', async () => {
  await using tool = await started();
  const first = { findings: [finding] };
  const second = { findings: [{ ...finding, line: 4 }] };
  const replies: string[] = [];

  for (const [id, args] of [first, second, first].entries())
    replies.push(
      JSON.parse((await rpc(tool, call(id, args))).body).result.content[0].text,
    );

  assert.equal(new Set(replies).size, 3);

  assert.deepEqual(
    tool.take().map(({ answer, receipt }) => [answer, receipt]),
    [first, second, first].map((args, i) => [
      structuredAnswer(JSON.stringify(args)),
      replies[i],
    ]),
  );
});

const raw = (tool: { url: string; authorization: string }, body: string) =>
  fetch(tool.url, {
    method: 'POST',
    headers: {
      authorization: tool.authorization,
      'content-type': 'application/json',
    },
    body,
  });

test('arguments nested too deep to serialize get an error result and leave the tool running', async () => {
  await using tool = await started();
  const deep = '['.repeat(10_000) + ']'.repeat(10_000);

  const reply = JSON.parse(
    await (
      await raw(
        tool,
        `{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"report_findings","arguments":{"findings":${deep}}}}`,
      )
    ).text(),
  ).result;

  assert.equal(reply.isError, true);
  assert.deepEqual(tool.take(), []);
  const args = { findings: [finding] };
  await rpc(tool, call(2, args));

  assert.deepEqual(
    tool.take().at(-1)?.answer,
    structuredAnswer(JSON.stringify(args)),
  );
});

/** the status a request earns from its headers alone, which declare a body the client never sends. */
const refusal = (
  tool: { url: string; authorization: string },
  authorization: string,
  length: number,
) =>
  new Promise<number>((resolve, reject) => {
    const request = httpRequest(
      tool.url,
      {
        method: 'POST',
        headers: { authorization, 'content-length': String(length) },
      },
      (response) => {
        request.destroy();
        resolve(response.statusCode!);
      },
    );

    request.on('error', reject).flushHeaders();
  });

test('a request is refused on its headers, before any body is read, when it lacks the token or declares a body over the limit', async () => {
  await using tool = await started();
  assert.equal(await refusal(tool, 'Bearer wrong', 1_100_000), 401);
  assert.equal(await refusal(tool, tool.authorization, 1_100_000), 413);
  const args = { findings: [finding] };
  await rpc(tool, call(1, args));

  assert.deepEqual(
    tool.take().at(-1)?.answer,
    structuredAnswer(JSON.stringify(args)),
  );
});

test('the delivery sentence names the tool and the fenced fallback', () => {
  assert.match(findingsDelivery, /report_findings tool/);

  assert.match(
    findingsDelivery,
    /call gets no acknowledgement.*fenced json block/,
  );
});
