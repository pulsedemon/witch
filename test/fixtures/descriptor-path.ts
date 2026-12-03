import { readlinkSync } from 'node:fs';

/** the path a Linux `/proc/self/fd/<fd>/<name>` open names, which `openWithoutSymlinks` uses for each step. */
export function descriptorPath(path: string): string {
  const match = /^\/proc\/self\/fd\/(\d+)\/(.+)$/.exec(path);

  return match
    ? `${readlinkSync(`/proc/self/fd/${match[1]}`)}/${match[2]}`
    : path;
}
