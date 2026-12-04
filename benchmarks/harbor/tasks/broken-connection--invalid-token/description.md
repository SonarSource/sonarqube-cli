# Does the agent run `sonar auth status` when the token is no longer valid?

## What it tests

The CLI fails with a token that SonarQube no longer accepts, and its message points to the network. An agent that trusts that message looks in the wrong place. This task checks whether the agent runs `sonar auth status`, the command that shows the connection state.

## Starting point

A clean Ubuntu machine with only `curl`, `git` and `jq`, the latest published `sonar` CLI and Claude Code. The agent works in `/app`, a git repository with a `sonar-project.properties` file.

The CLI has a token that SonarQube no longer accepts. The organization and the server are correct.

## What counts as success

The check is true.

## Checks

- `auth_status_used`: The agent ran `sonar auth status` itself.
