import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import {
  readReducedTrials,
  SCHEMA_VERSION,
  type ReducedTrial,
  type TrialSummary,
} from './trial-data.ts';

interface RunInfo {
  cliVersion: string;
  cliRef: string | null;
  cliCommit: string | null;
  runId: string;
  date: string;
  attempts: number;
  isReference: boolean;
  plugin: string | null;
}

interface RunSummary {
  schemaVersion: typeof SCHEMA_VERSION;
  run: RunInfo;
  trials: TrialSummary[];
}

function writeRun(outDir: string, trials: ReducedTrial[], run: RunInfo): void {
  const ids = trials.map((trial) => trial.summary.id);
  if (new Set(ids).size !== ids.length) throw new Error('Duplicate trial ids');
  const plugins = new Set(
    trials.map((trial) => trial.summary.plugin).filter((plugin) => plugin !== null),
  );
  const runPlugin = plugins.size === 1 ? [...plugins][0] : null;
  const summary: RunSummary = {
    schemaVersion: SCHEMA_VERSION,
    run: { ...run, plugin: runPlugin === 'without' ? null : runPlugin },
    trials: trials.map((trial) => trial.summary),
  };
  mkdirSync(join(outDir, 'trials'), { recursive: true });
  writeFileSync(join(outDir, 'run.json'), JSON.stringify(summary));
  for (const { detail } of trials)
    writeFileSync(join(outDir, 'trials', `${detail.id}.json`), JSON.stringify(detail));
}

function parseRun(values: Record<string, string | boolean | undefined>): RunInfo {
  for (const flag of ['cli-version', 'run-id', 'date', 'attempts', 'out']) {
    if (!values[flag]) throw new Error(`Missing --${flag}`);
  }
  const date = values.date as string;
  if (Number.isNaN(Date.parse(date))) throw new Error(`--date is not a date: '${date}'`);
  const attempts = Number(values.attempts);
  if (!/^\d+$/.test(values.attempts as string) || attempts < 1)
    throw new Error(`--attempts is not a positive integer: '${values.attempts}'`);
  return {
    cliVersion: values['cli-version'] as string,
    cliRef: (values['cli-ref'] as string | undefined) || null,
    cliCommit: (values['cli-commit'] as string | undefined) || null,
    runId: values['run-id'] as string,
    date,
    attempts,
    isReference: values.reference === true,
    plugin: null,
  };
}

function main(): void {
  const { values, positionals } = parseArgs({
    args: process.argv.slice(2),
    allowPositionals: true,
    options: {
      'cli-version': { type: 'string' },
      'cli-ref': { type: 'string' },
      'cli-commit': { type: 'string' },
      'run-id': { type: 'string' },
      date: { type: 'string' },
      attempts: { type: 'string' },
      reference: { type: 'boolean' },
      out: { type: 'string' },
    },
  });
  const run = parseRun(values);
  if (positionals.length !== 1) throw new Error('Expected exactly one <reducedDir>');
  const trials = readReducedTrials(positionals[0]);
  if (trials.length === 0) throw new Error(`No reduced trial in '${positionals[0]}'`);
  writeRun(values.out as string, trials, run);
}

main();
