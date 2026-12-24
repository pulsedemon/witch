import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { z } from 'zod';
import { findingsInputSchema, structuredAnswer } from './review.js';

export const findingsToolName = 'report_findings';

const request = z.object({
  id: z.union([z.string(), z.number()]).optional(),
  method: z.string(),
  params: z.record(z.string(), z.unknown()).optional(),
});

export interface FindingsTool {
  url: string;
  /** the `Authorization` header value every request must carry. */
  authorization: string;
  /** the fenced answer and raw arguments of the last call accepted since the previous take. */
  take(): { answer: string; arguments: unknown } | undefined;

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

  let accepted: { answer: string; arguments: unknown } | undefined;

  const call = (input: unknown) => {
    const answer = structuredAnswer(JSON.stringify(input));
    const reason = check(answer);

    if (reason !== undefined)
      return { isError: true, content: [{ type: 'text', text: reason }] };

    accepted = { answer, arguments: input };

    return { content: [{ type: 'text', text: 'Recorded.' }] };
  };

  const server = createServer((req, res) => {
    let body = '';
    req.setEncoding('utf8');

    req.on('data', (chunk: string) => {
      body += chunk;
    });

    req.on('end', () => {
      if (req.headers.authorization !== authorization) {
        res.writeHead(401).end();

        return;
      }

      if (req.method !== 'POST') {
        res.writeHead(405).end();

        return;
      }

      let message: z.infer<typeof request>;

      try {
        message = request.parse(JSON.parse(body));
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
      accepted = undefined;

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
