import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile, realpath, type FileHandle } from 'node:fs/promises';
import { promisify } from 'node:util';
import { hooklessRefs } from './branch-hold.js';
import { branchLogArgs, branchSpelling } from './branch-refs.js';
import { refBusy } from './checkout-git.js';
import type { Git, lockCheckout } from './checkout-git.js';
import type { registrationProof } from './registered-head.js';
import type { Run } from './repository.js';

/** the guard can outlive Witch. only its child owns config.lock, including on first setup. */
const writeTracking = String.raw`
const fs = require('node:fs');
const { createHash } = require('node:crypto');
const { spawn, execFile } = require('node:child_process');
const { createInterface } = require('node:readline');
const exec = require('node:util').promisify(execFile);
const [logical, target, digest, branch, remote, base, settings, commit, proof] = process.argv.slice(1);
const guard = proof ? JSON.parse(proof) : undefined;
const lock = target + '.lock';
const remoteKey = 'branch.' + branch + '.remote';
const mergeKey = 'branch.' + branch + '.merge';
let stopped = false;
for (const signal of ['SIGTERM', 'SIGHUP', 'SIGINT'])
  process.on(signal, () => { stopped = true; });
process.stderr.on('error', () => {});

async function config(...args) {
  if (stopped) throw new Error('stopped');
  const { stdout } = await exec('git', [...(guard?.spelling ?? []), 'config', ...args], { encoding: 'buffer' });
  return stdout.toString('latin1');
}

const bytes = value => Buffer.from(value).toString('latin1');
// a failed lookup declines. throwing would leave the write unconfirmed, though nothing was renamed
const observed = path => {
  try {
    fs.lstatSync(path);
    return true;
  } catch (error) {
    return error.code !== 'ENOENT';
  }
};
const entries = async file => (await config(
  ...(file ? ['--file', file, '--no-includes'] : ['--includes']), '--null', '--list',
)).split('\0');
const other = (list, key, expected) => {
  const prefix = bytes(key) + '\n';
  const matches = list.filter(item => item === bytes(key) || item.startsWith(prefix));
  if (expected === undefined ? matches.length !== 0 :
      matches.length !== 1 || matches[0] !== prefix + bytes(expected)) return;
  return list.filter(item => !matches.includes(item));
};
function unchanged(list) {
  return other(list, remoteKey, base ? remote : undefined) &&
    other(list, mergeKey, base || undefined);
}

async function stillPublished() {
  const local = 'refs/heads/' + branch;
  const tracking = 'refs/remotes/' + remote + '/' + branch;
  const { stdout } = await exec('git', [
    ...(guard?.spelling ?? []),
    'for-each-ref', '--sort=refname', '--format=%(HEAD)%(refname)%00%(objectname)%00%(symref)', local, tracking,
  ]);
  // a pattern also lists refs below the name, so only the rows for these two refs count
  const rows = new Map(stdout.split('\n').map(row => [row.slice(1).split('\0')[0], row]));
  const direct = '\0' + commit + '\0';
  const next = rows.get(tracking);
  if (rows.get(local) !== '*' + local + direct) return false;
  if (next !== undefined) return next === ' ' + tracking + direct;
  if (!guard) return false;
  try {
    await exec('git', [...guard.spelling, 'show-ref', '--exists', tracking],
      { env: { ...process.env, LC_ALL: 'C' } });
    return false;
  } catch (error) {
    if (error.code === 2 || (error.code === 1 &&
        /(?:^|\n)error: failed to look up reference: (?:Not a directory|Is a directory)\n?$/.test(error.stderr)))
      return true;
    throw error;
  }
}

async function sameLog() {
  if (!guard) return true;
  const { stdout } = await exec('git', guard.log);
  return createHash('sha256').update(stdout.replace(/\n$/, '')).digest('hex') === guard.reflog;
}

// this child keeps the ref locked even when the guarded worker's caller closes.
async function withHead() {
  if (!guard) return { failure: await update(() => true), confirmed: true };
  const child = spawn('git', [...guard.hooks, ...guard.spelling, 'update-ref', '--stdin'], {
    env: { ...process.env, LC_ALL: 'C' },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let diagnostic = '';
  child.stderr.on('data', chunk => { diagnostic = (diagnostic + chunk).slice(-65536); });
  const exited = new Promise(resolve => {
    child.once('error', error => resolve({ error }));
    child.once('close', code => resolve({ code }));
  });
  const lines = createInterface({ input: child.stdout });
  const alive = () => child.exitCode === null && child.signalCode === null && !child.stdin.destroyed;
  child.stdin.on('error', () => {});
  let prepared = false;
  let released = false;
  let failure;
  try {
    child.stdin.write('start\noption no-deref\nverify refs/heads/' + branch + ' ' + commit + '\nprepare\n');
    for await (const line of lines) {
      if (line === 'prepare: ok') {
        prepared = true;
        if (!stopped && alive()) failure = await update(alive);
        if (alive()) child.stdin.end('abort\n');
      } else if (prepared && line === 'abort: ok') released = true;
    }
    const result = await exited;
    if (prepared) return { failure, confirmed: released && result.code === 0 };
    throw Object.assign(new Error('Could not hold the branch ref'), {
      held: [result.code ?? 'none', diagnostic],
    });
  } finally {
    lines.close();
    if (alive()) child.stdin.end('abort\n');
    await exited;
  }
}

// only a previously published proof can reach the archive. config.lock serializes rotations.
function archive({ file, digest, archived }) {
  let previous;
  try {
    const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    try {
      if (!fs.fstatSync(fd).isFile()) throw new Error('Invalid history file');
      previous = fs.readFileSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const hash = previous && createHash('sha256').update(previous).digest('hex');
  if (hash !== digest) return false;
  if (archived) return true;

  const temp = file + '.' + require('node:crypto').randomUUID();
  const fd = fs.openSync(temp, 'wx', 0o600);
  try {
    try {
      if (previous) fs.writeFileSync(fd, previous);
      fs.writeFileSync(fd, guard.previous + '\n');
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(temp, file);
    return true;
  } catch (error) {
    fs.unlinkSync(temp);
    throw error;
  }
}

async function update(held) {
  const fd = fs.openSync(lock, 'wx', 0o600);
  let published = false;
  try {
    fs.closeSync(fd);
    if (fs.realpathSync(logical) !== target) return;
    const original = fs.readFileSync(target);
    const effective = await entries();
    if (createHash('sha256').update(original).digest('hex') !== digest ||
        createHash('sha256').update(effective.join('\0'), 'latin1').digest('hex') !== settings ||
        !unchanged(effective)) return;

    const next = 'refs/heads/' + branch;
    const before = await entries(target);
    const retained = guard ? other(before, guard.key, guard.previous) : before;
    if (!retained) return;
    fs.writeFileSync(lock, original);
    // a final backslash can consume the first newline.
    fs.appendFileSync(lock, '\n\n');
    if (!base) await config('--file', lock, remoteKey, remote);
    await config('--file', lock, mergeKey, next);
    if (guard) await config('--file', lock, guard.key, guard.text);
    const after = await entries(lock);
    const preserved = (list, merge, origin) => {
      const rest = other(list, mergeKey, merge);
      return rest && (base ? rest : other(rest, remoteKey, origin));
    };
    const expected = preserved(retained, base || undefined);
    const updated = guard ? other(after, guard.key, guard.text) : after;
    const actual = updated && preserved(updated, next, remote);
    if (!expected || !actual || expected.join('\0') !== actual.join('\0'))
      throw new Error('Git changed unrelated settings');
    if (guard?.archive) {
      try {
        if (!archive(guard.archive)) return;
      } catch (error) {
        return 'Could not record the merged branch identity: ' + (error.code || error.message);
      }
    }
    if (guard) {
      // one status read for the branch, its tip and tracked edits. the checks below run after it
      const status = (await exec('git', ['-c', 'core.fsmonitor=false', ...guard.spelling, 'status', '--porcelain=v2', '--branch', '--untracked-files=no'],
        { env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', LC_ALL: 'C' } })).stdout.split('\n').filter(Boolean);
      if (!status.includes('# branch.head ' + branch) || !status.includes('# branch.oid ' + commit)) return;
      if (status.some(row => !row.startsWith('#'))) { process.stdout.write('edited'); return; }
    }
    if (!(await stillPublished()) || (await entries()).join('\0') !== effective.join('\0') ||
        !(await sameLog()) || stopped || !held() || fs.realpathSync(logical) !== target ||
        !fs.readFileSync(target).equals(original) ||
        // last, since an observer records without waiting for the lock this worker holds
        (guard?.intent && observed(guard.intent))) return;
    fs.chmodSync(lock, fs.statSync(target).mode & 0o777);
    try {
      fs.renameSync(lock, target);
    } catch (error) {
      if (error.code === 'EACCES' || error.code === 'EPERM')
        return 'Could not update Git config';
      throw error;
    }
    published = true;
    process.stdout.write('published');
  } finally {
    if (!published) fs.unlinkSync(lock);
  }
}
withHead().then(({ failure, confirmed }) => {
  if (!failure) return;
  if (confirmed) process.stdout.write('unpublished');
  process.stderr.write(failure);
  process.exitCode = 1;
}).catch(error => {
  if (Number(error.held?.[0]) > 0) process.stdout.write('unpublished');
  process.stderr.write(error.code === 'EEXIST' ? 'Git config is locked' :
    error.held ? 'Branch ref not held:' + error.held[0] + ':' + error.held[1] :
    'Could not update Git config');
  process.exitCode = 1;
});
`;

export class UnpublishedTrackingWrite extends Error {}

interface TrackingWrite {
  branch: string;
  remote: string;
  /** the pull request's base when the branch already tracks it, '' when it has no upstream settings. */
  base: string;
  commit: string;
  /** a registered merge can outlive its remote head and must hold the local ref through publication. */
  registration?: Awaited<ReturnType<typeof registrationProof>>;
}

/**
 * one rename publishes both upstream keys and any registration proof together under config.lock.
 * `verify` runs after the config digests are read, and false means nothing was started. a worker that finds the config
 * changed exits without writing, and only one that renamed the file reports it.
 */
export async function publishTracking({
  git,
  env,
  run,
  lock,
  signal,
  release,
  write,
  verify,
  starting,
  observation,
}: {
  git: Git;
  env: NodeJS.ProcessEnv;
  run: Run;
  lock: NonNullable<Awaited<ReturnType<typeof lockCheckout>>>;
  /** stops the digest reads. the worker itself ignores it, since it can outlive the caller. */
  signal?: AbortSignal;
  release?: AbortSignal;
  write: TrackingWrite;
  verify(): Promise<boolean>;
  starting?: () => void;
  /** the worker holds `lock`, and an `intent` on disk declines the write. */
  observation?: { lock: FileHandle; intent: string };
}): Promise<'published' | 'declined' | 'busy' | 'edited' | undefined> {
  const { cwd } = git;

  const proof =
    write.registration === undefined
      ? ''
      : JSON.stringify({
          ...write.registration,
          log: branchLogArgs(write.branch),
          spelling: branchSpelling(write.branch),
          hooks: (await hooklessRefs(git)).args,
          intent: observation?.intent,
        });

  const config = await git(
    'rev-parse',
    '--path-format=absolute',
    '--git-path',
    'config',
  );

  const target = await realpath(config);

  const digest = createHash('sha256')
    .update(await readFile(target))
    .digest('hex');

  // config.lock covers only the local file. include the settings Git reads from elsewhere in the worker's check.
  const { stdout } = await promisify(execFile)(
    'git',
    [
      ...(write.registration === undefined ? [] : branchSpelling(write.branch)),
      'config',
      '--includes',
      '--null',
      '--list',
    ],
    { cwd, env, signal, timeout: 60_000, encoding: 'buffer' },
  );

  const settings = createHash('sha256').update(stdout).digest('hex');

  if (!(await verify())) return;

  const workerEnv = { ...env, GIT_TERMINAL_PROMPT: '0' } as NodeJS.ProcessEnv;
  delete workerEnv.NODE_OPTIONS;
  const { branch, remote, base, commit } = write;

  if (starting) {
    signal?.throwIfAborted();
    release?.throwIfAborted();
    starting();
  }

  const { stdout: report } = await run(
    process.execPath,
    [
      '-e',
      writeTracking,
      '--',
      config,
      target,
      digest,
      branch,
      remote,
      base,
      settings,
      commit,
      proof,
    ],
    {
      cwd,
      env: workerEnv,
      timeout: 60_000,
      killSignal: 'SIGTERM',
      locks: observation
        ? [...lock.handles(), observation.lock]
        : lock.handles(),
      ...(release && { release }),
    },
  ).catch((error: unknown) => {
    // runCommand includes the inline program in its error.
    if (
      error instanceof Error &&
      'stderr' in error &&
      typeof error.stderr === 'string' &&
      error.stderr
    ) {
      const held = /^Branch ref not held:([^:]*):([^]*)$/.exec(error.stderr);

      const Failure =
        'code' in error &&
        error.code === 1 &&
        'stdout' in error &&
        error.stdout === 'unpublished'
          ? UnpublishedTrackingWrite
          : Error;

      if (held) {
        const [, code, diagnostic] = held;

        // a lock held elsewhere or a ref that moved resolves by trying again. anything else is a failed Git operation.
        if (
          refBusy(Number(code), diagnostic) ||
          (Number(code) === 128 &&
            /^fatal: prepare: cannot lock ref [^]*': (?:is at [0-9a-f]+ but expected [0-9a-f]+|reference is missing but expected [0-9a-f]+|unable to resolve reference)/m.test(
              diagnostic!,
            ))
        )
          return { stdout: 'busy' };

        throw new Failure(
          `Could not update Git config: ${diagnostic!.trim().slice(0, 500)}`,
          {
            cause: error,
          },
        );
      }

      throw new Failure(error.stderr, { cause: error });
    }

    throw error;
  });

  if (report === 'busy' || report === 'edited') return report;

  return report === 'published' ? 'published' : 'declined';
}
