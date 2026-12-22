import { parse } from 'acorn';
import { git, hash } from './io.js';

function* blocks(node) {
  if (!node?.type) return;
  // Never remove the required body of e.g. `while (waiting);` or `if (x) debugger;`.
  if (['Program', 'BlockStatement'].includes(node.type)) yield node;
  for (const child of Object.values(node)) {
    if (Array.isArray(child)) {
      for (const item of child) yield* blocks(item);
    } else if (child?.type) yield* blocks(child);
  }
}

function syntax(source) {
  const options = { ecmaVersion: 'latest', locations: true };
  try {
    return parse(source, { ...options, sourceType: 'module' });
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return parse(source, { ...options, sourceType: 'commonjs' });
  }
}

export function candidates(file, source) {
  const tasks = [];
  const lines = source.split('\n');
  for (const node of Array.from(blocks(syntax(source))).flatMap(block => block.body)) {
    if (!['DebuggerStatement', 'EmptyStatement'].includes(node.type)) continue;
    const line = node.loc.start.line;
    const text = lines[line - 1].trim();
    if (!['debugger;', ';'].includes(text) || source.slice(node.start, node.end) !== text) continue;
    const replacement = lines.toSpliced(line - 1, 1).join('\n');
    // A newly exposed string literal could turn into a directive, or ASI could join statements.
    if (!sameStructure(source, replacement, node.start)) continue;
    tasks.push({ file, line, text, rule: node.type, expected: hash(replacement),
      id: hash(JSON.stringify([file, hash(source), line, text])) });
  }
  return tasks;
}

function sameStructure(source, replacement, start) {
  const serialize = tree => JSON.stringify(tree, (key, value) => {
    if (['start', 'end', 'loc'].includes(key)) return undefined;
    return typeof value === 'bigint' ? String(value) : value;
  });
  const before = syntax(source);
  for (const container of blocks(before)) {
    const index = container.body.findIndex(item => item.start === start);
    if (index >= 0) container.body.splice(index, 1);
  }
  try {
    return serialize(before) === serialize(syntax(replacement));
  } catch (error) {
    if (error instanceof SyntaxError) return false;
    throw error;
  }
}

export async function inspect(repo, sonar) {
  const base = (await git(repo, 'rev-parse', '--verify', 'HEAD')).trim();
  const entries = await git(repo, 'ls-tree', '-rlz', base);
  const tasks = [];
  const skipped = [];
  for (const entry of entries.split('\0')) {
    const match = /^100(?:644|755) blob (\w+)\s+(\d+)\t([\w./-]+\.[cm]?js)$/.exec(entry);
    if (!match) continue;
    const [, blob, size, file] = match;
    if (/(^|\/)(node_modules|dist|build|vendor|coverage|tests?|__tests__|fixtures|runs)\/|\.(test|spec|min)\./i.test(file)) continue;
    if (+size > 256000) continue;
    const source = await git(repo, 'cat-file', 'blob', blob);
    try {
      for (const task of candidates(file, source)) tasks.push({ ...task, base });
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      skipped.push(file);
    }
  }
  const cloud = await sonar.discover();
  for (const issue of cloud) {
    const task = tasks.find(item => item.file === issue.file && item.line === issue.line);
    if (task && issue.type === 'CODE_SMELL' && !['BLOCKER', 'CRITICAL'].includes(issue.severity)) {
      task.sonarKey = issue.key;
      issue.task = task.id;
    }
  }
  tasks.sort((a, b) => Number(Boolean(b.sonarKey)) - Number(Boolean(a.sonarKey)));
  return { base, tasks, cloud, skipped };
}
