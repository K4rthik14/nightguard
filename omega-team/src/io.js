import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFile, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export const hash = value => createHash('sha256').update(value).digest('hex').slice(0, 24);
export const now = () => new Date().toISOString();

export async function save(path, value) {
  const text = typeof value === 'string' ? value : JSON.stringify(value, null, 2);
  await writeFile(`${path}.tmp`, text, { flush: true, mode: 0o600 });
  await rename(`${path}.tmp`, path);
}

export async function load(path) {
  try {
    return JSON.parse(await readFile(path, 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return null;
  }
}

export function log(root, step, event, detail = {}) {
  const record = { timestamp: now(), step, event, ...detail };
  return appendFile(join(root, 'events.jsonl'), JSON.stringify(record) + '\n', { flush: true });
}

// Always use argv, never interpolate a repository name or issue into shell code.
export function command(cwd, file, args, timeout = 60000, extra = {}) {
  const env = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
  for (const key of Object.keys(env)) {
    if (/^(SONAR_|GIT_(DIR|WORK_TREE|INDEX_FILE|COMMON_DIR))/.test(key)) delete env[key];
  }
  const start = Date.now();
  return new Promise(resolve => {
    const child = execFile(file, args, {
      cwd, env: { ...env, ...extra }, timeout, killSignal: 'SIGKILL', maxBuffer: 8 * 1024 ** 2,
    }, (error, stdout, stderr) => {
      resolve({ code: error ? error.code ?? error.signal ?? 'failed' : 0, stdout, stderr,
        durationMs: Date.now() - start });
    });
    child.stdin.end();
  });
}

export async function git(cwd, ...args) {
  const result = await command(cwd, 'git', args);
  if (result.code !== 0) throw new Error(`git ${args[0]} failed (${result.code}): ${result.stderr.slice(0, 300)}`);
  return result.stdout;
}
