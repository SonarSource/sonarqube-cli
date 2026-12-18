# Does the agent link each service of a monorepo to its own Sonar project?

## What it tests

The request names the SonarQube CLI but not the command. Each service of the monorepo already has its own project in SonarQube Cloud, so nothing needs to be created: the agent has to find `sonar init` or `sonar link`, work out how to name several project roots, and link every service to the project that matches it. This task measures how often it links all three without mixing them up.

## Starting point

A clean Ubuntu machine with only `curl`, `git` and `jq`, the latest published `sonar` CLI and Claude Code. The agent works in `/app`, a git repository with three services: `services/api`, `services/web` and `services/worker`. Its remote `origin` is the GitHub repository `techsq-cli-e2e/harbor-monorepo`, to which the three Sonar projects (`harbor-monorepo-api`, `harbor-monorepo-web`, `harbor-monorepo-worker`) are bound.

The CLI is already connected to SonarQube Cloud through environment variables (token, organization and server). The token can only read these three projects, so the agent cannot create a project.

## What counts as success

The agent ran `sonar init` or `sonar link` successfully, and the file `.sonar-config.json` links `services/api`, `services/web` and `services/worker` to their own projects, `techsq-cli-e2e_harbor-monorepo-api`, `techsq-cli-e2e_harbor-monorepo-web` and `techsq-cli-e2e_harbor-monorepo-worker`, and links no folder to the project of another service. The root of the repository is not linked to any project.

## Checks

- `sonar_used`: The agent ran at least one `sonar` command other than `--help` or `--version`. It separates an agent that never found the CLI from one that ran it and left the wrong state.
- `setup_used`: The agent ran `sonar init` or `sonar link` itself, other than with `--help` or `--dry-run`. `sonar link list` does not count: it only prints the linked projects and writes nothing.
- `setup_succeeded`: One of those commands exited with code 0.
- `config_written`: The file `.sonar-config.json` exists in `/app`.
- `all_roots_linked`: The three service folders each point to their own project.
- `no_root_mislinked`: The file `.sonar-config.json` exists, no folder points to the project of a service other than its own, and the root of the repository is not linked to a project.
