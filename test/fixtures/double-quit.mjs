// turns the first SIGINT into two quit requests in one dispatch, so the second arrives while the first quit is still closing,
// and never lets a prompt history append finish, so a quit that waits for it can't exit
import files from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import process from 'node:process';

let again = false;

process.on('SIGINT', () => {
  if (again) return;

  again = true;
  process.emit('SIGINT');
});

const open = files.open;

files.open = async (path, ...rest) => {
  if (String(path).endsWith('/prompts.jsonl')) await new Promise(() => {});

  return open(path, ...rest);
};

syncBuiltinESMExports();
