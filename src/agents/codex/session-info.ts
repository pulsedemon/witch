import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { SessionInfo, SessionOptions } from '../types.js';

const activePermissionProfile = z.object({ id: z.string() }).nullish();

/** saved command grants keep the sandbox only while the thread denies a read; a scoped `.` entry keeps a path with glob characters literal. */
export function readOnlyProfile(
  control: string,
  denied: readonly string[] = [],
) {
  return {
    extends: ':read-only',
    filesystem: Object.fromEntries(
      [control, ...denied].map((path) => [path, { '.': 'deny' }]),
    ),
    network: { enabled: false },
  };
}

export function reviewPermissionSettings({
  reviewControlDirectory: control,
  reviewDenied: denied,
}: Pick<SessionOptions, 'reviewControlDirectory' | 'reviewDenied'>) {
  if (!control) return;

  // a fixed id would merge with a configured profile of the same name
  const permissions = `witch-read-only-review-${randomUUID()}`;

  return {
    permissions,
    approvalPolicy: 'never',
    config: {
      permissions: { [permissions]: readOnlyProfile(control, denied) },
    },
  };
}

const readOnlySession = z.object({
  approvalPolicy: z.literal('never'),
  sandbox: z.object({
    type: z.literal('readOnly'),
    networkAccess: z.literal(false),
  }),
  activePermissionProfile,
});

export function requireReadOnlySession(
  value: unknown,
  profile: string,
  holder: 'review' | 'answer',
): void {
  const result = readOnlySession.safeParse(value);

  if (!result.success)
    throw new Error(
      'Codex did not grant read-only permissions without network or approvals.',
    );

  if (result.data.activePermissionProfile?.id !== profile)
    throw new Error(
      `Codex did not confirm the required read-only ${holder} profile.`,
    );
}

const session = z.object({
  thread: z.object({ id: z.string() }),
  model: z.string(),
  approvalPolicy: z.unknown(),
  approvalsReviewer: z.string().optional(),
  reasoningEffort: z.string().nullish(),
  activePermissionProfile,
});

export function permissionProfile(value: unknown): string | undefined {
  return activePermissionProfile.parse(value)?.id;
}

const approval = session.pick({
  approvalPolicy: true,
  approvalsReviewer: true,
});

/** the approval mode as the top row shows it, from an open reply or a settings notification. */
export function permissionMode(value: unknown): string {
  const data = approval.parse(value);

  const policy =
    typeof data.approvalPolicy === 'string'
      ? data.approvalPolicy
      : JSON.stringify(data.approvalPolicy);

  return `${policy}${data.approvalsReviewer ? ` / ${data.approvalsReviewer}` : ''}`;
}

export function sessionInfo(value: unknown, current: SessionInfo): SessionInfo {
  const data = session.parse(value);

  return {
    ...current,
    id: data.thread.id,
    model: data.model,
    nativeEffort: data.reasoningEffort ?? undefined,
    permissionMode: permissionMode(data),
    permissionProfile: data.activePermissionProfile?.id,
  };
}

export const tokenUsage = z.object({
  tokenUsage: z.object({
    last: z.object({ totalTokens: z.number() }),
    modelContextWindow: z.number().nullable(),
  }),
});
