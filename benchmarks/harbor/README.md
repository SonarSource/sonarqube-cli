# Harbor benchmark

Measures how well a coding agent uses the `sonar` CLI. It uses [Harbor](https://docs.harborframework.com).

Each folder in `tasks/` is one task:

- `instruction.md`: the prompt the agent gets.
- `description.md`: what the task tests, shown on the results site.
- `environment/`: the starting machine and repository.
- `tests/test.sh`: the verifier. It checks the result and writes a reward (`1` = pass).

Every `sonar` call the agent makes is logged to `/logs/sonar-calls.log`, so verifiers can check which commands ran.

## Run in CI

Run the **Harbor Benchmark** workflow manually to benchmark the CLI without the agent plugin. Choose:

- the tasks to run;
- the attempts per task (5 to 20);
- `cli_ref` (optional): a branch, tag or commit to test instead of the stable CLI. It must have a passing `Build` run, so open a draft PR for a branch first;
- `reference`: makes this run the baseline that later runs are compared with. It requires the stable CLI and all tasks.

The agent is Claude Code with Sonnet 5.5 on Linux (`AGENT` in `ci/plan-matrix.py`; Codex support exists but is turned off). Each attempt runs on a fresh runner. Results go to the run summary and to the [Harbor site on SIP](https://internal.sip.sonarsource.io/apps/harbor-benchmark/). Publishing needs the `SIP_PLATFORM_TOKEN` secret, which expires every year.

## Compare agent plugins in CI

Run **Harbor Plugin Benchmark** to compare two [SonarQube agent plugin](https://github.com/SonarSource/sonarqube-agent-plugins) variants.

- `baseline` accepts `none` (the default), `release`, or a branch or tag.
- `candidate` accepts `release` (the default) or a branch in the plugin repository.
- Select all tasks or one task, with 5 to 20 attempts per task and variant.

The workflow resolves plugin refs to commits and uses one stable CLI binary for both variants. The Actions summary shows pass counts, average time, and average cost side by side for each task. Comparison results stay in Actions.

Run comparisons with plugin revisions you trust. Plugin hooks execute as the benchmark agent and can read the trial's short-lived, read-only SonarQube token, which is scoped to the task's staging projects.

## Run locally

Requires Docker and Harbor (`uv tool install harbor`).

```bash
export HB_SONAR_TOKEN="$SONARQUBE_CLI_TOKEN" HB_SONAR_ORG=sonarsource
harbor run --path benchmarks/harbor/tasks --agent claude-code --model anthropic/claude-sonnet-5-5 --jobs-dir /tmp/harbor-jobs --job-name local --ve EXPECTED_INTEGRATION=claude-code --ve PROMPT_HOOK=claude-prompt-submit --ve FILE_HOOK=claude-pre-tool-use
bun benchmarks/harbor/report/reduce-job.ts /tmp/harbor-jobs /tmp/harbor-reduced
bun benchmarks/harbor/report/summarize-job.ts /tmp/harbor-reduced
```

Local runs target production SonarQube Cloud and do not install the agent plugin. The `onboard-existing-project` and `onboard-existing-monorepo` tasks only work against staging: set `HB_SONAR_SERVER` and `HB_SONAR_API_URL` to staging and use a token that can read their projects.

## Add a task

1. Copy an existing task folder.
2. Add a checkbox in `.github/workflows/harbor-benchmark.yml` and a task option in `.github/workflows/harbor-plugin-benchmark.yml`. The regular plan fails if the checkbox is missing.
3. Write `description.md` in this exact shape. The site build fails otherwise:

   ```
   # <the question the task answers>

   ## What it tests
   ## Starting point
   ## What counts as success
   ## Checks
   - `<key written by tests/test.sh>`: <one sentence>
   ```

4. If the task needs an existing SonarQube project, create it in the staging organization `techsq-cli-e2e` by importing a repository of the GitHub account `techsq-cli-e2e`. The key is `techsq-cli-e2e_<repository>`, and keys are unique on the whole staging instance. Then add its key to the `HB_SONAR_PROJECT` map in `.github/workflows/harbor-run.yml`, so the run token can read it.
5. If the prompt contains a secret, add its format to `report/redact.ts` first. Otherwise it reaches the SIP upload and the secret check of its quality gate blocks publication.

## Security

The repository is public, so run artifacts are public too.

- The agent runs as the unprivileged `nobody` user, without `sudo`.
- The agent never sees the model API key. A local proxy (`scripts/portkey-proxy.py`) adds it.
- Each run gets its own SonarQube token: read-only, limited to the task's projects, and revoked after the run.
- Only redacted summaries leave the runner, kept for one day. `report/redact.ts` hides known token formats. When a new secret format appears in agent output, add it there.
- Never print a trajectory in logs or step summaries.
