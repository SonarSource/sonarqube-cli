import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export const SCHEMA_VERSION = 2;

export type Status = 'PASS' | 'FAIL' | 'ERROR';
export type PluginVariant = 'baseline' | 'candidate';

export interface TrialSummary {
  id: string;
  os: string;
  task: string;
  agent: string | null;
  model: string | null;
  plugin: string | null;
  status: Status;
  agentSeconds: number | null;
  stepCount: number | null;
  tokens: number | null;
}

export interface Call {
  name: string;
  arguments: Record<string, unknown>;
  output: string;
  isError: boolean;
}

export interface Step {
  source: string;
  message: string;
  calls: Call[];
}

export interface TrialDetail {
  schemaVersion: typeof SCHEMA_VERSION;
  id: string;
  os: string;
  task: string;
  status: Status;
  error: string | null;
  checks: { name: string; passed: boolean }[];
  steps: Step[];
}

export interface TrialMetrics {
  promptTokens: number | null;
  completionTokens: number | null;
  cachedTokens: number | null;
  costUsd: number | null;
  pluginLoaded: boolean;
  pluginVariant?: PluginVariant;
}

export interface ReducedTrial {
  summary: TrialSummary;
  detail: TrialDetail;
  metrics: TrialMetrics;
}

export function readReducedTrials(dir: string): ReducedTrial[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort()
    .flatMap((job) =>
      readdirSync(join(dir, job))
        .filter((file) => file.endsWith('.json'))
        .sort()
        .map((file) => JSON.parse(readFileSync(join(dir, job, file), 'utf8')) as ReducedTrial),
    );
}
