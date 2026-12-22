import { realpath } from 'node:fs/promises';
import { resolve } from 'node:path';
import { command, git, hash } from './io.js';
import { sonarCloud } from './sonar.js';
import { runTeam } from './workflow.js';

function number(value, fallback, min, max) {
  const result = Number(value || fallback);
  if (!Number.isFinite(result) || result < min || result > max) {
    throw new Error(`Expected a number between ${min} and ${max}`);
  }
  return result;
}

const env = process.env;
const repo = await realpath(env.TARGET_REPO || 'runs/sample');
if (await realpath((await git(repo, 'rev-parse', '--show-toplevel')).trim()) !== repo) {
  throw new Error('TARGET_REPO must be the root of a Git checkout');
}
const test = JSON.parse(env.TEST_ARGV || '["npm","test"]');
if (!Array.isArray(test) || !test.length || !test.every(arg => typeof arg === 'string' && arg)) {
  throw new Error('TEST_ARGV must be a nonempty JSON array of strings');
}
const config = {
  repo, root: resolve('runs', hash(repo)), test, tirion: env.TIRION_BIN || 'tirion',
  run: command, sonar: sonarCloud(env), continuous: process.argv.includes('--continuous'),
  duration: number(env.RUN_HOURS, 6, 6, 168) * 3600000,
  interval: number(env.POLL_SECONDS, 300, 1, 3600) * 1000,
};
const controller = new AbortController();
for (const event of ['SIGINT', 'SIGTERM']) process.once(event, () => controller.abort());
console.log(`NightGuard: ${repo}\nReports and checkpoints: ${config.root}`);
const { state, failed } = await runTeam(config, controller.signal);
console.log(`${state.scans} scans; ${Object.keys(state.tasks).length} unique tasks. Review morning.html.`);
if (failed) process.exitCode = 1;
