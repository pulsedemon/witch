import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { readFile, realpath } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { render } from 'ink';
import { installedAgents } from './agents/registry.js';
import {
  nativeExecutable,
  workspaceFamiliarExecutable,
} from './agents/executable.js';
import { readOpencodeAccount } from './agents/opencode/account.js';
import { checkOpencodeConnection } from './agents/opencode/connection.js';
import { launchRefusal } from './agents/opencode/launch-directory.js';
import { errorMessage } from './errors.js';
import { finishCommand } from './cli/blocked-exit.js';
import { controlPrefix } from './cli/cli-control.js';
import type { parseCommand } from './cli/cli-control.js';
import { Coordinator } from './core/coordinator.js';
import { SessionCoordination } from './core/coordination/coordination.js';
import { StartupTiming } from './core/startup-timing.js';
import { JobWatch, jobCheckpointSchema } from './core/jobs/jobs.js';
import { watchUpstream } from './core/repository/branch-upstream.js';
import { watchBuild } from './core/repository/build-watch.js';
import { reapRestartChildren } from './restart-children.js';
import { pendingRefreshNotice } from './core/repository/install-refresh.js';
import {
  archiveLegacyBackup,
  archivedBackupsNotice,
} from './core/repository/isolated-install.js';
import { watchMerges } from './core/repository/merge-watch.js';
import { watchConflicts } from './core/repository/pr-repair.js';
import { RepositoryWatch } from './core/repository/repository.js';
import { WorkTreeChanges } from './core/repository/work-tree-changes.js';
import { watchFeedback } from './core/review/feedback-watch.js';
import { pruneReviewRecords } from './core/review/review-records.js';
import { watchClaimed } from './core/repository/claimed-pull-requests.js';
import { keepAwake } from './core/jobs/wake.js';
import { Memory, memoryRepository } from './memory/memory.js';
import { instanceDirectory } from './persistence/instance.js';
import { writeJson } from './persistence/json.js';
import { SharedUsageStore } from './persistence/account-usage.js';
import { DelegationStore } from './persistence/delegation.js';
import { reconcileNotes } from './agents/local/reconcile.js';
import { localAvailable } from './agents/local/connection.js';
import { checkConnections } from './core/runtime/familiar-only.js';
import type { LaunchCheck } from './core/runtime/familiar-only.js';
import { router } from './core/runtime/router.js';
import { NotificationSchedule } from './persistence/notifications.js';
import { ScratchSpace } from './persistence/scratch.js';
import { StateStore } from './persistence/store.js';
import { App } from './ui/App.js';
import { Graphics } from './ui/transcript/images.js';
import { clickTarget } from './ui/links.js';
import {
  MouseInput,
  captureMouse,
  followVisibility,
  releaseMouse,
} from './ui/terminal/mouse.js';
import { holdAnimations } from './ui/useTick.js';
import type { Cell, Pointer } from './ui/terminal/mouse.js';
import { Screen, recorded } from './ui/terminal/screen.js';
import { watchTerminal } from './ui/terminal/terminal.js';

// a built Witch rebuilds the checkout it runs from; Node resolves the bin symlink to the real path
const install = import.meta.url.endsWith('/dist/Witch.js')
  ? dirname(dirname(fileURLToPath(import.meta.url)))
  : undefined;

const buildFile = install && join(install, 'dist', 'build-id');

// read before startup's slow work, so a build finished during it still counts as newer than this one
const loadedBuild = (() => {
  try {
    return buildFile && readFileSync(buildFile, 'utf8').trim();
  } catch {
    return undefined;
  }
})();

/** what a restart hands its replacement process through the environment. */
interface Handover {
  conversation?: string;
  scratch?: string;
  jobs?: string;
}

/**
 * keeps interactive startup out of headless commands and familiar wrappers.
 */
export async function runWitch(
  { values, positionals }: ReturnType<typeof parseCommand>,
  root: string,
  cli: string,
  {
    conversation: handedOver,
    scratch: handedScratch,
    jobs: handedJobs,
  }: Handover,
  replacing: () => void,
) {
  // a listener stops SIGUSR1 from opening Node's inspector, whose notice goes straight to the terminal and breaks the frame
  process.on('SIGUSR1', () => {});
  const timing = new StartupTiming();
  timing.mark('modules');
  let store: StateStore;

  try {
    store = await StateStore.open(root);
  } catch (error) {
    process.stderr.write(`witch: ${errorMessage(error)}\n`);
    process.exit(1);
  }

  timing.mark('store');
  const prompt = positionals.join(' ');
  let stopTerminal: (() => void) | undefined;

  const restore = () => {
    process.stdout.write(releaseMouse);

    if (stopTerminal) {
      stopTerminal();
      stopTerminal = undefined;
      process.stdout.write('\u001b]2;\u001b\\');
    }
  };

  // restore before the directory cleanup listeners can delay turning off mouse reporting.
  // the forced quit also restores explicitly before it can replace the process.
  process.once('exit', restore);
  const scratchParent = join(store.root, 'scratch');

  const scratchResume =
    handedScratch ??
    (handedOver &&
    process.env.TMPDIR === join(scratchParent, String(process.pid))
      ? process.env.TMPDIR
      : undefined);

  const scratch = await ScratchSpace.open(scratchParent, {
    resume: scratchResume,
  });

  timing.mark('scratch');
  const checkpointPath = join(scratch.directory, '.witch-jobs.json');

  if (handedJobs !== undefined && scratchResume === undefined)
    throw new Error('Restart jobs require resumed scratch.');

  const resume =
    handedJobs !== undefined
      ? jobCheckpointSchema.parse(
          JSON.parse(await readFile(checkpointPath, 'utf8')),
        )
      : undefined;

  // the pid keeps another live instance's mark from matching
  const jobs = new JobWatch({
    directory: await instanceDirectory(join(store.root, 'jobs')),
    resume,
  });

  // outside scratch, which agents can write: a symlink planted there would redirect Witch's own writes
  const changes = new WorkTreeChanges(
    await instanceDirectory(join(store.root, 'changes')),
  );

  // outside scratch for the same reason; kept across `/restart`, since a review that keeps no record names its reports here
  const staging = await instanceDirectory(join(store.root, 'staging'), {
    keep: scratchResume !== undefined,
  });

  const pruning = new AbortController();
  // in the background, so a stalled read of an old record can't hold up startup
  void pruneReviewRecords(store.reviewRecords, { stopped: pruning.signal });
  // outside scratch too: an agent that could write a familiar server's home could plant config the server then runs.
  // the wrapper creates it, so a failure there stops an opencode familiar and not this startup
  const opencodeHomes = join(store.root, 'opencode');
  timing.mark('directories');
  process.env.TMPDIR = scratch.directory;
  const memory = new Memory(memoryRepository(store.root));
  memory.reconcile = reconcileNotes(opencodeHomes);
  const controlDirectory = join(scratch.directory, 'control');

  const coordination = await SessionCoordination.open(
    store,
    memory,
    controlDirectory,
    (binding, arbitrated) =>
      controlPrefix(
        binding,
        cli,
        arbitrated,
        arbitrated ? undefined : opencodeHomes,
      ),
  );

  timing.mark('coordination');

  const notifications = await NotificationSchedule.open(
    join(store.root, 'notifications'),
  );

  timing.mark('notifications');
  const registrations = await installedAgents();
  timing.mark('agents');

  const coordinator = new Coordinator(
    store,
    memory,
    registrations,
    jobs,
    undefined,
    coordination,
    changes,
    { staging, records: store.reviewRecords },
    workspaceFamiliarExecutable(),
  );

  coordinator.accountUsage.share(
    new SharedUsageStore(join(store.root, 'usage.json')),
  );

  if (nativeExecutable('opencode')) {
    coordinator.accountUsage.register({
      id: 'opencode',
      read: readOpencodeAccount,
    });

    void checkOpencodeConnection();
  }

  /** a desktop action that failed; nothing in the conversation depends on it. */
  const warn = (error: unknown) =>
    coordinator.notice(errorMessage(error), { save: false });

  const stopWake = keepAwake(coordinator, jobs, warn);
  const policy = await DelegationStore.forRoot(store.root);
  timing.mark('delegation');

  // resolved as the wrapper resolves it, so both compare the same path
  const checkLaunch: LaunchCheck = async (directory, signal, denied) =>
    launchRefusal(directory, await realpath(controlDirectory), signal, denied);

  coordination.router = router(
    coordinator,
    policy,
    (deadline) => coordination.routingDemand(deadline),
    (lookup) => checkConnections(undefined, lookup),
    undefined,
    checkLaunch,
  );

  coordination.ownFamiliars.reviewers = coordinator.reviewers;
  // straight to the terminal, since the link screen would read image data as printed text
  const graphics = new Graphics((data) => process.stdout.write(data), staging);

  /** frees the images while the alternate screen that holds them is still active, and ends reports Ink can't read after. */
  const unmount = () => {
    process.stdout.write(releaseMouse);
    graphics.release();
    application.unmount();
  };

  let shuttingDown = false;
  let forcedExit: Promise<never> | undefined;

  const shutdown = () => {
    if (forcedExit) return;

    stopTerminal?.();

    // a second request quits without waiting for a stuck agent
    if (shuttingDown) {
      restarting = false;
      stopVisibility();
      unmount();
      restore();
      process.exitCode = 130;

      // a file request blocked in the threadpool would hold `process.exit()` open; finishing replaces the process
      forcedExit = finishCommand(() => true, replacing).then(() =>
        process.exit(130),
      );

      return;
    }

    shuttingDown = true;

    void coordinator.close({ restart: restarting }).then(
      () => {
        if (!forcedExit) unmount();
      },
      (error: unknown) => {
        if (forcedExit) return;

        unmount();
        process.stderr.write(`witch: ${errorMessage(error)}\n`);
        process.exitCode = 1;
      },
    );
  };

  let restarting = false;

  const restart = () => {
    restarting = true;
    shutdown();
  };

  const repository = new RepositoryWatch(
    process.cwd(),
    undefined,
    async () => (await memory.scopePaths(process.cwd())).project,
  );

  const stopCoordinationRepository = repository.subscribe(() =>
    coordination.updateRepository(repository.snapshot),
  );

  coordination.updateRepository(repository.snapshot);
  const stopFeedback = watchFeedback(repository, coordinator, process.cwd());
  const stopClaimed = watchClaimed(repository, coordinator, process.cwd());
  const stopMerges = watchMerges(repository, coordinator, install);
  const stopConflicts = watchConflicts(repository, coordinator);
  const stopUpstream = watchUpstream(repository, coordinator, process.cwd());

  coordination.work.readOpenedPullRequest = (url, signal) =>
    repository.readOpenedPullRequest(url, signal);

  coordinator.merges.setRead((url) => repository.closingIssues(url));

  coordinator.merges.setStatus((url, signal) =>
    repository.readPullRequestByUrl(url, signal),
  );

  coordinator.repair.setLive(repository);

  const build =
    buildFile && loadedBuild ? watchBuild(buildFile, loadedBuild) : undefined;

  const stdin = new MouseInput(process.stdin, process.stdout);
  const screen = new Screen(process.stdout, stdin);
  // output can scroll another link under the pointer before the release, so a click opens the one it pressed
  let pressed: string | undefined;

  const hover = ({ column, row }: Cell) => {
    const shape = screen.point(column, row);

    if (shape) process.stdout.write(shape);
  };

  stdin.on('hover', hover);

  const stopVisibility = followVisibility(
    stdin,
    (data) => process.stdout.write(data),
    holdAnimations,
  );

  stdin.on('pointer', (pointer: Pointer, cell: Cell) => {
    hover(cell);

    if (pointer === 'press') pressed = screen.linkAt(cell.column, cell.row);
  });

  stdin.on('click', (presses: number) => {
    const link = pressed;

    // only the first click of a double or triple click opens a link
    if (!link || presses > 1) return;

    graphics
      .save(link)
      .then(() => clickTarget(link, () => coordinator.memoryDirectories()))
      .then((target) => {
        if ('notice' in target)
          coordinator.notice(target.notice, { save: false });
        else
          execFile('/usr/bin/open', [target.open], (error) => {
            if (error) warn(error);
          });
      })
      .catch(warn);
  });

  const application = render(
    <App
      coordinator={coordinator}
      repository={repository}
      build={build}
      jobs={jobs}
      store={store}
      policy={policy}
      checkLaunch={checkLaunch}
      checkLocal={localAvailable}
      onExit={shutdown}
      onRestart={restart}
      initialPrompt={prompt || undefined}
      graphics={graphics}
      screen={screen}
      copy={(text, copied) => {
        const child = execFile('/usr/bin/pbcopy', (error) => {
          if (error) warn(error);
          else copied();
        });

        // a pbcopy that fails early fails the write with EPIPE, and the callback reports its failing exit
        child.stdin?.on('error', () => {}).end(text);
      }}
    />,
    {
      stdin: stdin as unknown as NodeJS.ReadStream,
      stdout: recorded(process.stdout, screen),
      onRender: stdin.onRender,
      alternateScreen: true,
      // rewrites only the rows that changed, so an animation frame sends its own rows instead of the whole screen
      incrementalRendering: true,
      exitOnCtrlC: false,
      kittyKeyboard: {
        flags: ['disambiguateEscapeCodes', 'reportAssociatedText'],
      },
    },
  );

  screen.locate();
  // Screen forgets every cell on a resize, and Ink skips the rows a wider or taller frame keeps, so their links would lose
  // their targets. clearing first, ahead of Ink's own listener, makes the resized frame a full one
  process.stdout.prependListener('resize', () => application.clear());
  process.stdout.write(captureMouse);
  // a closed terminal fails every write and may send SIGHUP; whichever comes first stops a running Claude `!`
  // command before anything awaits
  const signals = ['SIGTERM', 'SIGINT', 'SIGHUP'] as const;

  for (const signal of signals) process.on(signal, shutdown);

  process.stdout.on('error', shutdown);

  stopTerminal = watchTerminal(
    coordinator,
    coordination,
    (data) => process.stdout.write(data),
    notifications,
  );

  timing.mark('interface');

  void coordinator
    .initialize(process.cwd(), {
      continue: values.continue,
      conversation: handedOver,
      timing,
    })
    .then(async () => {
      if (!install) return;

      // an install outside Git records no refresh
      const stale = await pendingRefreshNotice(install).catch(() => undefined);

      if (stale) coordinator.notice(stale, { save: false });

      // a failed archive leaves the backup to the next refresh
      await archiveLegacyBackup(install).catch(() => undefined);
      const archived = await archivedBackupsNotice(install);

      if (archived) coordinator.notice(archived, { save: false });
    })
    // initialize shows its own failure, and a checkout that can't be listed has no archive to name
    .catch(() => {});

  await application.waitUntilExit();

  if (forcedExit) return forcedExit;

  stopVisibility();
  stopMerges();
  build?.close();
  stopConflicts();
  stopUpstream();
  stopFeedback();
  stopClaimed();
  stopCoordinationRepository();
  repository.close();

  for (const failure of await repository.finishUpstreamObservations())
    process.stderr.write(`witch: ${failure}\n`);

  changes.close();
  jobs.close();

  for (const signal of signals) process.removeListener(signal, shutdown);

  process.stdout.removeListener('error', shutdown);

  if (restarting && coordination.pendingRepairRollback) {
    restarting = false;

    process.stderr.write(
      'witch: Restart stopped while releasing a repair reservation. Open Witch again to continue.\n',
    );

    process.exitCode = 1;
  }

  try {
    if (restarting) await writeJson(checkpointPath, await jobs.checkpoint());
  } catch (error) {
    throw new Error(
      `Preserving jobs for restart failed: ${errorMessage(error)}`,
      { cause: error },
    );
  } finally {
    await scratch.close();
  }

  if (restarting) {
    // the replacement takes over this pid's snapshot directory, so no snapshot operation here may still be running
    await changes.settled();
    // the replacement keeps this pid, so `-w` would never end the hold; any other exit ends it. awaited before restore
    // so its writes and execve stay synchronous, leaving a closed stdout no turn to raise EPIPE
    await stopWake();
    // a launcher started from here on would join the reap's wait
    pruning.abort();
    await reapRestartChildren();
    // execve fires no exit event; the replacement resets job reports and resumes scratch and staging
    restore();
    const id = coordinator.snapshot.conversation?.id ?? handedOver;

    process.execve!(
      process.execPath,
      [
        process.execPath,
        ...process.execArgv,
        process.argv[1]!,
        '--state-dir',
        store.root,
      ],
      {
        ...process.env,
        WITCH_SCRATCH: scratch.directory,
        WITCH_JOBS_RESUME: '1',
        ...(id ? { WITCH_CONVERSATION: id } : {}),
      },
    );
  }

  // a quit past a blocked file request replaces the process, which fires no exit event and cuts off pending writes.
  // a reader that closed after unmount has nothing left to restore, and the shutdown listener is already detached
  process.stdout.on('error', () => {});
  restore();
  await Promise.all([store.appended(), notifications.settled()]);
}
