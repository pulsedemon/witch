import { z } from 'zod';
import type { PermissionState, SessionOptions } from '../types.js';
import { object } from './config.js';
import type { JsonRpc } from './json-rpc.js';

/** what Witch asks a thread for at every open: the workspace profile, with Codex's own reviewer answering what would ask. */
export const automaticReview = {
  permissions: ':workspace',
  approvalPolicy: 'on-request',
  approvalsReviewer: 'auto_review',
} as const;

const profiles = z.object({
  data: z.array(z.object({ id: z.string(), allowed: z.boolean() })),
});

const list = z.array(z.unknown()).nullish();

const requirements = z.object({
  requirements: z
    .object({
      allowedApprovalPolicies: list,
      allowedApprovalsReviewers: list,
      allowedPermissionProfiles: z.record(z.string(), z.boolean()).nullish(),
      allowedSandboxModes: list,
    })
    .nullable(),
});

/** discovery runs before the thread opens, so a reply that never comes must end as a reason instead of holding the connect. */
const bounded = (subject: string) => ({
  deadline: {
    milliseconds: 10_000,
    message: `Codex did not answer ${subject}.`,
    optionalReply: true,
  },
});

const named = (value: unknown) =>
  typeof value === 'string' ? value : 'custom';

/**
 * why Witch sends no overrides for a thread in `cwd`: the user's own configuration names another approval policy,
 * sandbox or profile, or Codex or its managed requirements don't allow what Witch would ask for. a configured
 * `approvals_reviewer` is not a reason: automatic review replaces it.
 */
export async function restrictions(
  rpc: JsonRpc,
  cwd: string,
): Promise<string[]> {
  const reasons: string[] = [];

  const [config, available, managed] = await Promise.allSettled([
    rpc
      .request(
        'config/read',
        { cwd, includeLayers: false },
        bounded('the configuration read'),
      )
      .then((value) => object.parse(object.parse(value).config)),
    rpc
      .request('permissionProfile/list', { cwd }, bounded('the profile list'))
      .then((value) => profiles.parse(value).data),
    rpc
      // the method takes no parameters, and its schema refuses an empty object
      .request(
        'configRequirements/read',
        undefined,
        bounded('the managed requirements read'),
      )
      .then((value) => requirements.parse(value).requirements),
  ]);

  if (config.status === 'rejected')
    reasons.push('Witch could not read the Codex configuration.');
  else {
    const {
      approval_policy,
      default_permissions,
      sandbox_mode,
      sandbox_workspace_write,
    } = config.value;

    if (approval_policy != null && approval_policy !== 'on-request')
      reasons.push(
        `Codex keeps its configured approval policy (${named(approval_policy)}).`,
      );

    if (sandbox_mode != null && sandbox_mode !== 'workspace-write')
      reasons.push(
        `Codex keeps its configured sandbox mode (${named(sandbox_mode)}).`,
      );

    if (
      default_permissions != null &&
      default_permissions !== automaticReview.permissions
    )
      reasons.push(
        `Codex keeps its configured permission profile (${named(default_permissions)}).`,
      );

    if (sandbox_workspace_write != null)
      reasons.push('Codex keeps its custom workspace sandbox settings.');
  }

  if (
    available.status === 'rejected' ||
    !available.value.some(
      (profile) =>
        profile.id === automaticReview.permissions && profile.allowed,
    )
  )
    reasons.push('Codex did not list :workspace as an allowed profile.');

  if (managed.status === 'rejected')
    reasons.push('Witch could not verify Codex managed requirements.');
  else if (managed.value) {
    const {
      allowedApprovalPolicies,
      allowedApprovalsReviewers,
      allowedSandboxModes,
      allowedPermissionProfiles,
    } = managed.value;

    if (
      allowedApprovalPolicies &&
      !allowedApprovalPolicies.includes(automaticReview.approvalPolicy)
    )
      reasons.push('Managed requirements forbid on-request approval.');

    if (
      allowedApprovalsReviewers &&
      !allowedApprovalsReviewers.includes(automaticReview.approvalsReviewer)
    )
      reasons.push('Managed requirements forbid the auto_review reviewer.');

    if (allowedSandboxModes && !allowedSandboxModes.includes('workspace-write'))
      reasons.push('Managed requirements forbid the workspace-write sandbox.');

    if (
      allowedPermissionProfiles &&
      !allowedPermissionProfiles[automaticReview.permissions]
    )
      reasons.push('Managed requirements do not allow the :workspace profile.');
  }

  return reasons;
}

const sandbox = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('workspaceWrite'),
    writableRoots: z.array(z.string()).default([]),
    networkAccess: z.boolean().default(false),
    excludeTmpdirEnvVar: z.boolean().default(false),
    excludeSlashTmp: z.boolean().default(false),
  }),
  z.object({
    type: z.literal('readOnly'),
    networkAccess: z.boolean().default(false),
  }),
  z.object({ type: z.literal('dangerFullAccess') }),
  z.object({
    type: z.literal('externalSandbox'),
    // `restricted` or `enabled`, read as the flag the other variants carry
    networkAccess: z
      .enum(['restricted', 'enabled'])
      .default('restricted')
      .transform((access) => access === 'enabled'),
  }),
]);

const report = z.object({
  approvalPolicy: z.union([z.string(), object]),
  approvalsReviewer: z.string(),
  activePermissionProfile: z.object({ id: z.string() }).nullish(),
  sandbox,
  /**
   * the thread's working directory, its own runtime workspace roots and its selected environments with their
   * directories, as Codex reports them; each is absent until Codex has named one.
   */
  cwd: z.string().optional(),
  workspace: z.array(z.string()).optional(),
  selected: z
    .array(
      z.object({ id: z.string(), cwd: z.string(), roots: z.array(z.string()) }),
    )
    .optional(),
});

export type Report = z.infer<typeof report>;

/** the environment id Codex gives the machine app-server runs on, where the directories Witch asks for are. */
const localEnvironment = 'local';

const environments = z
  .array(
    z.object({
      environmentId: z.string(),
      cwd: z.string(),
      runtimeWorkspaceRoots: z.array(z.string()).default([]),
    }),
  )
  .nullish();

/** an open reply lists the thread's roots and, under its thread, the environments it selected; a settings notification lists only the selection. */
const scope = z.object({
  cwd: z.string().optional(),
  runtimeWorkspaceRoots: z.array(z.string()).optional(),
  environments,
  thread: z.object({ environments }).optional(),
});

/**
 * the permission settings in an open reply or a settings notification. `previous` supplies what a notification leaves
 * out: it carries no thread roots, and may name no working directory or selection.
 */
export function reported(
  value: unknown,
  previous?: Report,
): Report | undefined {
  const data = object.parse(value);
  const named = scope.safeParse(data).data ?? {};

  // null says Codex does not expose the selection, which leaves none to show; only an omitted one keeps the last
  const selected =
    named.environments !== undefined
      ? named.environments
      : named.thread?.environments;

  return report.safeParse({
    ...data,
    sandbox: data.sandboxPolicy ?? data.sandbox,
    cwd: named.cwd ?? previous?.cwd,
    workspace: named.runtimeWorkspaceRoots ?? previous?.workspace,
    selected:
      selected === undefined
        ? previous?.selected
        : selected?.map((environment) => ({
            id: environment.environmentId,
            cwd: environment.cwd,
            roots: environment.runtimeWorkspaceRoots,
          })),
  }).data;
}

/** how the latest report differs from what Witch asked for; none means automatic review is in force. */
export function differences(actual: Report | undefined): string[] {
  if (!actual) return ['Codex did not report complete permission settings.'];

  const reasons: string[] = [];

  if (actual.approvalPolicy !== automaticReview.approvalPolicy)
    reasons.push('Codex reported a different approval policy.');

  if (actual.approvalsReviewer !== automaticReview.approvalsReviewer)
    reasons.push('Codex reported a different approvals reviewer.');

  if (actual.activePermissionProfile?.id !== automaticReview.permissions)
    reasons.push('Codex reported a different permission profile.');

  if (actual.sandbox.type !== 'workspaceWrite')
    reasons.push('Codex reported a different sandbox mode.');

  return reasons;
}

const covers = (root: string, path: string) =>
  path === root || path.startsWith(root.endsWith('/') ? root : `${root}/`);

/**
 * the directories Codex reports as writable, and those Witch asked for that the report does not cover. a requested
 * directory is never listed as writable on Witch's word: Codex may have left its workspace roots unreported. another
 * environment's directories are listed under its id and cover nothing Witch asked for, since the same path there is
 * a different directory.
 */
function writable(
  { cwd, memoryDirectories }: SessionOptions,
  actual: Report,
): { roots: string[]; unverified: string[] } | undefined {
  const { sandbox, selected = [] } = actual;

  switch (sandbox.type) {
    case 'workspaceWrite': {
      // workspace roots only fill in `:workspace_roots`, which the built-in workspace profile is known to grant;
      // under another profile they are inputs it may never use
      const granted =
        actual.activePermissionProfile?.id === automaticReview.permissions;

      const paths = ({ cwd, roots }: (typeof selected)[number]) => [
        cwd,
        ...(granted ? roots : []),
      ];

      const local = [
        ...(actual.cwd === undefined ? [] : [actual.cwd]),
        ...selected.flatMap((environment) =>
          environment.id === localEnvironment ? paths(environment) : [],
        ),
        ...(granted ? (actual.workspace ?? []) : []),
        ...(sandbox.excludeSlashTmp ? [] : ['/tmp']),
        ...sandbox.writableRoots,
      ];

      const unnamed = [
        // Codex resolves TMPDIR in its own process and reports no path, and Witch's own can name another directory
        ...(sandbox.excludeTmpdirEnvVar
          ? []
          : ["the temporary directory Codex's TMPDIR names"]),
        ...selected.flatMap((environment) =>
          environment.id === localEnvironment
            ? []
            : paths(environment).map(
                (path) => `${path} (environment ${environment.id})`,
              ),
        ),
      ];

      return {
        roots: [...new Set([...local, ...unnamed])],
        unverified: [...new Set([cwd, ...memoryDirectories])].filter(
          (path) => !local.some((root) => covers(root, path)),
        ),
      };
    }

    case 'readOnly':
      return { roots: [], unverified: [] };

    case 'dangerFullAccess':
      return { roots: ['/'], unverified: [] };
  }
}

/** the report in the page's words. what Witch can't read from it is listed, never assumed. */
export function describe(
  options: SessionOptions,
  actual: Report | undefined,
): Omit<PermissionState, 'inForce'> {
  const restrictions: string[] = [];

  const { roots, unverified = [] } =
    (actual && writable(options, actual)) ?? {};

  const reviewer =
    actual?.approvalPolicy === 'never'
      ? 'Requests that would ask are denied.'
      : actual?.approvalsReviewer === 'user'
        ? 'You review requests.'
        : actual?.approvalsReviewer === 'auto_review'
          ? 'Codex reviews requests and can approve writes outside the writable directories.'
          : undefined;

  if (!reviewer && actual)
    restrictions.push('Witch could not verify the Codex reviewer.');

  const type = actual?.sandbox.type;

  const edits =
    type === 'workspaceWrite'
      ? 'Edits in the writable directories run without asking.'
      : type === 'readOnly'
        ? 'The sandbox allows no edits. A command with a saved Codex approval can still run outside it.'
        : type === 'dangerFullAccess'
          ? 'Edits can run anywhere without asking.'
          : 'Edit access is unknown.';

  const commands =
    actual?.approvalPolicy === 'untrusted'
      ? 'Only trusted commands run without asking.'
      : !actual || !roots || typeof actual.approvalPolicy !== 'string'
        ? 'Command access is unknown.'
        : type === 'dangerFullAccess'
          ? 'Commands can run without sandbox limits.'
          : 'Commands within the sandbox run without asking.';

  if (actual && !roots)
    restrictions.push('Witch could not verify the writable directories.');

  if (unverified.length)
    restrictions.push(
      `Codex did not report these requested directories as writable: ${unverified.join(', ')}.`,
    );

  if (
    actual &&
    'networkAccess' in actual.sandbox &&
    actual.sandbox.networkAccess
  )
    restrictions.push('The native sandbox allows network access.');

  if (actual && typeof actual.approvalPolicy !== 'string')
    restrictions.push(
      'Codex uses granular approval rules that Witch cannot verify.',
    );

  return { roots, reviewer, access: [edits, commands], restrictions };
}
