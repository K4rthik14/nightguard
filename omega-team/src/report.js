import { join } from 'node:path';
import { save } from './io.js';

function escape(text) {
  return String(text).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

function markdown(text) {
  return escape(text).replace(/[\\`*_\[\]|]/g, '\\$&').replace(/[\r\n]+/g, ' ');
}

function describe(task) {
  const result = task.result;
  const fields = [`${task.file}:${task.line} — ${task.rule}`, `base ${task.base.slice(0, 12)}`];
  if (task.sonarKey) fields.push(`Sonar ${task.sonarKey}`);
  if (result) {
    fields.push(`Tirion exit ${result.attempt.code}`, `tests ${result.tests}`, `quality gate ${result.gate.status}`);
    if (result.gate.analysisId) fields.push(`analysis ${result.gate.analysisId}`);
    if (result.reason) fields.push(result.reason);
    fields.push(result.attempt.branch, `${task.id}/change.patch`, result.attempt.cwd);
  }
  return fields.join(' · ');
}

export async function report(root, state) {
  const tasks = Object.values(state.tasks);
  const accepted = tasks.filter(task => task.result?.status === 'awaiting approval');
  const rejected = tasks.filter(task => task.result?.status === 'rejected');
  const cloud = Object.values(state.cloud);
  const duration = Math.floor((Date.parse(state.updated) - Date.parse(state.session)) / 1000);
  const summary = [
    `${state.repo} · ${state.running ? 'Running' : 'Stopped'}`,
    `Session ${state.session} – ${state.updated} · Execution duration: ${duration}s`,
    `History since ${state.started} · ${state.scans} scans · ${tasks.length} actionable issues · ${cloud.length} Sonar findings`,
    `${accepted.length} successful repairs · ${rejected.length} rejected · ${tasks.length - accepted.length - rejected.length} pending`,
    `Sonar mode: ${state.latest?.mode ?? 'no successful scan'} · NOT_RUN is not a passing gate. No changes merged.`,
  ];
  const sections = [
    ['Successful repairs awaiting human approval', accepted.map(describe)],
    ['Rejected repairs', rejected.map(describe)],
    ['Pending issues', tasks.filter(task => !task.result).map(describe)],
    ['Discovered SonarQube Cloud issues', cloud.map(issue =>
      `${issue.key} · ${issue.rule} · ${issue.file}:${issue.line ?? '-'} · ${issue.message} · ${issue.task ?? 'manual review'}`)],
    ['Unmodified target tests', state.baselines.map(run =>
      `${run.at} · ${run.base.slice(0, 12)} · ${run.code === 0 ? 'PASS' : `FAIL (${run.code})`} · ${run.file}`)],
    ['Skipped syntax (latest scan)', state.latest?.skipped ?? []],
    ['Recovery events', state.recoveries], ['Execution errors', state.errors],
  ];
  const title = 'NightGuard — morning report';
  const md = [`# ${title}`, ...summary.map(markdown)];
  const html = [`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
    <title>${title}</title><style>
    body{font:16px/1.6 system-ui;color:#172536;background:#f3f6fb;max-width:68rem;margin:auto;padding:2rem;overflow-wrap:anywhere}
    header,section{padding:1rem 1.5rem;margin-bottom:1rem;background:white;border-radius:12px}
    header{background:#10263c;color:white}h1{color:#84efcb}h2{font-size:1.15rem}li{margin:.7rem 0}
    </style><body><header><h1>${title}</h1>${summary.map(line => `<p>${escape(line)}</p>`).join('')}</header>`];
  for (const [heading, items] of sections) {
    const rows = items.length ? items : ['None'];
    md.push(`## ${heading}`, rows.map(row => `- ${markdown(row)}`).join('\n'));
    html.push(`<section><h2>${heading}</h2><ul>${rows.map(row => `<li>${escape(row)}</li>`).join('')}</ul></section>`);
  }
  html.push('</body></html>');
  await save(join(root, 'morning.md'), md.join('\n\n') + '\n');
  await save(join(root, 'morning.html'), html.join('\n'));
}
