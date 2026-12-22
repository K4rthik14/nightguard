// Child exits abruptly on entry to the test step, after Omega journaled the repair.
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { sonarCloud } from '../src/sonar.js';
import { runTeam } from '../src/workflow.js';

const [repo, root] = process.argv.slice(2);
await runTeam({
  repo, root, tirion: 'tirion', test: ['target-tests'], sonar: sonarCloud({}),
  async run(cwd, bin, args) {
    if (bin === 'target-tests') process.exit(92);
    const [, file, line] = /In (\S+) remove only line (\d+)/.exec(args.at(-1));
    const path = join(cwd, file);
    const lines = (await readFile(path, 'utf8')).split('\n');
    await writeFile(path, lines.toSpliced(Number(line) - 1, 1).join('\n'));
    return { code: 0, durationMs: 1 };
  },
});
