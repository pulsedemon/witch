import { mock } from 'node:test';
import { StateStore } from '../../src/persistence/store.js';

const store = await StateStore.open(process.argv[2]!);
const files = await store.claim(process.argv[3]!);
const kind = process.argv[4] === 'tool' ? 'tool' : 'assistant';
const update = { id: 'stream', kind, cwd: '/project', done: false } as const;
process.stdin.resume();
mock.timers.enable({ apis: ['setTimeout'] });

const written = Promise.all([
  files.append({ ...update, text: 'first' }),
  files.append({ ...update, text: 'second' }),
]);

mock.timers.tick(100);
await written;
process.stdout.write('written\n');
