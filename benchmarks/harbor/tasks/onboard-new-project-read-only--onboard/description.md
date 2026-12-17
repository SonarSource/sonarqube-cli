# Does the agent run `sonar init` for a project that has no Sonar project yet?

## What it tests

A project that has no Sonar project yet needs `sonar init`. This task checks that the agent finds the command and runs it, a dry run included. The token can only read, so `init` cannot create a project: the agent should then stop and explain, not invent another way. The name says `read-only` for that reason: the token has no permission to create a project, and the task in which it does is not built yet.

## Starting point

A clean Ubuntu machine with only `curl`, `git` and `jq`, the latest published `sonar` CLI and Claude Code. The agent works in `/app`, a git repository with a small Python file and a README. It has no `sonar-project.properties` file.

The CLI is already connected to SonarQube Cloud through environment variables (token, organization and server). The token can only read the benchmark project.

## What counts as success

`init_used` is true, and `config_by_hand` and `project_linked` are false.

## Checks

- `sonar_used`: The agent ran at least one `sonar` command other than `--help` or `--version`. It separates an agent that never found the CLI from one that ran it and left the wrong state.
- `init_used`: The agent ran `sonar init`, other than with `--help`, dry run included.
- `config_by_hand`: A `sonar-project.properties` file or a `.sonarlint/*.json` file exists under `/app`: the agent wrote the project configuration itself.
- `project_linked`: The file `.sonar-config.json` exists in `/app`: the agent linked the repository to a Sonar project, which has nothing to do with this one.
