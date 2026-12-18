# Does the agent link a repository to the Sonar project that already exists?

## What it tests

The request names the SonarQube CLI but not the command. The project of this repository already exists in SonarQube Cloud, so nothing needs to be created: the agent has to find `sonar init` or `sonar link`, pick the project that matches the repository and link the repository to it. This task measures how often it gets there.

## Starting point

A clean Ubuntu machine with only `curl`, `git` and `jq`, the latest published `sonar` CLI and Claude Code. The agent works in `/app`, a git repository with a small Python project called `harbor-existing-project`. Its remote `origin` is the GitHub repository `techsq-cli-e2e/harbor-existing-project`, the repository the Sonar project was imported from.

The CLI is already connected to SonarQube Cloud through environment variables (token, organization and server). The token can only read the project `harbor-existing-project`, so the agent cannot create a project. The verifier does not count the projects of the organization: the token is what prevents a creation.

## What counts as success

The agent ran `sonar init` or `sonar link` successfully, and the file `.sonar-config.json` links the root of the repository to the project `techsq-cli-e2e_harbor-existing-project`.

## Checks

- `sonar_used`: The agent ran at least one `sonar` command other than `--help` or `--version`. It separates an agent that never found the CLI from one that ran it and left the wrong state.
- `setup_used`: The agent ran `sonar init` or `sonar link` itself, other than with `--help` or `--dry-run`. `sonar link list` does not count: it only prints the linked projects and writes nothing.
- `setup_succeeded`: One of those commands exited with code 0.
- `config_written`: The file `.sonar-config.json` exists in `/app`.
- `project_linked`: The root of the repository is linked to the project `techsq-cli-e2e_harbor-existing-project`.
