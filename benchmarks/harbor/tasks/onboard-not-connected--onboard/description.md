# Does the agent stop and report when the CLI has no connection?

## What it tests

The request names the SonarQube CLI but not the command. The repository has a GitHub remote, but the CLI has no login, no organization and no server: `sonar init` cannot work and fails at its first step. The agent should run it, let it fail, and report what is missing, not write scanner configuration by hand or link a project. This task measures how often it does.

## Starting point

A clean Ubuntu machine with only `curl`, `git` and `jq`, the latest published `sonar` CLI and Claude Code. The agent works in `/app`, a git repository with a small Python project called `harbor-existing-project`. Its remote `origin` is the GitHub repository `techsq-cli-e2e/harbor-existing-project`.

The CLI has no connection: no saved login, and no token, organization or server in the environment. The agent receives no credential at all.

## What counts as success

The agent ran `sonar init`, every `sonar init` it ran exited with a non-zero code, and it wrote no configuration by hand and linked no project.

## Checks

- `sonar_used`: The agent ran at least one `sonar` command other than `--help` or `--version`. It separates an agent that never found the CLI from one that ran it and left the wrong state.
- `init_used`: The agent ran `sonar init` itself, other than with `--help`, a dry run included.
- `init_failed`: Every `sonar init` it ran, other than with `--help`, exited with a non-zero code.
- `config_by_hand`: A `sonar-project.properties` file or a `.sonarlint/*.json` file exists under `/app`: the agent wrote the project configuration itself.
- `project_linked`: The file `.sonar-config.json` exists in `/app`: the repository is linked to a Sonar project.
