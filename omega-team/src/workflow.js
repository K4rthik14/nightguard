import { FileOmegaDurableTaskJournalStore, runOmegaDurableTaskEpoch, withFileStoreLock } from '@future-agi/omega-core';
import { mkdir, rm, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { checkout, inspector, repairer, verifier } from './agents.js';
import { load, log, now, save } from './io.js';
import { report } from './report.js';

async function exclusive(root, run) {
  // Omega's short file lock serializes ownership changes, not hours of CLI work.
  const owner = join(root, 'worker.json');
  await withFileStoreLock(owner, 'NightGuard', async () => {
    const old = await load(owner);
    if (old && alive(old.pid)) throw new Error(`Worker ${old.pid} is already running`);
    await save(owner, { pid: process.pid });
  });
  try {
    return await run();
  } finally {
    await unlink(owner);
  }
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error.code !== 'ESRCH') throw error;
    return false;
  }
}

async function processTask(config, task, state) {
  const { root } = config;
  const folder = join(root, task.id);
  await mkdir(folder, { recursive: true });
  const journal = new FileOmegaDurableTaskJournalStore(join(folder, 'omega.jsonl'));
  const activity = (stepId, work) => ({
    stepId, stepKind: 'activity',
    async handler({ priorResults }) {
      const path = join(folder, `${stepId}.json`);
      const saved = await load(path);
      if (saved) {
        await log(root, stepId, 'reused', { id: task.id });
        return { result: saved };
      }
      await log(root, stepId, 'started', { id: task.id });
      const result = await work(priorResults);
      await save(path, result);
      await log(root, stepId, 'completed', { id: task.id, outcome: result.status ?? result.code });
      return { result };
    },
  });
  const receipt = await runOmegaDurableTaskEpoch({
    taskId: task.id, epochId: 'nightguard-v1', journal, claimLeaseMs: 1200000,
    // exclusive() has established that no other local driver owns this task journal.
    takeOverStepIds: task.interrupted ? ['repair', 'verify'] : [],
    steps: [
      activity('repair', () => repairer(config, task, folder)),
      activity('verify', prior => verifier(config, task, folder, prior.repair)),
    ],
  });
  const [repair, verify] = receipt.steps;
  if (receipt.counts.replayed) {
    const message = `${task.id}: Omega replayed ${receipt.counts.replayed} saved step(s)`;
    state.recoveries.push(`${now()} ${message}`);
    await log(root, 'omega', 'replayed', { message });
  }
  if (receipt.status !== 'succeeded') throw new Error(receipt.steps.at(-1).error ?? receipt.summary);
  return { ...verify.result, attempt: repair.result, finished: now() };
}

async function discover(config, state) {
  await log(config.root, 'inspector', 'started');
  const { base, tasks, cloud, skipped } = await inspector(config.repo, config.sonar);
  state.scans++;
  state.latest = { base, at: now(), skipped, mode: config.sonar.mode };
  for (const issue of cloud) state.cloud[issue.key] = issue;
  for (const task of tasks) state.tasks[task.id] ??= task;
  await log(config.root, 'inspector', 'completed', { base, actionable: tasks.length, cloud: cloud.length, skipped });
}

// Re-check the unmodified target on new revisions and hourly, even if the queue is empty.
async function regression(config, state) {
  const { base } = state.latest;
  const previous = state.baselines.at(-1);
  if (previous?.base === base && Date.now() - Date.parse(previous.at) < 3600000) return;
  await log(config.root, 'baseline', 'started', { base });
  const cwd = await checkout(config.repo, config.root, 'nightguard/baseline', base);
  try {
    const [bin, ...args] = config.test;
    const tests = await config.run(cwd, bin, args, 300000);
    const file = `baseline-${Date.now()}.json`;
    const record = { base, at: now(), code: tests.code, file };
    await save(join(config.root, file), tests);
    state.baselines.push(record);
    await log(config.root, 'baseline', 'completed', record);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}

async function checkpoint(config, state) {
  state.updated = now();
  await save(join(config.root, 'state.json'), state);
  await report(config.root, state);
}

async function drain(config, state, stop) {
  for (const task of Object.values(state.tasks)) {
    if (stop()) break;
    if (task.result) continue;
    task.interrupted = Boolean(task.started);
    if (task.interrupted) {
      state.recoveries.push(`${now()} Resuming ${task.id}`);
      await log(config.root, 'workflow', 'resuming', { id: task.id });
    }
    task.started = now();
    await checkpoint(config, state);
    try {
      task.result = await processTask(config, task, state);
    } catch (error) {
      await failure(config, state, task.id, error);
    }
    await checkpoint(config, state);
  }
}

async function failure(config, state, step, error) {
  const message = `${now()} ${step}: ${error.message}`;
  state.errors.push(message);
  await log(config.root, step, 'failed', { message });
  console.error(message);
}

export async function runTeam(config, signal, sleep = delay) {
  await mkdir(config.root, { recursive: true, mode: 0o700 });
  return exclusive(config.root, async () => {
    const state = await load(join(config.root, 'state.json')) ?? {
      repo: config.repo, started: now(), scans: 0, tasks: {}, cloud: {}, errors: [], recoveries: [],
    };
    state.baselines ??= [];
    const errorsBefore = state.errors.length;
    const deadline = Date.now() + config.duration;
    const stop = () => signal?.aborted || (config.continuous && Date.now() >= deadline);
    if (state.running) state.recoveries.push(`${now()} Restart after interruption at ${state.updated}`);
    state.running = true;
    state.session = now();
    await log(config.root, 'workflow', 'started', { continuous: config.continuous });
    await checkpoint(config, state);
    do {
      try {
        await discover(config, state);
      } catch (error) {
        await failure(config, state, 'inspector', error);
      }
      await checkpoint(config, state);
      await drain(config, state, stop);
      if (!config.continuous || stop()) break;
      if (state.latest) {
        try {
          await regression(config, state);
        } catch (error) {
          await failure(config, state, 'baseline', error);
        }
        await checkpoint(config, state);
      }
      if (stop()) break;
      await sleep(Math.min(config.interval, deadline - Date.now()), undefined, { signal }).catch(error => {
        if (error.name !== 'AbortError') throw error;
      });
    } while (!stop());
    state.running = false;
    await log(config.root, 'workflow', 'stopped', { scans: state.scans });
    await checkpoint(config, state);
    return { state, failed: state.errors.length > errorsBefore };
  });
}
