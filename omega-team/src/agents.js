import { agent, runAgent } from '@future-agi/omega-sdk';
import { lstat, mkdtemp, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { inspect } from './inspect.js';
import { git, hash, save } from './io.js';

// Keep full diffs, logs and repository contents out of model context and SDK traces.
function localAgent(name, instructions, work) {
  return async (...args) => {
    let output;
    const model = {
      id: `local-${name}`, supports: ['text'],
      async generate() {
        output ??= work(...args);
        await output;
        return { content: `${name} finished` };
      },
    };
    const spec = agent({ name, instructions, model: model.id });
    await runAgent(spec, instructions, { providers: [model] });
    if (!output) throw new Error(`${name} did not execute`);
    return output;
  };
}

export const inspector = localAgent('Inspector', 'Find low-risk maintenance tasks in committed source.', inspect);

export async function checkout(repo, folder, branch, base) {
  const cwd = await mkdtemp(join(folder, 'checkout-'));
  await git(folder, 'clone', '--quiet', '--no-local', '--no-checkout', '--', repo, cwd);
  await git(cwd, 'switch', '-c', branch, base);
  await git(cwd, 'remote', 'remove', 'origin');
  return cwd;
}

async function repair(config, task, folder) {
  const branch = `nightguard/${task.id}`;
  const cwd = await checkout(config.repo, folder, branch, task.base);
  const prompt = [
    `In ${task.file} remove only line ${task.line}, the standalone ${task.rule} (${task.text}).`,
    'Delete the entire line. Preserve all other bytes. Do not reformat, edit other files, run shell commands,',
    'commit, push, merge or install anything. Use file tools only. The caller runs the tests.',
  ].join(' ');
  const result = await config.run(cwd, config.tirion, [
    '--mode', 'build', '--access', 'workspace', '--prompt-permission-mode', 'fail-on-ask',
    '--timeout', '300', '--prompt', prompt,
  ], 315000);
  await save(join(folder, 'tirion.json'), result);
  const diff = await git(cwd, 'diff', '--no-ext-diff', '--binary', task.base, '--');
  await save(join(folder, 'change.patch'), diff);
  return { cwd, branch, code: result.code, durationMs: result.durationMs, patchHash: hash(diff) };
}

export const repairer = localAgent('Repair', 'Request one bounded repair from headless Tirion.', repair);

async function checkPatch(task, attempt) {
  const { cwd, branch } = attempt;
  if ((await git(cwd, 'branch', '--show-current')).trim() !== branch ||
      (await git(cwd, 'rev-parse', 'HEAD')).trim() !== task.base) throw new Error('Branch or base changed');
  const status = await git(cwd, 'status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignored=matching');
  if (status !== ` M ${task.file}\0`) throw new Error('Expected one unstaged change and no additional files');
  const path = join(cwd, task.file);
  if (!(await lstat(path)).isFile() || (await git(cwd, 'diff', '--summary', task.base))) {
    throw new Error('File type or permissions changed');
  }
  if (hash(await readFile(path)) !== task.expected) throw new Error('Edit did not match the allowed deletion');
  const patch = await git(cwd, 'diff', '--no-ext-diff', '--binary', task.base, '--');
  if (!patch || hash(patch) !== attempt.patchHash) throw new Error('Patch changed during verification');
  await git(cwd, 'diff', '--check', task.base, '--');
}

async function verify(config, task, folder, attempt) {
  const result = { status: 'rejected', tests: 'NOT_RUN', gate: { status: 'NOT_RUN' } };
  try {
    if (attempt.code !== 0) throw new Error(`Tirion exited ${attempt.code}`);
    await checkPatch(task, attempt);
    const [executable, ...args] = config.test;
    const tests = await config.run(attempt.cwd, executable, args, 300000);
    await save(join(folder, 'tests.json'), tests);
    result.tests = tests.code === 0 ? 'PASS' : `FAIL (${tests.code})`;
    if (tests.code !== 0) throw new Error('Target tests failed');
    await checkPatch(task, attempt);
    if (config.sonar.mode === 'verify') {
      result.gate = { status: 'UNAVAILABLE' };
      result.gate = await config.sonar.gate(attempt.cwd, attempt.branch, folder);
      if (result.gate.status !== 'OK') throw new Error('Quality gate not passed');
      await checkPatch(task, attempt);
    }
    result.status = 'awaiting approval';
  } catch (error) {
    result.reason = error.message;
  }
  return result;
}

export const verifier = localAgent('Verification', 'Check scope, tests and the configured quality gate.', verify);
