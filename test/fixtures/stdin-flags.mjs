// sets fd 0's O_NONBLOCK and O_APPEND to the given bits, if any, and prints its flags
import { constants, writeSync } from 'node:fs';
import { createRequire } from 'node:module';

// importing node:process would read the stdio getters, which make piped stdio nonblocking
const { process } = globalThis;
const { fcntlSync } = createRequire(import.meta.url)('fs-ext');
const watched = constants.O_NONBLOCK | constants.O_APPEND;
const [bits] = process.argv.slice(2);

if (bits !== undefined)
  fcntlSync(0, 4, (fcntlSync(0, 3) & ~watched) | Number(bits));

writeSync(1, `${fcntlSync(0, 3) & watched}\n`);
// Node's exit would put back the O_NONBLOCK state fd 0 had when this started
process.execve('/bin/sh', ['sh', '-c', 'exit 0'], {});
