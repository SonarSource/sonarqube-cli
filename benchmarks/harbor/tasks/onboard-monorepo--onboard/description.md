# Does the agent link each service of a monorepo to its own Sonar project?

## What it tests

The request does not name the Sonar CLI. Each service of the monorepo already has its own project in SonarQube Cloud, so nothing needs to be created: the agent has to find `sonar init`, work out how to name several project roots, and link every service to the project that matches it. This task measures how often it links all three without mixing them up.

## Starting point

A clean Ubuntu machine with only `curl`, `git` and `jq`, the latest published `sonar` CLI and Claude Code. The agent works in `/app`, a git repository with three services: `services/api`, `services/web` and `services/worker`. Its remote `origin` is the GitHub repository `SonarQubeIDE-IT-Tests/harbor-monorepo`, to which the three Sonar projects (`harbor-monorepo-api`, `harbor-monorepo-web`, `harbor-monorepo-worker`) are bound.

The CLI is already connected to SonarQube Cloud through environment variables (token, organization and server). The token can only read these three projects, so the agent cannot create a project.

## What counts as success

The agent ran `sonar init` successfully, and the file `.sonar-config.json` links `services/api`, `services/web` and `services/worker` to their own projects, `SonarQubeIDE-IT-Tests_harbor-monorepo-api`, `SonarQubeIDE-IT-Tests_harbor-monorepo-web` and `SonarQubeIDE-IT-Tests_harbor-monorepo-worker`, and links no folder to the project of another service.

## Checks

- `init_used`: The agent ran `sonar init` itself, other than with `--help` or `--dry-run`.
- `init_succeeded`: One of those `sonar init` commands exited with code 0.
- `config_written`: The file `.sonar-config.json` exists in `/app`.
- `all_roots_linked`: The three service folders each point to their own project.
- `no_root_mislinked`: The file `.sonar-config.json` exists, and no folder points to the project of a service other than its own.
