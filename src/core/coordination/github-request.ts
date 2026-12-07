import { z } from 'zod';
import { runCommand } from '../repository/command.js';

export type GitHubRequest = (
  endpoint: string,
  ...args: string[]
) => Promise<string>;

/** runs `gh api` for github.com in `cwd`, reaping the command at `deadline`; an expired deadline starts none and throws `expired`. */
export function githubRequest(
  cwd: string,
  deadline: number,
  expired: string,
): GitHubRequest {
  return async (endpoint, ...args) => {
    const timeout = deadline - Date.now();

    if (timeout <= 0) throw new Error(expired);

    const { stdout } = await runCommand(
      'gh',
      ['api', '--hostname', 'github.com', endpoint, ...args],
      { cwd, timeout, killSignal: 'SIGKILL' },
    );

    return stdout;
  };
}

export async function githubLogin(request: GitHubRequest): Promise<string> {
  return z
    .string()
    .trim()
    .min(1)
    .parse(await request('user', '--jq', '.login'));
}
