import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

export const execute = promisify(execFile);

export function configureGitEnvironment() {
  // a developer's `url.<base>.insteadOf` can rewrite the origin URLs these tests compare
  process.env.GIT_CONFIG_GLOBAL = '/dev/null';
  process.env.GIT_CONFIG_NOSYSTEM = '1';
  // a developer's own ssh command or variant would replace the ssh tests' stand-in and config
  delete process.env.GIT_SSH;
  delete process.env.GIT_SSH_COMMAND;
  delete process.env.GIT_SSH_VARIANT;
}
