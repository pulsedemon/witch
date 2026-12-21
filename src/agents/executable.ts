import { accessSync, constants, readdirSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/** an executable regular file, checked at the path as given. */
export function launchable(path: string): boolean {
  try {
    if (!statSync(path).isFile()) return false;

    accessSync(path, constants.X_OK);

    return true;
  } catch {
    return false;
  }
}

const witchRoot = fileURLToPath(new URL('../..', import.meta.url)).replace(
  /\/$/,
  '',
);

const opencode = (root: string, platform: string) =>
  `${root}/node_modules/@opencode/cli/../cli-${platform}/bin/opencode`;

/** each runtime's binary inside its pinned package for a `platform` such as `darwin-arm64`, before the launchable check. */
const pinned: Readonly<
  Record<string, (root: string, platform: string) => string | undefined>
> = {
  claude: (root, platform) =>
    `${root}/node_modules/@anthropic-ai/claude-agent-sdk/../claude-agent-sdk-${platform}/claude`,
  codex: (root, platform) => {
    const vendor = `${root}/node_modules/@openai/codex/../codex-${platform}/vendor`;
    let triples: string[];

    try {
      triples = readdirSync(vendor);
    } catch {
      return undefined;
    }

    return triples.length === 1
      ? `${vendor}/${triples[0]}/bin/codex`
      : undefined;
  },
  opencode,
  // local familiars run the pinned opencode against a model server on this machine
  local: opencode,
};

/**
 * the native binary bundled with Witch's pinned dependency, or the `WITCH_<RUNTIME>_EXECUTABLE` override when set.
 * the path keeps `..` after pnpm's package link so it names the installed version at each launch; launch its
 * `realpathSync.native`, since Codex started through the `..` fails its turns. `path.join` would collapse the `..`.
 */
export function nativeExecutable(
  runtime: string,
  {
    environment = process.env,
    root = witchRoot,
  }: { environment?: NodeJS.ProcessEnv; root?: string } = {},
): string | undefined {
  const override = environment[`WITCH_${runtime.toUpperCase()}_EXECUTABLE`];

  if (override !== undefined)
    return launchable(override) ? override : undefined;

  const path = pinned[runtime]?.(root, `${process.platform}-${process.arch}`);

  return path && launchable(path) ? path : undefined;
}

/** the pinned Claude binary for workspace familiars, only while `WITCH_EXPERIMENTAL_FAMILIAR_LAUNCH=1` opts in; ignores the executable override. */
export function workspaceFamiliarExecutable({
  environment = process.env,
  root,
}: { environment?: NodeJS.ProcessEnv; root?: string } = {}):
  string | undefined {
  return environment.WITCH_EXPERIMENTAL_FAMILIAR_LAUNCH === '1'
    ? nativeExecutable('claude', { environment: {}, root })
    : undefined;
}
