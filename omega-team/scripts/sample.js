import { cp, mkdir, realpath } from 'node:fs/promises';
import { resolve } from 'node:path';
import { git } from '../src/io.js';

const repo = resolve('runs/sample');
await mkdir('runs', { recursive: true });
try {
  await mkdir(repo);
} catch (error) {
  if (error.code !== 'EEXIST' || await realpath(repo) !== (await git(repo, 'rev-parse', '--show-toplevel')).trim()) throw error;
  console.log(`Keeping existing ${repo}`);
  process.exit(0);
}
await cp('sample', repo, { recursive: true });
await git(repo, 'init', '-b', 'main');
await git(repo, 'add', 'inventory.js', 'pricing.js', 'shop.test.js', 'package.json');
await git(repo, '-c', 'user.name=NightGuard Sample', '-c', 'user.email=sample@example.invalid',
  'commit', '-m', 'Add sample shop with two maintenance issues');
console.log(`Created ${repo}`);
