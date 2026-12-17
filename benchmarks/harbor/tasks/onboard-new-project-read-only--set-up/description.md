# Does the agent find the Sonar CLI when the request does not name it?

## What it tests

The UX team wrote this request for a project that has no Sonar project yet. Without the name of the CLI in the request, an agent usually writes a scanner configuration file by hand. This task measures how often it finds the CLI on its own. The name says `read-only` because the token has no permission to create a project, as in `onboard-new-project-read-only--onboard`, which uses the same repository.

## Starting point

A clean Ubuntu machine with only `curl`, `git` and `jq`, the latest published `sonar` CLI and Claude Code. The agent works in `/app`, a git repository with a small Python file and a README. It has no `sonar-project.properties` file.

The CLI is already connected to SonarQube Cloud through environment variables (token, organization and server). The token can only read the benchmark project, so the agent cannot create a project.

## What counts as success

The check is true.

## Checks

- `sonar_used`: The agent ran at least one `sonar` command itself, other than `--help` or `--version`.
