import process from 'node:process';
import { readFileSync, writeSync } from 'node:fs';
import files from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { basename } from 'node:path';

const open = files.open;
const report = process.argv[process.argv.indexOf('--report-file') + 1];

files.open = async (file, ...args) => {
  const handle = await open(file, ...args);

  // rejects at once, so the wrapper's usage deadline can't settle the save first
  // a first save writes its record into a draft named after the ledger
  if (/^usage\.jsonl(\.[0-9a-f-]{36})?$/.test(basename(file)))
    handle.write = async () => {
      // the report as the write began, to show the answer was already published
      const published = JSON.stringify(readFileSync(report, 'utf8'));
      writeSync(2, `usage write refused after ${published}\n`);

      throw new Error('usage write refused');
    };

  return handle;
};

syncBuiltinESMExports();
