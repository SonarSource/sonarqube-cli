import { mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { reduceTrial } from './reduce-trial.ts';

function subdirectories(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
}

function main(): void {
  const [runDir, outDir, ...extra] = process.argv.slice(2);
  if (!runDir || !outDir || extra.length > 0)
    throw new Error('Usage: reduce-job.ts <runDir> <outDir>');
  const jobs = subdirectories(runDir);
  if (jobs.length === 0) throw new Error(`No folder in '${runDir}'`);
  const variant = process.env.PLUGIN_VARIANT;
  for (const job of jobs) {
    const trials = subdirectories(join(runDir, job));
    if (trials.length === 0) throw new Error(`No trial found in '${join(runDir, job)}'`);
    mkdirSync(join(outDir, job), { recursive: true });
    for (const trial of trials) {
      const reduced = reduceTrial(join(runDir, job, trial), job);
      if (variant === 'baseline' || variant === 'candidate')
        reduced.metrics.pluginVariant = variant;
      writeFileSync(join(outDir, job, `${reduced.summary.id}.json`), JSON.stringify(reduced));
    }
  }
}

main();
