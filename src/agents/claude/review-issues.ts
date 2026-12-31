import { execFile } from 'node:child_process';
import { createSdkMcpServer, tool } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';

const repository = { owner: z.string().min(1), name: z.string().min(1) };
const numbered = { ...repository, number: z.number().int().positive() };
const body = z.string().max(65_536);
const cursor = z.string().optional();

const fields = `
  issueType { name }
  issueFieldValues(first: 100) {
    nodes {
      ... on IssueFieldValueCommon { field { ... on IssueFieldCommon { name } } }
      ... on IssueFieldSingleSelectValue { name }
      ... on IssueFieldMultiSelectValue { options { id name } }
      ... on IssueFieldTextValue { text: value }
      ... on IssueFieldDateValue { date: value }
      ... on IssueFieldNumberValue { number: value }
    }
  }
`;

const issue = 'id number title state url';

const input = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('search'),
    ...repository,
    terms: z.string(),
    cursor,
  }),
  z.object({
    action: z.literal('metadata'),
    ...repository,
    typeCursor: cursor,
    fieldCursor: cursor,
  }),
  z.object({ action: z.literal('read'), ...numbered, commentCursor: cursor }),
  z.object({
    action: z.literal('create'),
    ...repository,
    title: z.string().min(1).max(256),
    body,
    issueTypeId: z.string().optional(),
    issueFields: z
      .array(
        z.object({
          fieldId: z.string(),
          singleSelectOptionId: z.string().optional(),
          multiSelectOptionIds: z.array(z.string()).optional(),
          textValue: z.string().optional(),
          numberValue: z.number().optional(),
          dateValue: z.string().optional(),
        }),
      )
      .optional(),
  }),
  z.object({ action: z.literal('comment'), ...numbered, body }),
  z.object({ action: z.literal('reopen'), ...numbered }),
]);

const response = z.object({
  data: z.record(z.string(), z.unknown()).nullish(),
  errors: z.array(z.object({ message: z.string() })).optional(),
});

const ids = z.object({
  repository: z
    .object({
      id: z.string().min(1),
      issue: z.object({ id: z.string().min(1) }).nullish(),
    })
    .nullable(),
});

function lookupId(
  result: z.infer<typeof response>,
  kind: 'repository' | 'issue',
) {
  const parsed = ids.safeParse(result.data);
  const repository = parsed.data?.repository;
  const id = kind === 'repository' ? repository?.id : repository?.issue?.id;

  if (id) return id;

  if (result.errors?.length)
    throw new Error(result.errors.map(({ message }) => message).join('\n'));

  if (!parsed.success) throw parsed.error;

  throw new Error(`GitHub returned no matching ${kind}.`);
}

const withUrl = z.object({
  url: z.url({ protocol: /^https$/, hostname: /^github\.com$/ }),
});

const receipt = {
  create: z.object({ createIssue: z.object({ issue: withUrl }) }),
  comment: z.object({
    addComment: z.object({ commentEdge: z.object({ node: withUrl }) }),
  }),
  reopen: z.object({ reopenIssue: z.object({ issue: withUrl }) }),
};

const readIssue = z.object({ repository: z.object({ issue: withUrl }) });

async function graphql(query: string, variables: object, signal: AbortSignal) {
  signal.throwIfAborted();

  const result = await new Promise<string>((resolve, reject) => {
    const child = execFile(
      'gh',
      ['api', 'graphql', '--hostname', 'github.com', '--input', '-'],
      {
        cwd: '/',
        signal,
        timeout: 20_000,
        maxBuffer: 4 * 1024 * 1024,
        killSignal: 'SIGKILL',
        env: {
          ...process.env,
          GH_DEBUG: '',
          GH_PROMPT_DISABLED: '1',
          GIT_TERMINAL_PROMPT: '0',
        },
      },
      (error, stdout, stderr) => {
        if (error?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER')
          reject(
            new Error('GitHub CLI output exceeded the response size limit.'),
          );
        else if (stdout) resolve(stdout);
        else if (error?.code === 4)
          reject(
            new Error(
              'GitHub CLI authentication is required. Sign in with gh auth login.',
            ),
          );
        else {
          // stderr can include credentials from a proxy URL.
          const status = /\bHTTP ([45]\d{2})\b/.exec(stderr)?.[1];
          const detail = status ? `HTTP ${status}` : error?.code;

          reject(
            new Error(
              detail
                ? `GitHub CLI failed (${detail}).`
                : 'GitHub CLI returned no response.',
            ),
          );
        }
      },
    );

    child.stdin!.on('error', () => {});
    child.stdin!.end(JSON.stringify({ query, variables }));
  });

  return response.parse(JSON.parse(result));
}

const outside =
  'This tool works only during a prompt answered while /review runs. Use gh outside that review prompt.';

const page = 'pageInfo { hasNextPage endCursor }';

export function reviewIssues(
  active: () => () => boolean,
  session: AbortSignal,
) {
  return createSdkMcpServer({
    name: 'witch_review_issues',
    tools: [
      tool(
        'issue',
        'Search, read, file, comment on or reopen GitHub.com issues during a prompt answered while /review runs. Use gh in ordinary turns.',
        { request: input },
        async ({ request }, extra) => {
          const allowed = active();
          const call = (extra as { signal?: AbortSignal }).signal;
          const signal = call ? AbortSignal.any([session, call]) : session;
          let writing = false;

          const run = (query: string, variables: object, mutation = false) => {
            if (!allowed()) throw new Error(outside);

            writing = mutation;

            return graphql(query, variables, signal);
          };

          try {
            const { owner, name } = request;
            const repo = { owner, name };
            let result;

            switch (request.action) {
              case 'search': {
                if (!/^[\w.-]+$/.test(owner) || !/^[\w.-]+$/.test(name))
                  throw new Error(
                    'Supply an explicit GitHub repository owner and name.',
                  );

                const slug = `${owner}/${name}`;

                result = await run(
                  `query($query: String!, $cursor: String) {
                  search(type: ISSUE, query: $query, first: 25, after: $cursor) {
                    ${page}
                    nodes { ... on Issue { ${issue} repository { nameWithOwner } } }
                  }
                }`,
                  {
                    query: `repo:${slug} is:issue ${request.terms}`,
                    cursor: request.cursor,
                  },
                );

                const search = result.data?.search as
                  | { nodes?: { repository?: { nameWithOwner: string } }[] }
                  | undefined;

                if (search?.nodes)
                  search.nodes = search.nodes.filter(
                    (hit) =>
                      hit?.repository?.nameWithOwner.toLowerCase() ===
                      slug.toLowerCase(),
                  );

                break;
              }

              case 'metadata':
                result = await run(
                  `query($owner: String!, $name: String!, $typeCursor: String, $fieldCursor: String) {
                  repository(owner: $owner, name: $name) {
                    id
                    issueTypes(first: 100, after: $typeCursor) { ${page} nodes { id name } }
                    issueFields(first: 100, after: $fieldCursor) {
                      ${page}
                      nodes {
                        ... on Node { id }
                        ... on IssueFieldCommon { name dataType }
                        ... on IssueFieldSingleSelect { options { id name } }
                        ... on IssueFieldMultiSelect { options { id name } }
                      }
                    }
                  }
                }`,
                  {
                    ...repo,
                    typeCursor: request.typeCursor,
                    fieldCursor: request.fieldCursor,
                  },
                );

                break;

              case 'read':
                result = await run(
                  `query($owner: String!, $name: String!, $number: Int!, $commentCursor: String) {
                  repository(owner: $owner, name: $name) {
                    issue(number: $number) {
                      ${issue} body ${fields}
                      comments(first: 5, after: $commentCursor) { ${page} nodes { author { login } body url } }
                    }
                  }
                }`,
                  {
                    ...repo,
                    number: request.number,
                    commentCursor: request.commentCursor,
                  },
                );

                break;

              case 'create': {
                const lookup = await run(
                  'query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { id } }',
                  repo,
                );

                const repositoryId = lookupId(lookup, 'repository');
                const { title, body, issueTypeId, issueFields } = request;

                result = await run(
                  `mutation($input: CreateIssueInput!) { createIssue(input: $input) { issue { ${issue} ${fields} } } }`,
                  {
                    input: {
                      repositoryId,
                      title,
                      body,
                      issueTypeId,
                      issueFields,
                    },
                  },
                  true,
                );

                break;
              }

              case 'comment':

              case 'reopen': {
                const found = await run(
                  'query($owner: String!, $name: String!, $number: Int!) { repository(owner: $owner, name: $name) { id issue(number: $number) { id } } }',
                  { ...repo, number: request.number },
                );

                const id = lookupId(found, 'issue');

                result =
                  request.action === 'comment'
                    ? await run(
                        'mutation($id: ID!, $body: String!) { addComment(input: { subjectId: $id, body: $body }) { commentEdge { node { url } } } }',
                        { id, body: request.body },
                        true,
                      )
                    : await run(
                        'mutation($id: ID!) { reopenIssue(input: { issueId: $id }) { issue { url state } } }',
                        { id },
                        true,
                      );

                break;
              }
            }

            const action = request.action;

            const expected =
              action === 'read'
                ? readIssue
                : action === 'create' ||
                    action === 'comment' ||
                    action === 'reopen'
                  ? receipt[action]
                  : undefined;

            const isError = expected
              ? !expected.safeParse(result.data).success
              : !Object.values(result.data ?? {}).some(
                  (value) => value != null,
                );

            return {
              content: [
                {
                  type: 'text' as const,
                  text: JSON.stringify(
                    writing && isError
                      ? {
                          ...result,
                          note: 'Search for the result before retrying the write.',
                        }
                      : result,
                  ),
                },
              ],
              isError,
            };
          } catch (error) {
            const message =
              error instanceof z.ZodError || error instanceof SyntaxError
                ? 'GitHub returned an unexpected response.'
                : error instanceof Error
                  ? error.message
                  : 'GitHub issue request failed.';

            return {
              content: [
                {
                  type: 'text' as const,
                  text: writing
                    ? `${message} Search for the result before retrying the write.`
                    : message,
                },
              ],
              isError: true,
            };
          }
        },
      ),
    ],
  });
}
