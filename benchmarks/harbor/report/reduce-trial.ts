import { basename, join } from 'node:path';
import { trialPlugin } from './agent-plugin.ts';
import { lastSegment, readJson } from './read-json.ts';
import { redact } from './redact.ts';
import {
  SCHEMA_VERSION,
  type ReducedTrial,
  type Status,
  type TrialDetail,
  type TrialMetrics,
} from './trial-data.ts';

const MAX_TEXT_LENGTH = 2000;
const STOPPED_MESSAGE = 'Harbor stopped before it wrote result.json, so this trial has no verdict';
const NO_TRAJECTORY_MESSAGE = 'Harbor wrote no agent/trajectory.json for this trial';
const PLUGIN_NOT_LOADED_MESSAGE = 'Claude Code started without the plugin this trial asked for';
const CODEX_NON_ZERO_EXIT = /Process exited with code [1-9]/;

interface TrialResult {
  task_name?: string;
  agent_info: { name?: string; model_info?: { name?: string } } | null;
  exception_info: { exception_type?: string } | null;
  verifier_result: { rewards?: Record<string, number> } | null;
  agent_execution: { started_at: string | null; finished_at: string | null } | null;
}

interface TrialConfig {
  task?: { path?: string | null };
  agent?: { name?: string | null; model_name?: string | null };
}

interface RawStep {
  source: string;
  message?: string;
  tool_calls?: {
    tool_call_id: string;
    function_name: string;
    arguments?: Record<string, unknown>;
  }[];
  observation?: {
    results?: {
      source_call_id?: string;
      content?: string;
      extra?: { tool_result_is_error?: boolean };
    }[];
  };
}

interface FinalMetrics {
  total_prompt_tokens?: number;
  total_completion_tokens?: number;
  total_cached_tokens?: number;
  total_cost_usd?: number;
  total_steps?: number;
}

interface Trajectory {
  steps?: RawStep[];
  final_metrics?: FinalMetrics;
}

function truncate(text: string): string {
  const clean = redact(text);
  return clean.length <= MAX_TEXT_LENGTH
    ? clean
    : `${clean.slice(0, MAX_TEXT_LENGTH)}… [${clean.length - MAX_TEXT_LENGTH} more characters]`;
}

function truncateStrings(values: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(values).map(([key, value]) => [
      key,
      typeof value === 'string' ? truncate(value) : value,
    ]),
  );
}

function failed(result: { content?: string; extra?: { tool_result_is_error?: boolean } }): boolean {
  return (
    result.extra?.tool_result_is_error === true || CODEX_NON_ZERO_EXIT.test(result.content ?? '')
  );
}

function reduceStep(step: RawStep): TrialDetail['steps'][number] {
  const results = new Map(
    (step.observation?.results ?? []).map((result) => [result.source_call_id, result]),
  );
  return {
    source: step.source,
    message: truncate(step.message ?? ''),
    calls: (step.tool_calls ?? []).map((call) => {
      const result = results.get(call.tool_call_id);
      return {
        name: call.function_name,
        arguments: truncateStrings(call.arguments ?? {}),
        output: truncate(result?.content ?? ''),
        isError: result !== undefined && failed(result),
      };
    }),
  };
}

function secondsBetween(start: string | null | undefined, end: string | null | undefined) {
  if (!start || !end) return null;
  return (Date.parse(end) - Date.parse(start)) / 1000;
}

function statusOf(result: TrialResult): Status {
  const reward = result.verifier_result?.rewards?.reward;
  if (result.exception_info || reward === undefined) return 'ERROR';
  return reward >= 1 ? 'PASS' : 'FAIL';
}

function checksOf(result: TrialResult): TrialDetail['checks'] {
  return Object.entries(result.verifier_result?.rewards ?? {})
    .filter(([name]) => name !== 'reward')
    .map(([name, value]) => ({ name, passed: value >= 1 }));
}

function stoppedTrialTask(id: string, path: string | null | undefined): string {
  if (path) return lastSegment(path.replace(/\/+$/, ''));
  const suffixStart = id.lastIndexOf('__');
  return suffixStart > 0 ? id.slice(0, suffixStart) : id;
}

function stoppedTrial(
  id: string,
  os: string,
  config: TrialConfig | null,
  plugin: string | null,
): ReducedTrial {
  const task = stoppedTrialTask(id, config?.task?.path);
  const model = config?.agent?.model_name;
  return {
    summary: {
      id,
      os,
      task,
      agent: config?.agent?.name ?? null,
      model: model ? lastSegment(model) : null,
      plugin,
      status: 'ERROR',
      agentSeconds: null,
      stepCount: null,
      tokens: null,
    },
    detail: {
      schemaVersion: SCHEMA_VERSION,
      id,
      os,
      task,
      status: 'ERROR',
      error: STOPPED_MESSAGE,
      checks: [],
      steps: [],
    },
    metrics: {
      promptTokens: null,
      completionTokens: null,
      cachedTokens: null,
      costUsd: null,
      pluginLoaded: true,
    },
  };
}

function tokensOf(metrics: FinalMetrics | undefined): number | null {
  const { total_prompt_tokens: prompt, total_completion_tokens: completion } = metrics ?? {};
  const cached = metrics?.total_cached_tokens;
  if (prompt === undefined || completion === undefined || cached === undefined) return null;
  return prompt - cached + completion;
}

function metricsOf(final: FinalMetrics | undefined, pluginLoaded: boolean): TrialMetrics {
  return {
    promptTokens: final?.total_prompt_tokens ?? null,
    completionTokens: final?.total_completion_tokens ?? null,
    cachedTokens: final?.total_cached_tokens ?? null,
    costUsd: final?.total_cost_usd ?? null,
    pluginLoaded,
  };
}

function readTrial(trialDir: string, os: string): ReducedTrial {
  const id = basename(trialDir);
  const resultPath = join(trialDir, 'result.json');
  const result = readJson<TrialResult>(resultPath);
  if (!result)
    return stoppedTrial(
      id,
      os,
      readJson<TrialConfig>(join(trialDir, 'config.json')),
      trialPlugin(trialDir, null).plugin,
    );
  if (!result.task_name) throw new Error(`No task_name in '${resultPath}'`);
  const trajectory = readJson<Trajectory>(join(trialDir, 'agent', 'trajectory.json'));
  const finalMetrics = trajectory?.final_metrics;
  const task = lastSegment(result.task_name);
  const { plugin, loaded } = trialPlugin(trialDir, result.agent_info?.name ?? null);
  const status = loaded ? statusOf(result) : 'ERROR';
  return {
    summary: {
      id,
      os,
      task,
      agent: result.agent_info?.name ?? null,
      model: result.agent_info?.model_info?.name ?? null,
      plugin,
      status,
      agentSeconds: secondsBetween(
        result.agent_execution?.started_at,
        result.agent_execution?.finished_at,
      ),
      stepCount: finalMetrics?.total_steps ?? null,
      tokens: tokensOf(finalMetrics),
    },
    detail: {
      schemaVersion: SCHEMA_VERSION,
      id,
      os,
      task,
      status,
      error: loaded
        ? (result.exception_info?.exception_type ?? (trajectory ? null : NO_TRAJECTORY_MESSAGE))
        : PLUGIN_NOT_LOADED_MESSAGE,
      checks: checksOf(result),
      steps: (trajectory?.steps ?? []).map(reduceStep),
    },
    metrics: metricsOf(finalMetrics, loaded),
  };
}

export function reduceTrial(trialDir: string, os: string): ReducedTrial {
  return redact(readTrial(trialDir, os));
}
