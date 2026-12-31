#!/usr/bin/env node
import { homedir } from 'node:os';
import { dirname, resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { finishCommand, recordInheritedFlags } from './cli/blocked-exit.js';
import { restoreModules } from './core/repository/install-swap.js';

// a swap killed between its renames leaves no node_modules, so the packages below can't load until it is put back
if (import.meta.url.endsWith('/dist/cli.js'))
  await restoreModules(dirname(dirname(fileURLToPath(import.meta.url))));

// the rest of the CLI makes piped stdio nonblocking as it loads; a source launch records the flags in its preload, before tsx
if (import.meta.url.endsWith('.js')) await recordInheritedFlags();

const { errorMessage } = await import('./errors.js');

const { parseCommand, runControl, writeControl } =
  await import('./cli/cli-control.js');

const { runClaudeFamiliar } = await import('./cli/cli-familiar.js');
const { runCodexFamiliar } = await import('./cli/cli-codex-familiar.js');

const { runLocalFamiliar, runOpencodeFamiliar } =
  await import('./cli/cli-opencode-familiar.js');

const { createPlanReview } = await import('./cli/plan-review.js');
const { hostExited } = await import('./cli/familiar-run.js');

const { becomeRunner, carry, runnerExit } =
  await import('./cli/familiar-detach.js');

const { referenceFormats } =
  await import('./core/coordination/coordination-state.js');

const defaultState = join(homedir(), '.witch');

const usage = `Usage: witch [options] [prompt...]

Start a conversation in the current directory on the agent, model and effort
you last used, sending the prompt if one is given.

Options:
  -c, --continue       continue this directory's most recent conversation
  --state-dir <dir>    keep conversations and memory in <dir> (default ${defaultState})
  --recover-directory <old>  preview recovery of a missing directory into this one,
                       for a move Witch can't find by itself
  --apply              apply the directory recovery
  --spawn <n> [prompt...]  fill slots 1 to n with worktrees, creating <checkout>-<i>
                       beside the main checkout for a slot Git registers no
                       worktree for and reusing one wherever it moved, and open a
                       Ghostty tab running witch in each one without an open
                       session, on the prompt if given; a slot whose setup or
                       prompt staging failed opens without the prompt, and a
                       tab's witch exits when it can't take its prompt
  -h, --help           show this help

Agent control (use the prefix supplied in the current Witch context):
  --preview <file>    show a terminal frame document in this session
  --preview-status    report the current preview and its layout placement
  --preview-close <id> close that preview if it is still current
  --review <files>    ask Witch to run /review on these files after this turn
  --outgoing <file>   carry the outgoing patch into --review
  --expanded-base <sha> bind expanded feedback verification to the screened base
  --repair-head <sha> bind a repair or base-merge review to the screened commit
  --repair-digest <sha256>  bind the screened first-parent remerge log
  --declined <file>   carry earlier declined findings and reasons into --review
  --peers             list this project's sessions and reservations
  --claim <ref>       claim ${referenceFormats}
  --opened-pr        record that this conversation opened the claimed pr, named by its URL
  --pr-work <ref>    associate prior work that finishes with that pr
  --with-claim <ref> add work to the claim holding ref
  --summary <text>    describe the claimed work
  --alias <ref>       add a related reference to the claim
  --release <id>      release this conversation's exact claim
  --reference <ref>   release only this reference with --release; repeatable
  --select-next <turn> wait for this turn's next-task selection slot
  --recommend <ref>   reserve a recommendation and advance the queue
  --selection <id>    identify the selection for --recommend
  --runner-up <ref>   rank a task after --recommend's for later choosers; repeatable
  --cancel-selection <id>  leave this turn's queue
  --ask <claim-id>    ask the owner of a claimed task; needs --message
  --answer <id>       answer a peer request; needs --message
  --message <text>    the request or answer text
  --peer-request <id> show a peer request you sent or received
  --pause             pause this project's other sessions
  --to <id>           pause only this session, in any project; repeatable
  --resume <id>       lift a pause this session issued
  --pause-status <id> show a pause's recipients and whether each has stopped
  --route <work>      choose where review, planning, implementation or investigation goes
  --of <runtime>:<model>    the runtime and model whose work a review checks
  --named <runtime>:<model> a model the user or agent named, which runs as named, or a family, at its newest
  --tier <tier>       strong, standard or cheap: the capability tier for work that names no model
  --sit-out <runtime> leave a runtime out of a review route; repeatable
  --ownership <owner>/<repo>  report whether the signed-in GitHub user owns or belongs to a repository
  --merge-collisions <commit>  list the untracked and ignored files a merge of the commit into
                      this directory's checkout would replace; answered without a session
  --json              print the control result as JSON

Delegated tasks (use the familiar prefix supplied in the current Witch context):
  --familiar-claude <name> --report-file <file> [--lean] -- <native Claude arguments>
                      report a native Claude task as a familiar; read its prompt from stdin
  --familiar-codex <name> --report-file <file> [--lean] -- <native app-server options>
                      report a Codex task as a familiar; read its prompt from stdin
  --lean              start a Claude or Codex familiar without the spell catalog or any MCP server but a review's findings tool
                      Codex disables every spell. Claude runs without hooks. Plan reviews use this mode automatically.
  --opencode-homes <dir> --familiar-opencode <name> --report-file <file> -- --model <model> [--effort <effort>]
                      report a read-only opencode task on an OpenRouter model as a familiar; read its prompt from stdin.
                      Witch's familiar prefix names <dir>, where the opencode server's home is created
  --opencode-homes <dir> --familiar-local <name> --report-file <file> -- --model <model>
                      report a read-only opencode task on a model LM Studio serves on this machine as a familiar; read its prompt from stdin
  --familiar-codex <name> --report-file <file> --review-plan <file>
      [--review-previous <file> [--review-findings <file>]]
      --review-brief <file> --review-model <model> --review-effort <effort>
                      use the read-only preset. --familiar-claude and --familiar-opencode also accept this form
                      revision inputs require SHA-256 bindings in the brief's Review round header
  --familiar-local <name> --report-file <file> --review-plan <file>
      [--review-previous <file> [--review-findings <file>]]
      --review-brief <file> --review-model <model>
                      review a plan on LM Studio without --review-effort, -- or native arguments

Every word that starts with - is read as an option, so quote a prompt that
contains one, and put -- before a prompt that starts with -.
Use /help inside the app for controls.
`;

// the restart hands its conversation over here, and no agent or command may inherit it
const handover = {
  conversation: process.env.WITCH_CONVERSATION,
  scratch: process.env.WITCH_SCRATCH,
  jobs: process.env.WITCH_JOBS_RESUME,
};

delete process.env.WITCH_CONVERSATION;
delete process.env.WITCH_SCRATCH;
delete process.env.WITCH_JOBS_RESUME;
// the token a spawn with a prompt gives the witch each of its tabs starts, which alone takes the prompt left there
const spawned = process.env.WITCH_SPAWNED;
delete process.env.WITCH_SPAWNED;
let command;

try {
  command = parseCommand();
  const { values, control, familiar, spawn } = command;

  // parseArgs accepts an empty value, which would put state in the project
  if (values['state-dir'] === '')
    throw new Error("Option '--state-dir' needs a directory");

  if (
    !control &&
    !familiar &&
    spawn === undefined &&
    !values.help &&
    values['recover-directory'] === undefined &&
    values['merge-collisions'] === undefined &&
    !(process.stdin.isTTY && process.stdout.isTTY)
  )
    throw new Error('Witch needs an interactive terminal.');
} catch (error) {
  const args = process.argv.slice(2);
  const separator = args.indexOf('--');

  // a prompt after -- can hold the word
  if (args.slice(0, separator < 0 ? undefined : separator).includes('--json'))
    writeControl({ kind: 'error', message: errorMessage(error) }, true);
  else process.stderr.write(`witch: ${errorMessage(error)}\n`);

  process.exit(1);
}

const { values, control, familiar, spawn } = command;

if (familiar?.detach && !familiar.runner) {
  process.exitCode = await carry();
  await finishCommand();
} else if (familiar) {
  if (familiar.runner)
    becomeRunner(familiar.runner.run, familiar.runner.carrier);

  try {
    const {
      runtime,
      binding,
      name,
      reportFile,
      args,
      lean,
      review,
      opencodeHomes,
    } = familiar;

    const planReview =
      review && createPlanReview(runtime, review, binding.directory);

    const runners = {
      claude: runClaudeFamiliar,
      codex: runCodexFamiliar,
      opencode: runOpencodeFamiliar,
      local: runLocalFamiliar,
    };

    process.exitCode = await runners[runtime](
      binding,
      name,
      reportFile,
      args,
      lean,
      planReview,
      opencodeHomes,
      familiar.denied,
    );
  } catch (error) {
    process.stderr.write(`witch: ${errorMessage(error)}\n`);
    process.exitCode = 1;
  }

  // the record follows the drained report, or goes out just before a replacement that fires no exit event
  await finishCommand(hostExited, runnerExit);
  runnerExit();

  // an abandoned review step, or an exchange abandoned when the host exited, can hold the event loop without a native file request
  if (familiar.review || hostExited()) process.exit();
} else if (control) {
  process.exitCode = await runControl(control);
  await finishCommand();
} else if (values.help) {
  process.stdout.write(usage);
} else if (spawn !== undefined) {
  const { runSpawn } = await import('./cli/spawn.js');

  process.exitCode = await runSpawn(
    process.cwd(),
    spawn,
    defaultState,
    undefined,
    command.positionals.join(' '),
  );
} else if (values['merge-collisions'] !== undefined) {
  const { runMergeCollisions } = await import('./cli/merge-collisions.js');

  process.exitCode = await runMergeCollisions(
    process.cwd(),
    values['merge-collisions'],
    values.json ?? false,
  );
} else if (values['recover-directory'] !== undefined) {
  const { runRecoverDirectory } = await import('./cli/recover-directory.js');

  process.exitCode = await runRecoverDirectory(
    resolve(values['state-dir'] ?? defaultState),
    values['recover-directory'],
    values.apply ?? false,
  );
} else {
  // React picks its slower development build when loaded without this, and agents inherit the environment, so it lasts only the load
  const production = process.env.NODE_ENV === undefined;

  if (production) process.env.NODE_ENV = 'production';

  const { runWitch } = await import('./Witch.js').finally(() => {
    if (production) delete process.env.NODE_ENV;
  });

  let prompt;
  let keptNotice: ((code: number) => void) | undefined;

  // a tab of a spawn with a prompt takes the one left for its worktree
  if (spawned && !command.positionals.length)
    try {
      const { sessionsIn, takePrompt } = await import('./cli/spawn.js');

      const taken = await takePrompt(
        process.cwd(),
        spawned,
        sessionsIn(resolve(values['state-dir'] ?? defaultState)),
      );

      if (taken) {
        prompt = taken.prompt;

        keptNotice = (code) => {
          if (code)
            process.stderr.write(
              `witch: the spawn prompt stays in ${taken.kept}\n`,
            );
        };

        // startup can fail before the session saves the prompt
        process.once('exit', keptNotice);
      }
    } catch (error) {
      process.stderr.write(
        `witch: could not take the spawn prompt: ${errorMessage(error)}\n`,
      );

      process.exit(1);
    }

  // the replacement fires no exit event, so the notice goes out first, and a reader that closed must not raise EPIPE before it
  const replacing = () => {
    if (!keptNotice) return;

    process.stderr.on('error', () => {});
    process.off('exit', keptNotice);
    keptNotice(Number(process.exitCode ?? 0));
  };

  await runWitch(
    prompt === undefined ? command : { ...command, positionals: [prompt] },
    resolve(values['state-dir'] ?? defaultState),
    fileURLToPath(import.meta.url),
    handover,
    replacing,
  );

  // a stalled background file request, such as opening the review records root to prune it, would otherwise hold the quit open.
  // the drain is bounded, since nothing may read a redirected stderr
  await finishCommand(() => true, replacing);
}
