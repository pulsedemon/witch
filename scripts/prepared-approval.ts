import { shellScript } from '../src/agents/tool-title.js';
import type { UserRequest } from '../src/agents/types.js';
import { quote } from '../src/shell.js';

/**
 * whether `request` asks to run exactly `command` in `project`, from the native parameters its detail carries: Claude's
 * Bash input, which may reach the project with a leading `cd`, or Codex's command approval, which names its directory.
 */
export function preparedApproval(
  request: Pick<UserRequest, 'kind' | 'title' | 'detail'>,
  source: 'claude' | 'codex',
  project: string,
  command: string,
): boolean {
  if (request.kind !== 'approval') return false;

  const { command: asked, cwd } = JSON.parse(request.detail) as {
    command?: unknown;
    cwd?: unknown;
  };

  if (typeof asked !== 'string') return false;

  if (source === 'claude' ? request.title !== 'Bash' : cwd !== project)
    return false;

  const script = (shellScript(asked) ?? asked).trim();

  // unquoted or in double quotes, only a path of these characters is the same literal path with no expansion
  const spellings = /^[\w@%+=:,./-]+$/.test(project)
    ? [project, quote(project), `"${project}"`]
    : [quote(project)];

  return [
    '',
    ...(source === 'claude' ? spellings.map((to) => `cd ${to} && `) : []),
  ].some((cd) => script === cd + command.trim());
}
