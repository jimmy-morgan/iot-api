/* global console, process, setInterval, setTimeout */
// Runs onShutdown in its own process, so tests can observe the exit code; Node strips the TypeScript types.
import { onShutdown } from '../../src/lib/shutdown.ts';

const mode = process.argv[2];
const log = (level) => (fields, message) =>
  console.log(JSON.stringify(typeof fields === 'string' ? { level, message: fields } : { level, fields, message }));
let calls = 0;

setInterval(() => {}, 1000);
onShutdown(
  { info: log('info'), error: log('error') },
  async () => {
    calls++;
    console.log(JSON.stringify({ close: calls }));
    if (mode === 'fail') throw new Error('cleanup failed');
    if (mode === 'hang') return new Promise(() => {});
    if (mode === 'slow') await new Promise((resolve) => setTimeout(resolve, 200));
  },
  500,
);
console.log('ready');
