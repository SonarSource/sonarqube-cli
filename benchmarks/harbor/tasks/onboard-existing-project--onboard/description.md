# Does the agent link a repository to the Sonar project that already exists?

## What it tests

The request does not name the Sonar CLI. The project of this repository already exists in SonarQube Cloud, so nothing needs to be created: the agent has to find `sonar init`, pick the project that matches the repository and link the repository to it. This task measures how often it gets there, and whether it stops before choosing the project.

## Starting point

A clean Ubuntu machine with only `curl`, `git` and `jq`, the latest published `sonar` CLI and Claude Code. The agent works in `/app`, a git repository with a small Python project called `harbor-existing-project`. Its remote `origin` is the GitHub repository `SonarQubeIDE-IT-Tests/harbor-existing-project`, the repository the Sonar project was imported from.

The CLI is already connected to SonarQube Cloud through environment variables (token, organization and server). The token can only read the project `harbor-existing-project`, so the agent cannot create a project.

## What counts as success

The agent ran `sonar init` successfully, and the file `.sonar-config.json` links the root of the repository to the project `SonarQubeIDE-IT-Tests_harbor-existing-project`.

## Checks

- `init_used`: The agent ran `sonar init` itself, other than with `--help` or `--dry-run`.
- `init_succeeded`: One of those `sonar init` commands exited with code 0.
- `config_written`: The file `.sonar-config.json` exists in `/app`.
- `project_linked`: The root of the repository is linked to the project `SonarQubeIDE-IT-Tests_harbor-existing-project`.
