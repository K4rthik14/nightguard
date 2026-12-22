import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { command } from './io.js';

const host = 'https://sonarcloud.io';

export function sonarCloud(env, request = fetch, run = command) {
  const { SONAR_TOKEN: token, SONAR_PROJECT_KEY: project, SONAR_ORGANIZATION: organization } = env;
  const mode = env.SONAR_MODE || 'off';
  if (!['off', 'discover', 'verify'].includes(mode)) throw new Error('Invalid SONAR_MODE');
  if (mode !== 'off' && !(token && project && organization)) {
    throw new Error('SonarCloud requires SONAR_TOKEN, SONAR_PROJECT_KEY and SONAR_ORGANIZATION');
  }

  async function api(path, params) {
    const response = await request(`${host}/api/${path}?${new URLSearchParams(params)}`, {
      headers: { Authorization: `Bearer ${token}` }, redirect: 'error', signal: AbortSignal.timeout(20000),
    });
    if (!response.ok) throw new Error(`SonarCloud ${path}: HTTP ${response.status}`);
    return response.json();
  }

  async function discover() {
    if (mode === 'off') return [];
    const issues = [];
    for (let p = 1; p <= 100; p++) {
      const params = { componentKeys: project, organization, resolved: false, ps: 100, p };
      if (env.SONAR_BRANCH) params.branch = env.SONAR_BRANCH;
      const page = await api('issues/search', params);
      for (const item of page.issues) {
        const { key, rule, type, severity, component, line, message } = item;
        const file = component.startsWith(`${project}:`) ? component.slice(project.length + 1) : component;
        issues.push({ key, rule, type, severity, file, line, message });
      }
      if (!page.issues.length || issues.length >= page.paging.total) break;
    }
    return issues;
  }

  async function gate(cwd, branch, folder) {
    if (mode !== 'verify') return { status: 'NOT_RUN' };
    const metadata = join(folder, `scanner-${crypto.randomUUID()}.txt`);
    const result = await run(cwd, 'sonar-scanner', [
      `-Dsonar.host.url=${host}`, `-Dsonar.projectKey=${project}`, `-Dsonar.organization=${organization}`,
      `-Dsonar.branch.name=${branch}`, `-Dsonar.scanner.metadataFilePath=${metadata}`,
      `-Dsonar.working.directory=${join(folder, 'scanner-work')}`,
    ], 300000, { SONAR_TOKEN: token });
    if (result.code !== 0) throw new Error(`sonar-scanner failed (${result.code})`);
    const id = /^ceTaskId=([\w-]+)\r?$/m.exec(await readFile(metadata, 'utf8'))?.[1];
    if (!id) throw new Error('Missing scanner task ID');
    for (let poll = 0; poll < 60; poll++) {
      const { task } = await api('ce/task', { id });
      if (task.status === 'SUCCESS' && task.analysisId) {
        const { analysisId } = task;
        const { projectStatus } = await api('qualitygates/project_status', { analysisId });
        return { status: projectStatus.status ?? 'UNKNOWN', analysisId, id };
      }
      if (!['PENDING', 'IN_PROGRESS'].includes(task.status)) throw new Error(`Scanner task: ${task.status}`);
      await delay(5000);
    }
    throw new Error('SonarCloud analysis timed out');
  }
  return { mode, project, discover, gate };
}
