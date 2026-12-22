import { existsSync, readFileSync } from 'node:fs';
import process from 'node:process';

/**
 * `permissions.json` in the fixture's directory scripts the permission exchange: `mute` lists discovery methods left
 * unanswered, `profiles` and `requirements` replace the discovery replies, `refuse` rejects an open that carries
 * overrides, `mismatch` replaces settings an open with overrides reports, and `updated` follows that open's reply
 * with a settings notification in the same write.
 */
const script = () =>
  existsSync('permissions.json')
    ? JSON.parse(readFileSync('permissions.json', 'utf8'))
    : {};

const overrides = (params) => params?.approvalsReviewer !== undefined;
/** the config the latest thread was opened with. */
let opened = {};

/**
 * answers the reads Witch makes before it opens a thread, and refuses a scripted open; true once it handled `request`.
 * like Codex, it refuses to list MCP servers for a thread whose config defines profiles and names no default, unless a
 * legacy sandbox mode is configured.
 */
export function discovery(request, configuration, reply, reject) {
  const { mute = [], profiles, requirements, refuse } = script();
  const { method, params } = request;

  if (
    method === 'mcpServerStatus/list' &&
    opened.permissions &&
    !opened.default_permissions &&
    !configuration().default_permissions &&
    !configuration().sandbox_mode &&
    !process.argv.some((argument) => argument.startsWith('sandbox_mode='))
  ) {
    reject(
      -32603,
      'failed to reload config: config defines `[permissions]` profiles but does not set `default_permissions`',
    );

    return true;
  }

  if (/^thread\/(start|resume|fork)$/.test(method)) {
    opened = params.config ?? {};

    if (method === 'thread/fork' || !refuse || !overrides(params)) return false;

    reject(-32600, 'permission overrides refused');

    return true;
  }

  if (
    method !== 'config/read' &&
    method !== 'permissionProfile/list' &&
    method !== 'configRequirements/read'
  )
    return false;

  if (mute.includes(method)) return true;

  if (method === 'config/read') reply({ config: configuration(), origins: {} });
  else if (method === 'permissionProfile/list')
    reply({
      data: profiles ?? [
        { id: ':read-only', allowed: true },
        { id: ':workspace', allowed: true },
      ],
    });
  else reply({ requirements: requirements ?? null });

  return true;
}

/** replies to an open as Codex does: a thread opened with overrides reports them, and one without keeps `result`. */
export function replyOpened(request, result) {
  const { mismatch, roots = [], updated } = script();

  const settings = overrides(request.params)
    ? {
        approvalPolicy: request.params.approvalPolicy,
        approvalsReviewer: request.params.approvalsReviewer,
        activePermissionProfile: { id: request.params.permissions },
        sandbox: { type: 'workspaceWrite', writableRoots: roots },
        ...mismatch,
      }
    : {};

  const lines = [{ id: request.id, result: { ...result, ...settings } }];

  if (updated && overrides(request.params))
    lines.push({
      method: 'thread/settings/updated',
      params: {
        threadId: result.thread.id,
        threadSettings: {
          model: result.model,
          effort: result.reasoningEffort,
          ...settings,
          ...updated,
        },
      },
    });

  process.stdout.write(
    lines.map((line) => `${JSON.stringify(line)}\n`).join(''),
  );
}
