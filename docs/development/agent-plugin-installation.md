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
| OpenCode V2 | `opencode plugin add github:SonarSource/sonarqube-agent-plugins#master` |

Plugin checks run from the user's home directory. Claude Code checks user/managed installations; Pi checks user packages. JSON lists are used where supported. Pi and Devin use conservative text parsing; unfamiliar output produces manual installation guidance instead of assuming a plugin is absent.

Children have closed stdin, captured output, disabled Git terminal prompts, and process-tree timeouts (10 seconds for local checks; 75 seconds for the Codex remote catalog check; 60 seconds per installation command). Codex first checks the local `sonar` marketplace, avoiding the remote catalog when the plugin is installed there. Its remote fallback has time to complete Codex’s own 60-second network timeout. Failures produce one short warning during installation. Manual commands appear at the end of setup in a neutral “Plugin setup remaining” note, separate from the successful installed list. Cursor and OpenCode installations without a detected V2 CLI use the same end-of-setup note for their manual instructions. Timeout warnings name the command that exceeded its deadline. Agent output is not echoed, to avoid exposing authentication/configuration details. Missing commands, failed checks, unrecognized output, installer errors, and timeouts produce a warning and manual commands. An install is reported as successful only after a second list confirms it.

OpenCode is offered as a selectable plugin feature only when `opencode --version` confirms version 2 or later. Its `plugin list --standalone` probe uses a private server instead of starting the user’s background service. The parser recognizes the V2 CLI’s `ID / VERSION / SOURCE` table and “No plugins found”; unfamiliar output falls back to manual setup. OpenCode V1 keeps the existing upgrade notice and still receives the other integration settings. CLI-1506 now covers Cursor only.

## Release dependency and remaining validation

CLI-707 requires the skills-only plugin release **before** the CLI release. Confirm that each installation source above serves a plugin without MCP declarations; the plugin installer does not strip or rewrite the agent's plugin contents. MCP remains owned by the existing CLI integration.

Devin is not installed in the development environment used for CLI-110. Its documented `--local` and `--yes` flags are used, but its actual list output still needs a captured fixture, including installations alongside other plugins. Unknown output currently falls back to manual instructions. Pi's text parser is based on upstream source; verify against the supported Pi release before shipping. OpenCode V2.4.3 command help and upstream installer/list implementations were verified. A real package install was blocked by the corporate npm policy and temporary mirror authentication; its full install/load smoke test remains pending.

The ticket references `src/commands/integrate/CLAUDE.md`, which has been removed. This document records the behavior without introducing a file that overrides native `AGENTS.md` loading.

## References

- [Claude Code plugin commands](https://code.claude.com/docs/en/plugins/cli-reference)
- [Copilot CLI plugin reference](https://docs.github.com/en/copilot/reference/copilot-cli-reference/cli-plugin-reference)
- [Antigravity marketplace](https://antigravity.google/docs/marketplace/)
- [Devin CLI plugins](https://docs.devin.ai/cli/extensibility/plugins/overview)
- [Pi package management](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/packages.md)

- [Codex plugin listing](https://github.com/openai/codex/blob/rust-v0.165.0/codex-rs/cli/src/plugin_cmd.rs)
- [Codex remote catalog deadlines](https://github.com/openai/codex/blob/rust-v0.165.0/codex-rs/core-plugins/src/remote.rs)

- [OpenCode V2 plugin management](https://opencode.ai/docs/plugins)
- [OpenCode V2 list output implementation](https://github.com/anomalyco/opencode/blob/v2.4.3/packages/cli/src/commands/handlers/plugin/list.ts)
