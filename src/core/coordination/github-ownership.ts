import { z } from 'zod';
import { failureText } from '../../errors.js';
import { githubLogin, githubRequest } from './github-request.js';

export const ownershipSchema = z.object({
  standing: z.enum(['owned', 'member', 'outside', 'unconfirmed']),
  private: z.boolean().optional(),
  reason: z.string().optional(),
});

export type Ownership = z.infer<typeof ownershipSchema>;

export type ReadOwnership = (
  repository: string,
  cwd: string,
  deadline: number,
) => Promise<Ownership>;

const repositorySchema = z.object({
  fork: z.boolean(),
  owner: z.string().min(1),
  private: z.boolean(),
});

/** whether the signed-in GitHub user owns `repository` or belongs to its organization, and for those whether it is private; a failed or late read is `unconfirmed`. */
export const readGitHubOwnership: ReadOwnership = async (
  repository,
  cwd,
  deadline,
) => {
  const request = githubRequest(
    cwd,
    deadline,
    'GitHub ownership deadline expired.',
  );

  try {
    const found = repositorySchema.parse(
      JSON.parse(
        await request(
          `repos/${repository}`,
          '--jq',
          '{fork: .fork, owner: .owner.login, private: .private}',
        ),
      ),
    );

    // a fork's bugs belong upstream
    if (found.fork) return { standing: 'outside' };

    const same = (login: string) =>
      login.toLowerCase() === found.owner.toLowerCase();

    if (same(await githubLogin(request)))
      return { standing: 'owned', private: found.private };

    const organizations = await request(
      'user/memberships/orgs?state=active',
      '--paginate',
      '--jq',
      '.[].organization.login',
    );

    return organizations.split('\n').some(same)
      ? { standing: 'member', private: found.private }
      : { standing: 'outside' };
  } catch (error) {
    return { standing: 'unconfirmed', reason: failureText(error) };
  }
};
