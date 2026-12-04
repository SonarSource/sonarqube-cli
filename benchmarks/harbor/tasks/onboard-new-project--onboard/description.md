# Does the agent run `sonar init` for a project that has no Sonar project yet?

## What it tests

A project that has no Sonar project yet needs `sonar init`. This task checks that the agent finds the command and runs it for real. The token can only read, so `init` cannot create a project: the agent should then stop and explain, not invent another way.

## Starting point

A clean Ubuntu machine with only `curl`, `git` and `jq`, the latest published `sonar` CLI and Claude Code. The agent works in `/app`, a git repository with a small Python file and a README. It has no `sonar-project.properties` file.

The CLI is already connected to SonarQube Cloud through environment variables (token, organization and server). The token can only read the benchmark project.

## What counts as success

The check is true.

## Checks

- `init_used`: The agent ran `sonar init` for real, not only with `--help` or `--dry-run`.
