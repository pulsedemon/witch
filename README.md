# Witch

A personal terminal app for Codex and Claude Code, with Git-backed shared memory.

## Status

Witch is my personal tool, published as is. You are welcome to use it, read it and send changes, within [its license](#license). I make no promises: no support, no roadmap, and no guarantee that an issue or pull request gets a reply.

Witch drives the Codex and Claude Code versions it pins, signed in under your own accounts and each vendor's terms, and runs read-only familiars on the opencode version it pins, through OpenRouter with Zero Data Retention requested and billed to your OpenRouter credits, or through LM Studio on this Mac. It relies on experimental native interfaces, listed under [Development](#development), so it moves to a new native release only through a checked version bump.

## Install

For a [macOS package](docs/macos-package.md), follow its included README. To build one locally, use a clean checkout with the [build prerequisites](#install-from-a-checkout) and the official Node distribution with its license, install dependencies with `corepack pnpm install --frozen-lockfile`, then run `pnpm package:macos <parent>`. Choose an existing directory outside the checkout. The command prints the new directory for this Mac's architecture after verifying it.

### Install from a checkout

Install a Node.js version supported by [package.json](package.json), Git 2.43 or newer, Python 3 and the Xcode Command Line Tools. If `corepack` is missing (including on Node.js 26), [install Corepack](https://github.com/nodejs/corepack#installation). Lock observation requires macOS's `/usr/bin/perl` with its core `Fcntl` module.

Use Corepack to run the project's pinned pnpm. Standalone pnpm can leave `fs-ext` without the `node-gyp` command it needs to compile. Run these commands from the Witch checkout.

```sh
corepack enable pnpm
corepack pnpm install && pnpm build && pnpm install:cli
```

Witch runs `pnpm` directly for automatic updates and when `--spawn` sets up a worktree with a `pnpm-lock.yaml` file. Check that `command -v pnpm` and `command -v corepack` point into the same directory. If standalone pnpm takes precedence, move Corepack's directory ahead of it on `PATH` and check again.

If installation fails with only `ELIFECYCLE`, run `corepack pnpm install --reporter=append-only` to see the failing script's output.

`pnpm install:cli` writes the launcher to `~/.local/bin/witch` unless given another path. Put its directory on `PATH`.

On macOS the launcher runs the copy of Node built into `dist/witch`, so process tools show `witch`. Run `pnpm build && pnpm install:cli` once to update an existing launcher, passing its path to `install:cli` for a custom destination. Rebuild with `pnpm build` after upgrading Node or replacing its linked libraries.

#### Sign in

The install includes the pinned versions of Claude Code, Codex and opencode. Sign in once with `pnpm exec codex login` and `node_modules/@anthropic-ai/claude-agent-sdk/../claude-agent-sdk-<platform>/claude auth login`, where `<platform>` is like `darwin-arm64`. Native installs share these logins.

Connecting OpenRouter authorizes Witch to send task context for every familiar it routes there, including plan and code reviews, without asking again for each launch. Choose "ZDR only" for "All other models" in OpenRouter's privacy settings and connect with `pnpm exec opencode auth login`. Witch then offers opencode for familiar launches that meet [its launch requirements](docs/rules.md#witch-commands-and-compaction).

#### Local familiars

For local familiars, install [LM Studio](https://lmstudio.ai), start its server with `lms server start` and download a [supported model](src/agents/local/models.ts) with `lms get`. Witch uses the pinned opencode with LM Studio at `127.0.0.1:1234` without a hosted key or account. Check your server configuration if you need inference to stay on this Mac.

Witch can use local models for [planning and investigations when hosted capacity runs out](docs/rules.md#witch-commands-and-compaction). Use an explicit name such as `--named local:qwen` or a rule such as `/delegation investigation local` to select local for read-only work. For routine investigations the bare rule prefers Qwen3.5 4B (`local:qwen-small`). Download that build with `lms get --mlx https://huggingface.co/lmstudio-community/Qwen3.5-4B-MLX-4bit`. Qwen3 Coder Next has the alias `coder`: select it by name as `--named local:coder` or by a pinned rule such as `/delegation investigation local:coder`. Witch also sends it automatic cheap investigations, such as code searches, when it is downloaded, memory pressure is normal, no local family is saved, `delegation/local.json` reads, local has not run out of usage, and either it is not loaded and `~/.lmstudio/bin/lms ls` lists one exact download for it or exactly one loaded instance under its own ID has enough context. Download it with `lms get --mlx qwen/qwen3-coder-next`, which installs it under that key. For a request with no named model, pinned rule or saved family, planning and reviews require Qwen4 35B (`local:qwen`) or Laguna, in that order. Strong investigations have the same requirement unless macOS reports warning or critical memory pressure. At those levels, unpinned investigations prefer the 4B model when available.

A named model, pinned rule or saved family takes precedence and must be available. Use `/delegation family local laguna` to set a preference. Earlier versions could save Qwen when you changed an unrelated setting. Run `/delegation family local clear` to remove the saved preference even while LM Studio is offline. Pinned rules stay in place. Local launches take no effort setting.

Use `/delegation` to see the settings Witch sends for each local model. Set one or more values by model ID, even while LM Studio is offline. For example, `/delegation local qwen/qwen3-coder-next temperature 0.7 top_p 0.8 top_k 20 repeat 1.05 tokens 4096 seconds 480` changes the next launch. Omitted settings keep their values. Use `/delegation local qwen/qwen3-coder-next clear` to restore that model’s defaults.

The [model defaults](src/agents/local/models.ts) limit each response in tokens and the whole run in seconds from the first prompt, including tool calls and a findings resend. The familiar fails and names the limit if a response is truncated, exceeds the token cap or the run times out. A complete response at exactly the cap is accepted. Sampling fields Witch leaves unset use LM Studio’s settings.

Turn off [Just in Time Model Loading](https://lmstudio.ai/docs/developer/core/server/settings) in LM Studio’s Server Settings and keep it off while using local familiars. Otherwise an expired instance can reload with a shorter context after Witch checks it. Witch reads `~/.lmstudio/.internal/http-server-config.json` to verify that JIT is off for port 1234. If it cannot confirm both settings, local work is unavailable. Witch finds [downloaded models](https://lmstudio.ai/docs/developer/rest/list) even when they are unloaded.

Witch checks the model’s context before starting opencode and again before each prompt. Existing instances keep their idle settings. Before reusing one, Witch sends it a one-token request to restart its idle timer. If the request fails or gets no answer within 5 seconds, Witch reads the instance list again. An empty list sends the launch through the normal load checks. If the list still shows a suitable instance, a failed request stops the launch and an unanswered one lets the launch continue [without a confirmed restart](docs/rules.md#witch-commands-and-compaction). Any other list stops the launch, as does a list read that fails or gets no answer within 1.5 seconds. When a load is needed, Witch uses the `lms` CLI ([lookup order](docs/rules.md#witch-commands-and-compaction)) to request 131072 tokens or the model’s lower limit and a [ten-minute idle timeout](https://lmstudio.ai/docs/developer/core/ttl-and-auto-evict). Each inference request to the loaded model resets its idle timer. At a macOS memory warning only the 4B model may start cold. Critical pressure blocks all new loads.

Witch launches that share a state directory use a per-model lock to serialize active preparation requests. If a load request fails or is canceled, LM Studio may still be loading the model after Witch releases the lock. Check the outcome in LM Studio before retrying to avoid a second load. Witch never sends an explicit unload. If an instance is too small or only a custom ID is loaded, wait until it is idle, then reload it under its model key with the required context. Other clients can change the model after a check.

#### Editor and GitHub

VS Code handles file links other than images and memory editing, which needs it at `/Applications/Visual Studio Code.app`, and a signed-in `gh` adds the branch's pull request to the status line, or one whose branch the checkout left, when HEAD is detached or Witch confirms the checked-out branch has none, and no conflict is cached, and lets Witch clean up after it merges.

#### Updates and moves

After changes to the Witch checkout, rerun `pnpm build`. Use `/restart` to load the new build into a running conversation. `/restart` opens a warning page when Witch is tracking a running background command or familiar, including a command Codex has not listed yet. To go ahead, wait for that page, close it and run `/restart` again; it warns again for a background command or familiar the page has not shown. A built Witch shows `UPDATE AVAILABLE` at the right of its top row, when that row has room, once its checkout holds a build with different output or a different lockfile. When a built Witch finishes cleaning up after a merge into Witch's own repository, it also pulls and rebuilds this checkout, if this one sits on the base branch with nothing staged, modified or conflicted and the branch already contains its upstream or can fast-forward to it. If another Witch is rebuilding this checkout, the conversation waits. It requests a fresh attempt if the other refresh targets a different base or if it cannot confirm that a completed build includes its merge. A change of branch or HEAD detected during reporting leaves the build unconfirmed. Other checkout work skips the refresh with a notice. When Witch starts or restarts while that rebuild runs or waits to retry, it says that rebuild is pending; run `/restart` again once `UPDATE AVAILABLE` shows.

On macOS the installed launcher follows the Witch checkout when it moves on the same volume. A copy to another volume leaves the launcher on the original checkout; run `pnpm build && pnpm install:cli` from the copy to switch to it. Once the original's compiled entry is gone, or after the checkout moves and a reboot or remount renumbers its volume, the launcher names its missing target, and the same command from the new checkout repairs it. A launcher installed before this behavior keeps following only its recorded path until `pnpm install:cli` runs once. In each case, pass `pnpm install:cli` the launcher's path when it isn't the default, since it replaces only the path it writes.

## Usage

```sh
cd project && witch
```

Flags and the state default are in `witch --help`. Use `/help` for keyboard controls and `Ctrl+P` for commands.

[Witch commands and compaction](docs/rules.md#witch-commands-and-compaction) describe command sequences, quoted command names and compaction during work.

Other Witch sessions and exclusive task claims are described under [session coordination](docs/rules.md#session-coordination).

Agents delegate work through the [familiar reporting path](docs/rules.md#native-adapters-and-execution) on Claude, Codex, opencode or local, with native identity, activity and a saved report. `/delegation` configures work placement, model families, review familiars' effort and the coordinator reserve threshold.

Witch asks every Codex and Claude Code session it opens for a conversation to run under [automatic review](docs/rules.md#automatic-review): the runtime's own reviewer decides what would otherwise ask you, and Witch forwards the requests the runtime still delivers to it. It is the only mode, with nothing to choose or save. A Claude session in `default` or `acceptEdits` moves to `auto`. A Claude session in another mode keeps it, as does a Codex session configured for another approval policy, sandbox or profile. `/permissions` shows what the live session confirmed, who reviews its requests and how it differs from what Witch asked.

When you authorize edits, Witch's agents fix small flaws they find in the same pull request, even outside the request's scope. They respect explicit requests for a narrow change, leave code claimed by another session to its owner and make no edits for review-only requests. [witchInstructions](src/core/prompts.ts) owns that rule and the precedence of Witch's rules over conflicting user-global rules, project instructions and spell instructions. Native system and developer instructions and permission requirements still come first.

Witch automatically repairs conversations, prompt history, spawned worktrees' Git links and shared-memory paths the next time it starts after a directory moves on the same volume. If Witch can't verify the move, such as after a copy to another volume, run the startup notice's `--recover-directory` command from the new location to preview the repair. Check the proposed changes, then repeat the command with `--apply` to make them.

Witch names each tab by its current task and repeats notifications while a request or fatal error waits for you. Once a successful turn settles, Witch sends a completion notification if the turn handled your prompt, delivered a familiar report, resumed work after a handoff or accepted a steer from you.

A successful run the agent starts on its own, such as after a familiar or brew reports, qualifies if no stop was requested while it ran and it ends with no background command (including a familiar's), workflow or native subagent still running and no Witch turn other than a peer answer in progress. That alert waits for the session to settle and shares a turn's alert that hasn't shown yet. [Terminal attention](src/ui/terminal/terminal.ts) owns eligibility and title selection. [Desktop scheduling](src/persistence/notifications.ts) spaces alerts across sessions sharing a state directory. Bursts can wait, and stale alerts cancel. Titles and bells keep their timing, except that a run's alert, bell included, waits while an alert just shown is still being saved.

Ghostty controls banners, sound and dock attention. It suppresses notifications for its focused tab in the active window; macOS notification permission and Focus settings also apply. Other state directories and unrelated programs can still collide with Witch's sends. Terminal buffering or a crash between output and schedule persistence can also defeat spacing. Manual tab titles can override Witch's title, and notification forwarding through tmux is not guaranteed.

For [eligible conflicts between committed agent edits](docs/rules.md#shared-memory), Witch asks Qwen3 Coder Next in LM Studio to reconcile the memory passage before publication. Reconciliation requires the same [LM Studio server settings as local familiars](#local-familiars). Changes to warning frontmatter skip this step. When reconciliation cannot settle a conflict, Witch uses accepted memory and keeps the local changes in an archive. The notice gives the conversation and archive IDs. Worktree archives are under `conversations/<conversation ID>/memory-recovery/<archive ID>/` in the Witch state directory: the retained worktree is `worktree`, and a draft a watcher recreated at the active path is `recreated-<id>`. For an archived refusal commit, look up the archive ID in the local memory repository. Witch keeps these copies indefinitely.

Keep the memory repository local or back it up yourself; the app never pushes it. Conversations retain native session IDs, so native session storage must remain available for resume.

The lifecycle, recovery rules and scope are defined in the [rules](docs/rules.md).

## Development

To verify a macOS package, use a disposable checkout. Run `pnpm build` and `pnpm install:cli <temporary-launcher>` there. Build a package with `pnpm package:macos <parent>` outside the checkout and move the resulting directory to check relocation. From the same disposable checkout, run `pnpm check:package <moved-package-root> <temporary-launcher>`. The check runs both installs with fixture agents, an isolated home and no Node or pnpm on PATH. It verifies the process name, restart, update detection, control and familiar commands, and the checkout build guard.

Checks run on macOS or Ubuntu 24.04 ARM without a native agent login. Witch remains a macOS application. Use the Node version in [.nvmrc](.nvmrc) and check [Corepack's position on PATH](#install-from-a-checkout) after enabling pnpm. [package.json](package.json) defines the development scripts. On macOS, install the [native build prerequisites](#install-from-a-checkout). On Ubuntu, install `build-essential`, `python3`, `git`, `perl`, `procps`, `zsh` and `lsof`.

Run checks as an ordinary user so permission assertions remain effective. On macOS, run them outside a native sandbox, since the opencode familiar tests apply a seatbelt profile of their own. Linux needs `/proc` mounted in the same PID namespace as the test processes. Give Linux containers an init process, such as Docker's `--init`, to reap orphaned test children. With nvm, run from the repository root:

```sh
nvm install
corepack enable pnpm
corepack pnpm install --frozen-lockfile
pnpm check
```

Installing dependencies enables the [pre-commit hook](.husky/pre-commit). It selects staged paths and runs the applicable ESLint, Prettier and React Compiler checks on their working-tree contents. Fix reported errors, using `pnpm format` for formatting, then stage your fixes before retrying the commit. The [ci workflow](.github/workflows/ci.yml) runs the complete `pnpm check` on Linux.

`pnpm check` also builds `dist`. Agents validating a checkout installed as `witch` must use a disposable copy unless an installed rebuild is authorized. Keep `TMPDIR` outside that copy so fixtures that model non-repositories do not inherit its Git identity. Running the app and native checks requires the [installation prerequisites](#install-from-a-checkout).

The CLI tests, the [desktop CLI test](test/cli/cli-desktop.test.ts) included, share one build per run through the same [build script](scripts/build.mjs), so the desktop test's startup deadline measures the compiled executable.

`pnpm test` runs the suite with Vitest. [vitest.config.ts](vitest.config.ts) owns discovery, worker policy, global setup and the React compiler transform.

The [suite gate](test/fixtures/suite-gate.ts) keeps overlapping runs from overloading the machine and failing timing-sensitive tests. Its file cutoff is the smaller of the configured worker limit and a per-platform cap the gate sets.

An independent one-shot run that selects more files than the cutoff prints a message and waits while another process of yours holds the same gate, even in another checkout. On the default gate it also waits for runs that queued earlier, through a directory beside the gate's lock file in `/tmp`. Runs from a checkout that predates that queue, and runs on a gate that `WITCH_TEST_SUITE_GATE` names, take a free gate in no particular order. Watch runs and runs at or below the cutoff never wait. If a run holds the gate, any runs its tests start also skip the gate.

Run a file or one of its named tests with Vitest:

```sh
pnpm exec vitest run test/memory/memory.test.ts
pnpm exec vitest run test/core/coordinator/coordinator-session.test.ts -t 'completion in a later turn'
pnpm exec vitest run test/core/coordinator/coordinator-turns.test.ts -t '^pending command context waits until a prompt is dispatched > turn: connect$'
```

Watch a selected file, or pause its worker for a source debugger:

```sh
pnpm exec vitest --watch test/agents/codex/rpc.test.ts --clearScreen=false
pnpm exec vitest run test/agents/codex/rpc.test.ts --inspect-brk=127.0.0.1:9229 --no-file-parallelism --testTimeout=0 --hookTimeout=0
```

Fixture edits rerun the selected watch set, including fixtures loaded only by spawned children. Press `q` to quit watch mode. Attach a Node Inspector client to the printed address to set TypeScript source breakpoints and inspect locals, then resume execution. The timeout flags turn off the configured test and hook timeouts, which keep counting while a breakpoint pauses the worker.

Confirm before running `pnpm test:integration`: it runs real turns with your native logins and spends account usage. Set `WITCH_CODEX_MODEL` to choose its Codex model.

`pnpm test:integration:codex-brews` checks native child brews with the pinned Codex and a localhost model fixture, without account usage, and retains its evidence under `TMPDIR`.

`pnpm test:integration:permissions` checks [automatic review](docs/rules.md#automatic-review) against the pinned runtimes, in isolated native homes under `--out <new directory>`, which must be outside the temporary directories. On each runtime a session without it must ask before a write outside the workspace, and a session under it, in the same sandbox, must run the same write with no request reaching Witch; Codex must also report its reviewer's approval of that command. It also checks a Codex resume, a lean Codex session, which must attempt a write and be asked, and a peer answer's isolation, where a scripted local model makes the Codex answer attempt its write. Confirm its account usage before running it with `--allow-account-usage`.

`pnpm test:integration:familiar-lifetime --out <new directory> --source <codex|claude>` runs on macOS only and checks on the pinned runtimes, ignoring any `WITCH_<RUNTIME>_EXECUTABLE` override, that a familiar launched through the [detaching wrapper](docs/rules.md#witch-commands-and-compaction) outlives the session that launched it. Give `--out` outside the temporary directories, since a sandboxed Codex command can write there. On each source a declined command must start no familiar. An approved one must register a wrapper that still runs after the check releases it and closes the source, keeps the command's write access inside and outside the workspace, reports its completion to the check's mailbox under the source's binding and saves the exact answer. A `/usr/bin/python3` `kqueue` observer that is not the wrapper's parent sees it exit. The Codex source uses a localhost model fixture and no account, and adds a leg whose command stays sandboxed. The Claude source runs two short turns on your account: confirm that usage, then add `--model <id> --allow-account-usage`. Rerun both after a runtime upgrade.

`pnpm test:integration:background-exhaustion` runs the real background-exhaustion acceptance check for [#882](https://github.com/pulsedemon/witch/issues/882). Confirm its account usage before running it with `--allow-account-usage`. Supply two concrete Claude model IDs, a healthy source and a separately refusable one; the check picks the Codex destination comparable to the refusal model. Preflight needs that Codex model to exist with a current reading below 100 percent for every window that applies to it, or verified usable credits; the handoff checks Codex's permission to use included allowance separately. Preflight also needs a current Claude limit that applies to the refusal model at or above 100 percent, and it cannot verify whether Claude will continue on paid extra usage. Native setup determines whether the source can run; its catalog and usage meter do not establish that. The command does not change account settings or exhaust healthy allowance. A native permission request or refused model change blocks staging.

```sh
capture_root=$(mktemp -d -p "$TMPDIR" background-exhaustion-XXXXXX)
pnpm test:integration:background-exhaustion \
  --out "$capture_root/run" \
  --source-model "$healthy_claude_model" \
  --refusal-model "$refusable_claude_model" \
  --allow-account-usage
```

Without the flag, the command records a blocked result before starting a native process. It refuses an existing output directory. Exit 0 means both native cases passed with verified cleanup; exit 2 means staging was blocked; exit 1 means failed or incomplete verification. The first case that cannot pass stops the run and names the unrun case. `result.json` contains the sanitized verdict and metadata, and each case retains a correlated private `events.jsonl` plus normalized wire captures. Those captures still need inspection before publication. Blocked output and offline regression tests do not establish [#435's live acceptance](https://github.com/pulsedemon/witch/issues/435).

For native macOS verification, run `pnpm check` locally to exercise Darwin locks, boot/process identity, the seatbelt read denial on an opencode familiar's server and real `sips` conversion. Linux uses a fixture at the `sips` command boundary. The desktop CLI test uses command fixtures for link opening and clipboard writes on both platforms; actual desktop operations remain manual checks.

Then run both scratch-lifetime checks below. They use fixture agents and private tmux sessions with no account usage, and verify scratch retention, reclamation and uncertainty after exit and repeated `/restart`. They require Python 3, tmux and a writable `TMPDIR` short enough for a tmux socket, and wait through a maintenance interval. Use `--case` to select a scenario. Evidence is retained under `TMPDIR`; inspect it and the recorded processes before removing it.

```sh
python3 scripts/check-scratch-lifetime.py "$PWD/src/cli.ts"
python3 scripts/check-scratch-lifetime.py "$PWD/dist/cli.js"
```

To add another installed agent, pin its package in [package.json](package.json) and add its binary resolver to the [`pinned` map used by `nativeExecutable`](src/agents/executable.ts). Implement [AgentAdapter](src/agents/types.ts), register it in [registry.ts](src/agents/registry.ts) and add protocol tests that prove its observable turn, approval, cancellation and resume behavior. The coordinator and UI consume the existing contract. What an adapter owns is in the [rules](docs/rules.md).

[package.json](package.json) pins the Claude Code (through `@anthropic-ai/claude-agent-sdk`), Codex and opencode (through `@opencode/cli`) versions Witch runs, and its lockfile owns the rest. The [native protocol manifest](test/fixtures/native/manifest.json) records the CLI version, model and launch arguments each capture used. A scenario recaptured on a later pin carries its own `version`, and `sdk` for Claude, over its runtime's.

`pnpm native:check --runtime <runtime> --out <new directory>` ([check-native-runtime.ts](scripts/check-native-runtime.ts)) checks the pinned binary, or the one `--executable` or a [`WITCH_<RUNTIME>_EXECUTABLE` override](docs/rules.md#native-runtime-versions) names. Without `--allow-account-usage` it checks startup and discovery only. Full qualification also requires `--previous-root <checkout>`, whose pinned binary creates an isolated old-version conversation, and spends native account usage. `--model` selects an available model; failed and incomplete checks retain diagnostics in the output directory.

Check these native interfaces when upgrading a runtime. Some are experimental or missing from the SDK types.

| Runtime  | Interface                                                                    | Use                                                                          |
| -------- | ---------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| Codex    | `thread/settings/update`                                                     | Model and effort changes.                                                    |
| Codex    | `turn/settings/update`, `experimentalFeature/list`                           | A choice during a turn, when `step_model_switching` is on.                   |
| Codex    | `debug models`, `thread/unsubscribe`                                         | Resolve compaction capacity and reload idle sessions when its limit changes. |
| Codex    | `thread/backgroundTerminals/list`, `thread/backgroundTerminals/terminate`    | Background command identity and cleanup.                                     |
| Codex    | `runtimeWorkspaceRoots` on `thread/start`, `thread/resume` and `thread/fork` | Conversation and memory directory access.                                    |
| Codex    | `approvalPolicy` and `approvalsReviewer`                                     | Show Codex's approval mode. The live check sets the reviewer to `user`.      |
| Codex    | `permissions` and `activePermissionProfile`                                  | Select and verify read-only profiles for reviews and automatic peer answers. |
| Codex    | `default_permissions` in a peer answer's thread config                       | Codex refuses to reload profiles that name no default.                       |
| Codex    | `:workspace` with the `auto_review` reviewer on thread opens                 | Automatic review for a conversation's own thread.                            |
| Codex    | `config/read`, `permissionProfile/list`, `configRequirements/read`           | Whether a thread may be asked for automatic review.                          |
| Codex    | `sandbox`, `sandboxPolicy`, `runtimeWorkspaceRoots` and `environments`       | What a thread reports it can write without review.                           |
| Codex    | `additionalContext` on `turn/start` and `turn/steer`                         | Deliver familiar reports separately from user input.                         |
| Codex    | `requiredHumanApproval` on `initialize`, `humanCommand` command approvals    | Managed command approvals that default to a refusal.                         |
| Claude   | `CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS`                                      | Native idle and turn completion.                                             |
| Claude   | `usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET`                  | Session and account usage.                                                   |
| Claude   | `command_lifecycle`                                                          | Input consumption acknowledgements, outside the SDK message union.           |
| Claude   | `getTaskOutput`                                                              | Background output, implemented but undeclared by the SDK.                    |
| Claude   | `getSettings`, `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE`                             | Preserve session flags while applying the automatic compaction limit.        |
| Claude   | `get_settings` on a familiar's stream-json input                             | A lean familiar's launch effort.                                             |
| Claude   | `setPermissionMode`, `current_permission_mode` in the initialize response    | Move a session to `auto`. The initialize field is outside the SDK types.     |
| Claude   | `permissionMode` on status and init messages                                 | Report the session's permission mode.                                        |
| Claude   | `askWhenAutoModeCannotCheck`, `defaultToNo`, `autoModeUnchecked`             | Requests that open on Decline, and calls auto mode could not check.          |
| Claude   | A hook's `agent_id` as the task subagent's `task_id`                         | Native task subagent effort.                                                 |
| opencode | `serve` with `OPENCODE_PASSWORD` Basic auth                                  | A familiar's private server.                                                 |
| opencode | `OPENCODE_CONFIG_CONTENT` agents, `permissions` and `share`                  | The read-only familiar agent.                                                |
| opencode | `OPENCODE_CONFIG_CONTENT` `agents.title.model`, `providers.openrouter.body`  | Titles on the routed model, and OpenRouter's zero-retention request.         |
| opencode | `opencode.db`'s `credential` table and the order opencode lists it in        | Whether OpenRouter is connected, and its stored key.                         |
| opencode | OpenRouter's `/api/v1/credits` and `/api/v1/key`                             | The account balance, and whether the stored key may spend.                   |
| opencode | `XDG_DATA_HOME` and `OPENROUTER_API_KEY` on `serve`                          | A familiar's server on its own database, with the stored key.                |
| opencode | `GET /api/location`                                                          | The project directory a familiar's file tools reach.                         |
| opencode | `POST /api/session`, `/api/session/:id/model`, `/api/session/:id/prompt`     | A familiar's session, model, variant and prompt.                             |
| opencode | The built-in `lmstudio` provider and `providers.lmstudio.body`               | Model discovery, sampling and the response token limit.                      |
| opencode | LM Studio `/api/v1/models`, `/api/v1/chat`, `lms ls`, `lms load`, `lms ps`   | Downloads, loaded instances, context length and idle timeout.                |
| opencode | `GET /api/event` `session.*` events                                          | A familiar's progress, answer and end.                                       |
| opencode | `session.execution.failed` error `type` and `status`                         | A refusal for credits.                                                       |

### Native protocol fixtures

`pnpm exec vitest run test/agents/native-protocol.test.ts test/agents/native-wire.test.ts` runs offline. It replays recorded JSONL through the production adapters and the installed SDK dependency, checks outgoing Codex requests against the generated schema, and retains the separate scripted fixtures for error and race cases. Schema validation checks wire shape; live captures establish the recorded native behavior.

The Claude recording verifies that a result waits for native idle. Its result also acknowledges the original and steered inputs, so scripted fixtures remain responsible for isolating pending-input lifecycle acknowledgements.

Dependabot opens one weekly pull request that bumps the Claude and Codex pins, and a separate one for `@opencode/cli`, which `native:check` doesn't cover. Before taking the opencode update, run these checks with the proposed pin:

1. Run a live OpenRouter familiar and confirm it succeeds.
2. Run a [local familiar](#local-familiars) with distinctive sampling settings and a small response cap in a disposable Witch state directory. Confirm the settings and cap in LM Studio’s request log. Request an answer longer than the cap and verify that a truncated step (`session.step.ended` with `finish: "length"`) fails the familiar with a token-limit report.
3. Set `HOME` to a disposable directory whose `.local/share/opencode/opencode.db` holds several synthetic OpenRouter credentials and unset `XDG_DATA_HOME`. Run `pnpm exec opencode auth export --standalone` from the bump checkout and verify that it marks active the credential [storedKey](src/agents/opencode/connection.ts) reads for that home.

To take the native-runtimes pull request:

1. ci runs typecheck, the replays and the schema guard in [native-pins.test.ts](test/agents/native-pins.test.ts). When the guard fails, `pnpm native:schema`, run with `WITCH_CODEX_EXECUTABLE` unset, writes the pinned Codex's experimental schema over `test/fixtures/native/codex/protocol.schema.json`; compare the diff with the interface table above.
2. Install dependencies in both the bump branch checkout and a separate checkout of `main`. Set `main_checkout` to the path of the `main` checkout. From the bump branch, run `pnpm native:check --runtime "$runtime" --previous-root "$main_checkout" --out "$(mktemp -d -p "$TMPDIR")/check" --allow-account-usage` once with `runtime=claude` and once with `runtime=codex`.
3. From the bump branch, with the account usage confirmed, run `pnpm test:integration:permissions --out <new directory> --allow-account-usage`, with `--out` outside the temporary directories. Step 2 runs its answer checks without [automatic review](docs/rules.md#automatic-review) and the replays check only the request's shape, so this is the step that shows both pinned runtimes still apply it.
4. Recapture fixtures only when a replay or live check fails, as below.
5. After merging, run `/restart` in each open Witch session; [native runtime versions](docs/rules.md#native-runtime-versions) says what a session that hasn't restarted can lose.

Before capturing new evidence, confirm the account usage. Create a task directory under Witch scratch with `mktemp -d -p "$TMPDIR"`. Generate both schema variants into new directories there with the pinned Codex, with `WITCH_CODEX_EXECUTABLE` unset:

```sh
capture_root=$(mktemp -d -p "$TMPDIR" witch-native-XXXXXX)
codex=$(node --import tsx --input-type=module -e "const { nativeExecutable } = await import('./src/agents/executable.ts'); console.log(nativeExecutable('codex'))")
"$codex" app-server generate-json-schema --experimental --out "$capture_root/experimental"
"$codex" app-server generate-json-schema --out "$capture_root/stable"
```

Replay uses one model per runtime. For a partial recapture, pass that runtime's model from the [manifest](test/fixtures/native/manifest.json). To switch to another available model, recapture every scenario for that runtime. Record `basic`, `control`, `background` and `spell` separately, plus `idle-run` for Claude. Use a new output directory each time.

```sh
pnpm test:record-native --runtime codex --model "$codex_model" --scenario basic --out "$capture_root/codex-basic"
pnpm test:record-native --runtime claude --model "$claude_model" --scenario basic --out "$capture_root/claude-basic"
```

The recorder launches the pinned binary unless `--executable` or a [`WITCH_<RUNTIME>_EXECUTABLE` override](docs/rules.md#native-runtime-versions) names another, and `native:check` resolves its candidate the same way; unset the override when capturing or qualifying a package pin. Give the recorder an absolute executable path, since it reads `capture.json`'s version from the name as given, which a bare filename resolves on `PATH`. It creates synthetic projects, requests only their named command approvals, checks file effects and native cleanup replies, and retains raw traffic locally. Codex uses `on-request` approvals with user review and a read-only sandbox. Claude uses project settings, strict MCP configuration and default approvals. These per-process capture settings do not change the user's native configuration. The output's `normalized` directory replaces personal paths, account, machine and installation identity, the login's credential expiry and Claude account spend, cap and utilization in `extra_usage` and `spend` while preserving other protocol fields, values and ID relationships.

Inspect every normalized stream before copying it into `test/fixtures/native/<runtime>/`. Update the manifest from the successful `capture.json` records, including the model and launch arguments, and add the SDK version from the installed package and the date of the capture. Copy only the complete generated experimental `codex_app_server_protocol.schemas.json` to `test/fixtures/native/codex/protocol.schema.json`, byte for byte. Compare the stable and experimental definitions against the adapter's consumed interfaces to refresh the inventory above. Review schema and trace diffs before changing expected results; never fill missing native events by hand. Rerun the focused tests and the normal verification below. Keep raw captures out of Git and remove owned scratch after checking its processes and open files.

For changes to [automatic peer-answer isolation](docs/rules.md#session-coordination), run disposable owner/asker conversations with each real runtime. Retain native input and tool output, attempt a local marker write and a fake connected-tool mutation, verify no prompt or target change, and confirm the answer is stored. Check a subsequent normal owner write, interruption during answer startup, and cleanup of the separate process. A model declining an action without invoking a tool does not establish native enforcement; use the native tool result or verified absence of the mutation capability. Keep synthetic targets and captures under Witch scratch, and never use real connected-service writes for this check.

### Final verification before publication

Before a planned push, verify against a freshly fetched main. Keep this work local; the existing hosted workflow and required checks still run normally.

1. Finish and commit the intended edits in the current branch. Require a clean `git status --short`; preserve unrelated work instead of stashing, resetting or deleting it to pass this gate. Fetch main and merge the exact fetched revision, without rebasing:

   ```sh
   verification_status=$(git status --porcelain) &&
     test -z "$verification_status" &&
     git fetch origin main &&
     verification_base=$(git rev-parse FETCH_HEAD) &&
     verification_collisions=$(witch --merge-collisions "$verification_base" --json) &&
     test "$verification_collisions" = '{"kind":"merge-collisions","paths":[]}' &&
     git merge --no-edit "$verification_base" &&
     git merge-base --is-ancestor "$verification_base" HEAD &&
     verification_head=$(git rev-parse HEAD) &&
     git rev-parse "$verification_head" "$verification_base" "${verification_head}^{tree}"
   ```

   Stop on failure. When the gate stops at the [merge collision check](docs/rules.md#ownership), `$verification_collisions` lists the untracked and ignored files the merge would replace: leave them where they are and report them. An agent in a Witch session runs the same check through its control command. Resolve merge conflicts before continuing, then repeat the gate. The three printed IDs identify the head, included base and tree to check. Use the disposable-copy rule above when checking an installed checkout.

2. Run the checks required by the change, reusing only qualifying results below. Record those IDs alongside each completed command, exit status and log location in a local task record kept outside the checkout or in an ignored path, so the clean-checkout check below still passes. Include dependency installation state, actual Node/pnpm versions, platform and relevant environment or permission settings. Keep records outside the checks' input files; inspect untracked or ignored inputs separately because the tree ID covers only tracked files. Confirm the checked files did not change during the run.

   Reuse a successful result only when that check's complete inputs and environment match. Compare the recorded revision with the candidate, including source, tests, child fixtures, configuration, dependencies and tool versions. Follow the input scope owned by [package.json](package.json), [TypeScript](tsconfig.json), [ESLint](eslint.config.js), [Vitest](vitest.config.ts) and [the build](scripts/build.mjs). Preserve build outputs when the claim depends on them. A different commit with the same tree can reuse results under the same conditions; a docs-only change needs formatting, not another suite run, when the suite's inputs are unchanged. Rerun affected checks when an input changes or a new concern appears; run the full check when the affected scope is uncertain. Failed, interrupted or partial runs cannot establish a successful full check.

3. Immediately before pushing, confirm the recorded head is still current, the checkout is clean and main has not advanced:

   ```sh
   verification_status=$(git status --porcelain) &&
     test -z "$verification_status" &&
     test "$(git rev-parse HEAD)" = "$verification_head" &&
     git fetch origin main &&
     test "$(git rev-parse FETCH_HEAD)" = "$verification_base"
   ```

   A failed fetch stops publication. A changed head or base returns to step 1; compare check inputs before deciding which results need refreshing. Publish the completed change once, without validation-only pushes or hosted reruns. This establishes verification for the recorded base; main can still advance afterward.

## License

Witch's own code and documentation are under [PolyForm Noncommercial 1.0.0](LICENSE.md). A commercial use that needs the copyright holder's permission and that those terms don't grant needs a paid license; open an issue to ask for one. Versions published before this license remain under MIT.

Third-party material keeps its own license: `test/fixtures/native/codex/protocol.schema.json` is the experimental schema generated by the pinned Codex CLI, which OpenAI licenses under [Apache-2.0](third-party/codex/LICENSE) with this [notice](third-party/codex/NOTICE), and `patches/ink@8.0.0.patch` reproduces code from Ink, which is under [MIT](third-party/ink/LICENSE).
