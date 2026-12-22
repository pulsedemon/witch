import { spawn } from 'node:child_process';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { lstat, mkdir, symlink } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { ClaudeAdapter } from '../claude/adapter.js';
import { CodexAdapter } from '../codex/adapter.js';
import { nativeLaunch } from '../native-launch.js';
import type { NativeRuntime } from './artifact.js';
import type { AgentAdapter, AgentEvent, SessionOptions } from '../types.js';
import { unlessGone } from '../../persistence/json.js';
import { withoutModelPins } from '../claude/side.js';

const codexHome = () => process.env.CODEX_HOME ?? join(homedir(), '.codex');

export type VerificationLaunch = (
  command: string,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  signal?: AbortSignal,
) => ChildProcessWithoutNullStreams;

// by its real path, as the app launches it: Codex started through its package's `..` path fails every turn
const launch: VerificationLaunch = (command, args, cwd, env, signal) =>
  nativeLaunch(command, (resolved) =>
    spawn(resolved, args, { cwd, env, signal, stdio: 'pipe' }),
  );

export function sessionOptions(
  executable: string,
  cwd: string,
  model: string,
  signal: AbortSignal,
  onEvent: (event: AgentEvent) => void,
): SessionOptions {
  return {
    executable,
    cwd,
    model,
    effort: 'low',
    memoryDirectories: [],
    signal,
    onEvent,
    onProcess: async () => {},
  };
}

/** the isolated native home a verification profile gives its runtime. */
export function verificationHome(directory: string): string {
  return join(directory, 'config');
}

/** credentials stay in the native store; only synthetic sessions and settings live in this directory. */
export async function verificationAdapter(
  runtime: NativeRuntime,
  directory: string,
  {
    start = launch,
    mcp,
    ordinarySettings = false,
    allow = [],
    sandbox = 'read-only',
  }: {
    start?: VerificationLaunch;
    mcp?: { command: string; args: string[] };
    ordinarySettings?: boolean;
    /** Claude permission rules; flag settings apply where untrusted project settings are ignored. */
    allow?: readonly string[];
    /**
     * Codex only. a configured read-only sandbox keeps automatic review off, so a session that may take it launches
     * with the workspace profile as its default, or with `native`, which configures neither.
     */
    sandbox?: 'read-only' | 'workspace' | 'native';
  } = {},
): Promise<AgentAdapter> {
  const config = verificationHome(directory);
  const temporary = join(directory, 'tmp');
  await mkdir(config, { recursive: true, mode: 0o700 });
  await mkdir(temporary, { recursive: true, mode: 0o700 });

  if (runtime === 'codex') {
    const auth = join(config, 'auth.json');

    if ((await unlessGone(lstat(auth))) === undefined)
      await symlink(join(codexHome(), 'auth.json'), auth);
  }

  const controls = {
    TMPDIR: temporary,
    CLAUDE_CODE_TMPDIR: temporary,
    CLAUDE_CONFIG_DIR: config,
    CLAUDE_SECURESTORAGE_CONFIG_DIR: '',
    CODEX_HOME: config,
    DISABLE_AUTOUPDATER: '1',
    DISABLE_TELEMETRY: '1',
    DISABLE_ERROR_REPORTING: '1',
  };

  const env = { ...process.env, ...controls };

  const recorded: VerificationLaunch = (
    command,
    args,
    cwd,
    environment,
    signal,
  ) => {
    appendFileSync(
      join(directory, 'launches.jsonl'),
      `${JSON.stringify({ command, args, cwd, controls })}\n`,
      { mode: 0o600 },
    );

    return start(command, args, cwd, withoutModelPins(environment), signal);
  };

  return runtime === 'codex'
    ? new CodexAdapter(
        (executable, cwd, signal) =>
          recorded(
            executable,
            [
              'app-server',
              '--stdio',
              '-c',
              'approval_policy="on-request"',
              '-c',
              'approvals_reviewer="user"',
              ...(sandbox === 'read-only'
                ? ['-c', 'sandbox_mode="read-only"']
                : sandbox === 'workspace'
                  ? ['-c', 'default_permissions=":workspace"']
                  : []),
              '-c',
              'features.apps=false',
              '-c',
              'features.plugins=false',
              '-c',
              'features.skill_mcp_dependency_install=false',
              '-c',
              'features.hooks=false',
              '-c',
              'notify=[]',
              '-c',
              'mcp_servers={}',
              ...(mcp
                ? [
                    '-c',
                    `mcp_servers.native_probe.command=${JSON.stringify(mcp.command)}`,
                    '-c',
                    `mcp_servers.native_probe.args=${JSON.stringify(mcp.args)}`,
                  ]
                : []),
            ],
            cwd,
            env,
            signal,
          ),
        async () => ({ models: [] }),
      )
    : new ClaudeAdapter((options) =>
        recorded(
          options.command,
          [
            ...options.args.filter(
              (argument) =>
                ordinarySettings || !argument.startsWith('--setting-sources='),
            ),
            ...(mcp && !options.args.includes('--strict-mcp-config')
              ? [
                  '--mcp-config',
                  JSON.stringify({ mcpServers: { native_probe: mcp } }),
                ]
              : []),
            ...(!ordinarySettings ? ['--setting-sources=project'] : []),
            '--strict-mcp-config',
            '--permission-mode=default',
            '--settings',
            JSON.stringify({
              disableAllHooks: true,
              ...(allow.length ? { permissions: { allow } } : {}),
            }),
          ],
          options.cwd!,
          { ...env, ...options.env, ...controls },
          options.signal,
        ),
      );
}
