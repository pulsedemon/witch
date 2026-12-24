import { randomBytes } from 'node:crypto';
import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { z } from 'zod';
import { errorMessage } from '../../errors.js';
import { findingsInputSchema, structuredAnswer } from './review.js';

export const findingsToolName = 'report_findings';
/** how the tool's answer to an accepted call begins; the whole answer is that call's receipt. */
const findingsAcknowledgement = 'Recorded.';

/** the receipt in a piece of a runtime's own record of a tool answer, if it is one. */
export function findingsReceipt(text: unknown): string | undefined {
  return typeof text === 'string' && text.startsWith(findingsAcknowledgement)
    ? text
    : undefined;
}

/** the largest request body the tool reads. */
const maxBody = 1_048_576;

const request = z.object({
  id: z.union([z.string(), z.number()]).optional(),
  method: z.string(),
  params: z.record(z.string(), z.unknown()).optional(),
});

export interface FindingsTool {
  url: string;
  /** the `Authorization` header value every request must carry. */
  authorization: string;
  /** every call accepted since the previous take, oldest first, each with the receipt the tool answered it with, since a reply can be lost after the tool recorded its call. */
  take(): { answer: string; receipt: string }[];

  close(): Promise<void>;
}

/**
 * serves `report_findings` over loopback MCP, so a reviewer can fix a rejected report in the same turn.
 * `check` returns why an answer is invalid, or undefined to accept it.
 */
export async function startFindingsTool(
  verification: boolean,
  check: (answer: string) => string | undefined,
): Promise<FindingsTool> {
  const authorization = `Bearer ${randomBytes(24).toString('base64url')}`;

  const inputSchema = z.toJSONSchema(findingsInputSchema(verification), {
    target: 'draft-7',
    io: 'input',
  });

  let accepted: { answer: string; receipt: string }[] = [];
  let count = 0;

  const failure = (text: string) => ({
    isError: true,
    content: [{ type: 'text', text }],
  });

  const call = (input: unknown) => {
    try {
      const answer = structuredAnswer(JSON.stringify(input));
      const reason = check(answer);

      if (reason !== undefined) return failure(reason);

      const receipt = `${findingsAcknowledgement} Receipt ${++count}.`;
      accepted.push({ answer, receipt });

      return { content: [{ type: 'text', text: receipt }] };
    } catch (error) {
      // arguments Node parsed can still be too deep for JSON.stringify
      return failure(
        `Witch could not read your findings: ${errorMessage(error)}`,
      );
    }
  };

  const reply = (res: ServerResponse, status: number) =>
    res.writeHead(status, { connection: 'close' }).end();

  const server = createServer((req, res) => {
    // refuse before reading a body, so a request without the token or with an oversized body buffers nothing
    if (req.headers.authorization !== authorization) {
      reply(res, 401);

      return;
    }

    if (req.method !== 'POST') {
      reply(res, 405);

      return;
    }

    if (Number(req.headers['content-length']) > maxBody) {
      reply(res, 413);

      return;
    }

    const chunks: Buffer[] = [];
    let size = 0;

    req.on('data', (chunk: Buffer) => {
      size += chunk.length;

      if (size > maxBody) {
        chunks.length = 0;
        reply(res, 413);
        req.destroy();

        return;
      }

      chunks.push(chunk);
    });

    req.on('end', () => {
      if (size > maxBody) return;

      let message: z.infer<typeof request>;

      try {
        message = request.parse(JSON.parse(Buffer.concat(chunks).toString()));
      } catch {
        res.writeHead(400).end();

        return;
      }

      const { id, method, params } = message;

      if (id === undefined) {
        res.writeHead(202).end();

        return;
      }

      let result: unknown = {};

      if (method === 'initialize')
        result = {
          protocolVersion: params?.protocolVersion ?? '2025-03-26',
          capabilities: { tools: {} },
          serverInfo: { name: 'witch', version: '1' },
        };
      else if (method === 'tools/list')
        result = {
          tools: [
            {
              name: findingsToolName,
              description:
                'Return your review findings. Call it once your review is done; if it reports an error, fix the findings and call it again.',
              annotations: { readOnlyHint: true },
              inputSchema,
            },
          ],
        };
      else if (method === 'tools/call' && params?.name === findingsToolName)
        result = call(params.arguments);

      res
        .writeHead(200, { 'content-type': 'application/json' })
        .end(JSON.stringify({ jsonrpc: '2.0', id, result }));
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });

  const { port } = server.address() as AddressInfo;

  return {
    url: `http://127.0.0.1:${port}/mcp`,
    authorization,
    take() {
      const taken = accepted;
      accepted = [];

      return taken;
    },
    close() {
      return new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    },
  };
}
