# Witch for macOS

## Install

Keep the entire directory together on a Mac with the same architecture as the build. Git 2.43 or newer and macOS's system Perl are required. Witch includes Node and the three agent CLIs. Projects using `--spawn` with a pnpm lockfile still need pnpm on PATH.

Add the following line to your shell startup file (for example, `~/.zshrc`), using the absolute path to this package. Open a new terminal or Ghostty tab and run `witch --help`. Only add the `bin` directory.

```sh
export PATH="/absolute/path/to/witch-package/bin:$PATH"
```

From the package directory, sign in to the agents you use. Existing native CLI logins are shared.

```sh
agents/codex login
agents/claude auth login
```

Connecting OpenRouter authorizes Witch to send task context for every familiar it routes there, including plan and code reviews, without prompting for each launch. Usage is billed to your OpenRouter credits. Choose "ZDR only" for "All other models" in OpenRouter's privacy settings before running `agents/opencode auth login`.

Run `witch` in your project. Witch keeps conversations and memory in `~/.witch` by default. If an executable goes missing, replace the entire package with a fresh build and update PATH. Restart Witch from the new package. Package installs do not rebuild from Git.
