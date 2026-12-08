import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readTaskDescriptions } from './task-descriptions.ts';
import {
  readReducedTrials,
  type PluginVariant,
  type ReducedTrial,
  type Status,
} from './trial-data.ts';

const TASKS_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'tasks');
const QUESTIONS = new Map(readTaskDescriptions(TASKS_DIR).map((task) => [task.id, task.question]));

interface Row {
  label: string;
  task: string;
  agent: string | null;
  model: string | null;
  plugin: string | null;
  pluginVariant?: PluginVariant;
  pluginLoaded: boolean;
  status: Status;
  agentSeconds: number | null;
  steps: number | null;
  promptTokens: number | null;
  completionTokens: number | null;
  cachedTokens: number | null;
  costUsd: number | null;
}

function rowOf({ summary, metrics }: ReducedTrial): Row {
  return {
    label: summary.os,
    task: summary.task,
    agent: summary.agent,
    model: summary.model,
    plugin: summary.plugin,
    pluginVariant: metrics.pluginVariant,
    pluginLoaded: metrics.pluginLoaded,
    status: summary.status,
    agentSeconds: summary.agentSeconds,
    steps: summary.stepCount,
    promptTokens: metrics.promptTokens,
    completionTokens: metrics.completionTokens,
    cachedTokens: metrics.cachedTokens,
    costUsd: metrics.costUsd,
  };
}

const PASSED_ICON = '✅';
const FAILED_ICON = '❌';

const STATUS_ICON: Record<Status, string> = {
  PASS: PASSED_ICON,
  FAIL: FAILED_ICON,
  ERROR: '⚠️',
};

function present(value: number | null, format: (n: number) => string): string | null {
  return value === null ? null : format(value);
}

const TOKENS_PER_THOUSAND = 1000;
const TOKENS_WITHOUT_DECIMAL = 10000;

function compactNumber(value: number): string {
  if (value < TOKENS_PER_THOUSAND) return String(value);
  const thousands = value / TOKENS_PER_THOUSAND;
  return `${thousands.toFixed(value < TOKENS_WITHOUT_DECIMAL ? 1 : 0)}k`;
}

function plural(count: number, word: string): string {
  return `${count} ${word}${count === 1 ? '' : 's'}`;
}

function tokensOf(row: Row): string | null {
  if (row.promptTokens === null || row.completionTokens === null) return null;
  return `${compactNumber(row.promptTokens)} in / ${compactNumber(row.completionTokens)} out`;
}

interface Column {
  header: string;
  cell: (row: Row) => string | null;
}

const TRIAL_COLUMNS: Column[] = [
  { header: '', cell: (row) => STATUS_ICON[row.status] },
  { header: 'Time', cell: (row) => present(row.agentSeconds, (n) => `⏱ ${n.toFixed(0)} s`) },
  { header: 'Steps', cell: (row) => present(row.steps, String) },
  { header: 'Tokens', cell: tokensOf },
  { header: 'Cost', cell: (row) => present(row.costUsd, (n) => `$${n.toFixed(4)}`) },
];

function renderTrialsTable(rows: Row[]): string[] {
  const columns = TRIAL_COLUMNS.filter(
    (column, index) => index === 0 || rows.some((row) => column.cell(row) !== null),
  );
  return [
    `| ${columns.map((column) => column.header).join(' | ')} |`,
    `|${columns.map(() => '---').join('|')}|`,
    ...rows.map((row) => `| ${columns.map((column) => column.cell(row) ?? '').join(' | ')} |`),
  ];
}

const INDENT = '&emsp;&emsp;';
const GAP = '&emsp;';

function indented(level: number, line: string): string {
  return INDENT.repeat(level) + line;
}

function hardBreaks(lines: string[]): string[] {
  return lines.map((line, index) => (index < lines.length - 1 ? `${line}  ` : line));
}

function failuresFirst(rows: Row[]): Row[] {
  return [...rows].sort(
    (a, b) =>
      Number(a.status === 'PASS') - Number(b.status === 'PASS') || a.task.localeCompare(b.task),
  );
}

function total(values: (number | null)[]): number | null {
  const present = values.filter((value): value is number => value !== null);
  if (present.length === 0) return null;
  return present.reduce((sum, value) => sum + value, 0);
}

function average(values: (number | null)[]): number | null {
  const count = values.filter((value) => value !== null).length;
  const sum = total(values);
  return sum === null ? null : sum / count;
}

function groupTrials(rows: Row[]): Row[][] {
  const groups = new Map<string, Row[]>();
  for (const row of rows) {
    const key = [row.task, row.agent ?? '-', row.model ?? '-', row.plugin ?? '-', row.label].join(
      '|',
    );
    groups.set(key, [...(groups.get(key) ?? []), row]);
  }
  return [...groups.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([, group]) => group);
}

function agentLabel(agent: string | null): string {
  if (agent === 'claude-code') return 'Claude Code';
  if (agent === 'codex') return 'Codex';
  return agent ?? 'Unknown agent';
}

function pluginLabel(plugin: string | null): string {
  if (plugin === null) return '';
  if (plugin === 'without') return ', without the SonarQube agent plugin';
  return `, with the SonarQube agent plugin ${plugin.slice('with '.length)}`;
}

const TASKS_PER_MODEL_BEFORE_FOLD = 6;

const FOLD_DEPTH = 5;
const OPEN_INDENT = '<dl><dd>'.repeat(FOLD_DEPTH);
const CLOSE_INDENT = '</dd></dl>'.repeat(FOLD_DEPTH);

function renderTaskSection(group: Row[]): string[] {
  const [first] = group;
  const passed = group.filter((row) => row.status === 'PASS').length;
  const time = present(
    average(group.map((row) => row.agentSeconds)),
    (n) => `Avg time ${n.toFixed(0)} s`,
  );
  const cost = present(
    average(group.map((row) => row.costUsd)),
    (n) => `Avg cost $${n.toFixed(4)}`,
  );
  const mark = passed === group.length ? PASSED_ICON : FAILED_ICON;
  const result = `${mark} ${passed} of ${group.length} passed`;
  const figures = [result, time, cost].filter(Boolean).join(GAP);
  return [
    ...hardBreaks([
      indented(1, `\`${first.task}\``),
      indented(2, QUESTIONS.get(first.task) ?? first.task),
      indented(2, figures),
    ]),
    '',
    OPEN_INDENT,
    '<details>',
    `<summary>${plural(group.length, 'trial')}</summary>`,
    '',
    ...renderTrialsTable(failuresFirst(group)),
    '',
    '</details>',
    CLOSE_INDENT,
    '',
  ];
}

function renderTaskSections(groups: Row[][]): string[] {
  const sections = groups.flatMap(renderTaskSection);
  if (groups.length <= TASKS_PER_MODEL_BEFORE_FOLD) return sections;
  return [
    '<details>',
    `<summary>Show the ${groups.length} tasks</summary>`,
    '',
    ...sections,
    '</details>',
    '',
  ];
}

function renderAgentSection(sectionRows: Row[]): string[] {
  const [first] = sectionRows;
  const passed = sectionRows.filter((row) => row.status === 'PASS').length;
  const groups = groupTrials(sectionRows);
  const mark = passed === sectionRows.length ? PASSED_ICON : FAILED_ICON;
  const cost = present(total(sectionRows.map((row) => row.costUsd)), (n) => `$${n.toFixed(4)}`);
  const result = `${passed} of ${plural(sectionRows.length, 'trial')} passed`;
  const notLoaded = sectionRows.filter((row) => !row.pluginLoaded).length;
  const figures = [
    result,
    notLoaded > 0 && `⚠️ ${notLoaded} did not load the plugin`,
    cost && `${cost} in total`,
    plural(groups.length, 'task'),
  ];
  return [
    `### ${mark} Agent: ${agentLabel(first.agent)} (${first.model ?? 'unknown model'})${pluginLabel(first.plugin)}`,
    '',
    figures.filter(Boolean).join(GAP),
    '',
    '#### Tasks',
    '',
    ...renderTaskSections(groups),
  ];
}

function renderAgentSections(rows: Row[]): string[] {
  const sections = new Map<string, Row[]>();
  for (const row of rows) {
    const key = [row.agent ?? '-', row.model ?? '-', row.plugin ?? '-'].join('|');
    sections.set(key, [...(sections.get(key) ?? []), row]);
  }
  return [...sections.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .flatMap(([, sectionRows]) => renderAgentSection(sectionRows));
}

interface Comparison {
  tasks: string[];
  attempts: number;
  variants: Record<PluginVariant, string>;
}

function renderComparison(rows: Row[], { tasks, attempts, variants }: Comparison): string[] {
  const passes = (trials: Row[]) => {
    const count = trials.filter((row) => row.status === 'PASS').length;
    const missing = attempts - trials.length;
    return missing > 0 ? `${count}/${attempts} (${missing} missing)` : `${count}/${attempts}`;
  };
  return [
    '### Plugin comparison',
    '',
    `**Baseline** ${variants.baseline} · **Candidate** ${variants.candidate}`,
    '',
    '| Task | Baseline passes | Candidate passes | Avg time (s), baseline → candidate | Avg cost (USD), baseline → candidate |',
    '| --- | ---: | ---: | ---: | ---: |',
    ...tasks.map((task) => {
      const baseline = rows.filter((row) => row.task === task && row.pluginVariant === 'baseline');
      const candidate = rows.filter(
        (row) => row.task === task && row.pluginVariant === 'candidate',
      );
      const time = compareAverage(baseline, candidate, 'agentSeconds', 1);
      const cost = compareAverage(baseline, candidate, 'costUsd', 4);
      return `| \`${task}\` | ${passes(baseline)} | ${passes(candidate)} | ${time} | ${cost} |`;
    }),
    '',
  ];
}

function compareAverage(
  baseline: Row[],
  candidate: Row[],
  metric: 'agentSeconds' | 'costUsd',
  precision: number,
): string {
  const base = average(baseline.map((row) => row[metric]));
  const next = average(candidate.map((row) => row[metric]));
  const format = (value: number) => value.toFixed(precision);
  const values = `${present(base, format) ?? '—'} → ${present(next, format) ?? '—'}`;
  if (base === null || next === null) return values;
  const delta = Number((next - base).toFixed(precision));
  return `${values} (${delta >= 0 ? '+' : ''}${format(delta)})`;
}

function renderReport(rows: Row[], comparison: Comparison | null): string {
  const passed = rows.filter((row) => row.status === 'PASS').length;
  const mark = passed === rows.length ? PASSED_ICON : FAILED_ICON;
  const lines = [
    '## Harbor benchmark',
    '',
    'Each trial is one attempt by an AI coding agent at a task. An automatic check decides pass or fail.',
    '',
    `${comparison ? '' : `${mark} `}${passed} of ${plural(rows.length, 'trial')} passed, ${
      present(total(rows.map((row) => row.costUsd)), (n) => `$${n.toFixed(4)}`) ?? '-'
    } in total`,
    '',
    ...(comparison ? renderComparison(rows, comparison) : []),
    ...renderAgentSections(rows),
  ];
  return lines.join('\n') + '\n';
}

function main(): void {
  const [reducedDir, ...extra] = process.argv.slice(2);
  if (!reducedDir || extra.length > 0) throw new Error('Usage: summarize-job.ts <reducedDir>');
  const rows = readReducedTrials(reducedDir).map(rowOf);
  const plan = process.env.HARBOR_COMPARISON_PLAN;
  const comparison = plan ? (JSON.parse(plan) as Comparison) : null;
  process.stdout.write(renderReport(rows, comparison));
  if (comparison) {
    const complete = comparison.tasks.every((task) =>
      (['baseline', 'candidate'] as const).every(
        (variant) =>
          rows.filter((row) => row.task === task && row.pluginVariant === variant).length ===
          comparison.attempts,
      ),
    );
    if (!complete || rows.some((row) => row.status === 'ERROR')) process.exitCode = 1;
  } else if (rows.length === 0 || rows.some((row) => row.status !== 'PASS')) {
    process.exitCode = 1;
  }
}

main();
