/** runs `run` with every perl it spawns loading `module` from `directory` first, and with `environment` set. */
export async function preloaded<T>(
  directory: string,
  module: string,
  run: () => Promise<T>,
  environment: Record<string, string> = {},
): Promise<T> {
  const set = { PERL5LIB: directory, PERL5OPT: `-M${module}`, ...environment };

  const previous = Object.keys(set).map(
    (key) => [key, process.env[key]] as const,
  );

  try {
    Object.assign(process.env, set);

    return await run();
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}
