import assert from 'node:assert/strict';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { command, git, load, save } from '../src/io.js';
import { candidates } from '../src/inspect.js';
import { sonarCloud } from '../src/sonar.js';
import { runTeam } from '../src/workflow.js';

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'nightguard-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const repo = join(dir, 'shop');
  await cp('sample', repo, { recursive: true });
  await git(repo, 'init', '-b', 'main');
  await git(repo, 'add', '.');
  await commit(repo);
  const calls = [];
  async function run(cwd, bin, args, timeout) {
    if (bin !== 'tirion') return command(cwd, bin, args, timeout);
    assert.ok(args.includes('fail-on-ask'));
    const [, file, line] = /In (\S+) remove only line (\d+)/.exec(args.at(-1));
    calls.push(file);
    assert.equal(await git(cwd, 'remote'), '');
    const path = join(cwd, file);
    const lines = (await readFile(path, 'utf8')).split('\n');
    await writeFile(path, lines.toSpliced(Number(line) - 1, 1).join('\n'));
    return { code: 0, durationMs: 1, stdout: 'test double', stderr: '' };
  }
  return { repo, root: join(dir, 'runs'), run, calls, sonar: sonarCloud({}), tirion: 'tirion',
    test: [process.execPath, '--test'], duration: 21600000, interval: 300000 };
}

function commit(repo) {
  return git(repo, '-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'Test fixture');
}

test('isolated repairs, real tests, report, deduplication and durable replay after lost outer state', async t => {
  const cfg = await fixture(t);
  const { state } = await runTeam(cfg);
  const tasks = Object.values(state.tasks);
  assert.equal(tasks.length, 2);
  for (const task of tasks) {
    assert.equal(task.result.status, 'awaiting approval');
    assert.equal(task.result.tests, 'PASS');
    assert.equal(task.result.gate.status, 'NOT_RUN');
    assert.match(await readFile(join(cfg.root, task.id, 'change.patch'), 'utf8'), /diff --git/);
    assert.equal((await git(task.result.attempt.cwd, 'branch', '--show-current')).trim(), `nightguard/${task.id}`);
  }
  assert.equal(await git(cfg.repo, 'status', '--porcelain'), '');
  assert.equal(await git(cfg.repo, 'branch', '--show-current'), 'main\n');
  delete tasks[0].result;
  state.running = true;
  await save(join(cfg.root, 'state.json'), state);
  const resumed = await runTeam(cfg);
  assert.match(resumed.state.recoveries.join('\n'), /Omega replayed 2/);
  assert.equal(cfg.calls.length, 2);
  for (const name of ['morning.md', 'morning.html']) {
    const report = await readFile(join(cfg.root, name), 'utf8');
    assert.match(report, /2 successful repairs/);
    assert.match(report, /Omega replayed/);
  }
});

test('new process replays only repair after verification crashes mid-step', async t => {
  const cfg = await fixture(t);
  const crash = await command(process.cwd(), process.execPath, ['test/interrupted.js', cfg.repo, cfg.root]);
  assert.equal(crash.code, 92, crash.stderr);
  const { state, failed } = await runTeam(cfg);
  assert.equal(failed, false);
  assert.deepEqual(cfg.calls, ['pricing.js']);
  assert.match(state.recoveries.join('\n'), /Omega replayed 1 saved step/);
  assert.ok(Object.values(state.tasks).every(task => task.result.tests === 'PASS'));
});

test('rejects unrelated files and out-of-scope edits before running tests', async t => {
  const cfg = await fixture(t);
  const original = cfg.run;
  cfg.run = async (...args) => {
    const result = await original(...args);
    const file = cfg.calls.length === 1 ? 'other.js' : cfg.calls.at(-1);
    await writeFile(join(args[0], file), 'throw new Error();');
    return result;
  };
  const { state } = await runTeam(cfg);
  const results = Object.values(state.tasks).map(task => task.result);
  assert.match(results[0].reason, /one unstaged change/);
  assert.match(results[1].reason, /allowed deletion/);
  assert.ok(results.every(item => item.status === 'rejected' && item.tests === 'NOT_RUN'));
});

test('CLI failures and failing target tests are never successes', async t => {
  const cfg = await fixture(t);
  const original = cfg.run;
  cfg.run = async (...args) => {
    if (args[1] === 'tirion' && !cfg.calls.length) {
      cfg.calls.push('failed');
      return { code: 3, durationMs: 1 };
    }
    return original(...args);
  };
  cfg.test = [process.execPath, '-e', 'process.exit(2)'];
  const { state } = await runTeam(cfg);
  const [first, second] = Object.values(state.tasks);
  assert.match(first.result.reason, /Tirion exited 3/);
  assert.equal(second.result.tests, 'FAIL (2)');
  assert.equal(second.result.status, 'rejected');
  assert.equal((await load(join(cfg.root, second.id, 'tests.json'))).code, 2);
});

test('continuous mode discovers new committed work without repeating earlier tasks', async t => {
  const cfg = await fixture(t);
  cfg.continuous = true;
  const controller = new AbortController();
  let cycles = 0;
  const { state } = await runTeam(cfg, controller.signal, async ms => {
    assert.equal(ms, cfg.interval);
    if (++cycles === 2) return controller.abort();
    await writeFile(join(cfg.repo, 'added.js'), 'debugger;\nexport const a = 1;\n');
    await git(cfg.repo, 'add', 'added.js');
    await commit(cfg.repo);
  });
  assert.equal(state.scans, 2);
  assert.deepEqual(state.baselines.map(item => item.code), [0, 0]);
  assert.deepEqual(cfg.calls, ['inventory.js', 'pricing.js', 'added.js']);
});

test('Cloud findings are prioritized; gates use the scanner analysis, never project status', async t => {
  const cfg = await fixture(t);
  const env = { SONAR_MODE: 'verify', SONAR_PROJECT_KEY: 'shop', SONAR_ORGANIZATION: 'org', SONAR_TOKEN: 'fixture' };
  const scans = [];
  const scan = async (cwd, bin, args, timeout, secrets) => {
    assert.equal(bin, 'sonar-scanner');
    assert.equal(secrets.SONAR_TOKEN, env.SONAR_TOKEN);
    assert.ok(args.some(arg => arg.startsWith('-Dsonar.branch.name=nightguard/')));
    const path = args.find(arg => arg.startsWith('-Dsonar.scanner.metadataFilePath=')).split('=')[1];
    scans.push(cwd);
    await writeFile(path, `ceTaskId=task-${scans.length}\n`);
    return { code: 0 };
  };
  const api = async (url, options) => {
    const { pathname, searchParams } = new URL(url);
    assert.equal(options.headers.Authorization, 'Bearer fixture');
    if (pathname === '/api/issues/search') {
      assert.equal(searchParams.get('componentKeys'), 'shop');
      assert.equal(searchParams.get('resolved'), 'false');
      return Response.json({ paging: { total: 1 }, issues: [{ key: 'abc', component: 'shop:pricing.js',
        type: 'CODE_SMELL', line: 2, severity: 'MINOR', message: '<script>example</script>', rule: 'debugger' }] });
    }
    if (pathname === '/api/ce/task') {
      assert.equal(searchParams.get('id'), `task-${scans.length}`);
      return Response.json({ task: { status: 'SUCCESS', analysisId: `analysis-${scans.length}` } });
    }
    assert.equal(pathname, '/api/qualitygates/project_status');
    assert.equal(searchParams.get('analysisId'), `analysis-${scans.length}`);
    return Response.json({ projectStatus: { status: scans.length === 1 ? 'ERROR' : 'OK' } });
  };
  cfg.sonar = sonarCloud(env, api, scan);
  const { state } = await runTeam(cfg);
  assert.deepEqual(cfg.calls, ['pricing.js', 'inventory.js']);
  const [first, second] = Object.values(state.tasks);
  assert.equal(first.result.status, 'rejected');
  assert.equal(first.result.gate.status, 'ERROR');
  assert.equal(second.result.status, 'awaiting approval');
  assert.equal(second.result.gate.analysisId, 'analysis-2');
  const html = await readFile(join(cfg.root, 'morning.html'), 'utf8');
  assert.doesNotMatch(html, /<script>/);
  assert.match(html, /&lt;script&gt;/);
});

test('unavailable required gate fails closed without a fabricated result', async t => {
  const cfg = await fixture(t);
  cfg.sonar = { mode: 'verify', discover: async () => [], gate: async () => { throw new Error('offline'); } };
  const { state } = await runTeam(cfg);
  for (const { result } of Object.values(state.tasks)) {
    assert.equal(result.status, 'rejected');
    assert.equal(result.gate.status, 'UNAVAILABLE');
  }
});

test('parser excludes string contents, mandatory bodies and semantic changes', () => {
  assert.deepEqual(candidates('a.js', 'const s = `\ndebugger;\n`;\nwhile (false)\n;\n'), []);
  assert.deepEqual(candidates('a.js', 'foo()\n;\n(bar)()'), []);
  assert.deepEqual(candidates('a.js', 'debugger;\n"use strict";'), []);
});
