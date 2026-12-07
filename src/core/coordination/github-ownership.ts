import { z } from 'zod';
import { errorMessage } from '../../errors.js';
import { githubLogin, githubRequest } from './github-request.js';

export const ownershipSchema = z.object({
  standing: z.enum(['owned', 'member', 'outside', 'unconfirmed']),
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
});

/** whether the signed-in GitHub user owns `repository` or belongs to its organization; a failed or late read is `unconfirmed`. */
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
    const { fork, owner } = repositorySchema.parse(
      JSON.parse(
        await request(
          `repos/${repository}`,
          '--jq',
          '{fork: .fork, owner: .owner.login}',
        ),
      ),
    );

    // a fork's bugs belong upstream
    if (fork) return { standing: 'outside' };

    const same = (login: string) => login.toLowerCase() === owner.toLowerCase();

    if (same(await githubLogin(request))) return { standing: 'owned' };

    const organizations = await request(
      'user/memberships/orgs?state=active',
      '--paginate',
      '--jq',
      '.[].organization.login',
    );

    return {
      standing: organizations.split('\n').some(same) ? 'member' : 'outside',
    };
  } catch (error) {
    return { standing: 'unconfirmed', reason: errorMessage(error) };
  }
};
