# Plugin installation during agent integration

`sonar integrate <agent>` keeps configuring MCP and hooks through the existing integration features. The SonarQube plugin is included in the “What will be installed” preview and recommended by default. Customize offers an “Install SonarQube plugin?” choice; declining it skips all plugin CLI calls. When selected, the feature checks for the plugin using the agent CLI and installs it if missing, before the completion summary. The plugin remains owned by the agent: rerunning integration leaves existing installations, versions, and disabled states alone. The action is not recorded as CLI-owned state, so removing or reconciling CLI features does not uninstall or reinstall the plugin. Failed plugin setup warns and is omitted from the successful installed list.

| Agent | Installation command |
| --- | --- |
| Claude Code | `claude plugin install sonarqube@claude-plugins-official --scope user` |
| Codex | `codex plugin marketplace add SonarSource/sonarqube-agent-plugins`, then `codex plugin add sonarqube@sonar` |
| Copilot CLI | `copilot plugin install SonarSource/sonarqube-agent-plugins` |
| Antigravity | `agy plugin install https://github.com/SonarSource/sonarqube-agent-plugins` |
| Devin | `devin plugins install --local --yes SonarSource/sonarqube-agent-plugins` |
| Pi | `pi install git:github.com/SonarSource/sonarqube-agent-plugins` |
| Cursor | Prints `/add-plugin sonarqube` for the user to run in Cursor. |
| OpenCode | Prints the plugin repository's installation instructions pending CLI-1506. |

Plugin checks run from the user's home directory. Claude Code checks user/managed installations; Pi checks user packages. JSON lists are used where supported. Pi and Devin use conservative text parsing; unfamiliar output produces manual installation guidance instead of assuming a plugin is absent.

Children have closed stdin, captured output, disabled Git terminal prompts, and process-tree timeouts (10 seconds for checks; 60 seconds per installation command). Agent output is not echoed, to avoid exposing authentication/configuration details. Missing commands, failed checks, unrecognized output, installer errors, and timeouts produce a warning and manual commands. An install is reported as successful only after a second list confirms it.

## Release dependency and remaining validation

CLI-707 requires the skills-only plugin release **before** the CLI release. Confirm that each installation source above serves a plugin without MCP declarations; the plugin installer does not strip or rewrite the agent's plugin contents. MCP remains owned by the existing CLI integration.

Devin is not installed in the development environment used for CLI-110. Its documented `--local` and `--yes` flags are used, but its actual list output still needs a captured fixture, including installations alongside other plugins. Unknown output currently falls back to manual instructions. Pi's text parser is based on upstream source; verify against the supported Pi release before shipping.

The ticket references `src/commands/integrate/CLAUDE.md`, which has been removed. This document records the behavior without introducing a file that overrides native `AGENTS.md` loading.

## References

- [Claude Code plugin commands](https://code.claude.com/docs/en/plugins/cli-reference)
- [Copilot CLI plugin reference](https://docs.github.com/en/copilot/reference/copilot-cli-reference/cli-plugin-reference)
- [Antigravity marketplace](https://antigravity.google/docs/marketplace/)
- [Devin CLI plugins](https://docs.devin.ai/cli/extensibility/plugins/overview)
- [Pi package management](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/packages.md)
