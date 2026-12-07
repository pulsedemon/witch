import { z } from 'zod';
import { errorMessage, failureText } from '../../errors.js';
import { githubReference } from './coordination-state.js';
import { replyMargin } from '../../persistence/control.js';
import { githubLogin, githubRequest } from './github-request.js';
import type { TaskClaim } from './coordination-state.js';

/** resolves the references GitHub confirmed and any failure so the caller can warn while retaining ownership. */
export async function assignGitHubTask(
  references: string[],
  cwd: string,
  deadline: number,
): Promise<{ assigned: string[]; failure?: string }> {
  const issues = references.flatMap((reference) => {
    const issue = githubReference(reference);

    return issue
      ? [
          {
            reference,
            endpoint: `repos/${issue.repository}/issues/${issue.number}/assignees`,
          },
        ]
      : [];
  });

  if (!issues.length) return { assigned: [] };

  const request = githubRequest(
    cwd,
    deadline,
    'GitHub assignment deadline expired.',
  );

  let login: string;

  try {
    login = await githubLogin(request);
  } catch (error) {
    return { assigned: [], failure: failureText(error) };
  }

  const assigned: string[] = [];
  const failures: string[] = [];

  for (const { reference, endpoint } of issues) {
    try {
      const assignees = z
        .array(z.string())
        .parse(
          JSON.parse(
            await request(
              endpoint,
              '--method',
              'POST',
              '-f',
              `assignees[]=${login}`,
              '--jq',
              '[.assignees[].login]',
            ),
          ),
        );

      // GitHub can ignore an assignee without failing the request.
      if (
        !assignees.some(
          (assignee) => assignee.toLowerCase() === login.toLowerCase(),
        )
      )
        throw new Error(`GitHub did not confirm assignment to ${login}.`);

      assigned.push(reference);
    } catch (error) {
      failures.push(`${endpoint}: ${failureText(error)}`);
    }
  }

  return failures.length
    ? { assigned, failure: failures.join('\n') }
    : { assigned };
}

/** assignment failure leaves the local claim intact, including when saving the receipt fails. */
export async function recordTaskAssignment(
  claim: TaskClaim,
  cwd: string,
  deadline: number,
  assign: typeof assignGitHubTask,
  record: (
    id: string,
    references: string[],
    deadline: number,
  ) => Promise<TaskClaim | undefined>,
): Promise<{ claim: TaskClaim; warning?: string }> {
  const { assigned, failure } = await assign(
    claim.references.filter(
      (reference) => !claim.assigned?.includes(reference),
    ),
    cwd,
    deadline - replyMargin,
  );

  let recorded = claim;

  const warnings = failure
    ? [
        `GitHub assignment failed. The local claim is retained; repeat --claim to retry. ${failure}`,
      ]
    : [];

  if (assigned.length) {
    try {
      recorded = (await record(claim.id, assigned, deadline - 1000)) ?? claim;
    } catch (error) {
      warnings.push(
        `GitHub assignment succeeded, but its local receipt could not be saved. Repeat --claim to retry. ${errorMessage(error)}`,
      );
    }
  }

  return {
    claim: recorded,
    ...(warnings.length ? { warning: warnings.join('\n') } : {}),
  };
}
