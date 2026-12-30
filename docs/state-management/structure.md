---
title: State file structure
description: Location, sections, and fields of the CLI state file.
---

# State Management

The SonarQube CLI maintains persistent state in `~/.sonar/sonarqube-cli/state.json`. This document explains the state file structure, its fields, and provides examples for different scenarios.

## Overview

The state file persists configuration across CLI invocations and stores:

- **Authentication**: Server connections details. Tokens are stored securely in system keychain, NOT in the state file
- **Legacy Agent Configuration**: Backward-compatible agent status plus legacy hook and skill lists
- **Agent Extension Registry**: Per-project/global hooks, skills, and instruction files installed for agents
- **Declarative Integrations**: Generic records of installed integrations, features, resources, and operations
- **Dependency Metadata**: Installed external binaries like sonar-secrets
- **Telemetry Data**: Anonymous usage statistics and pending telemetry events
- **Stats Data**: Legacy local-only stats consent, moved to the config store

## Location

```text
~/.sonar/sonarqube-cli/state.json
```

## State Structure

### Root Level

| Field             | Type                  | Description                                         |
| ----------------- | --------------------- | --------------------------------------------------- |
| `version`         | string                | State format version (currently `"1.0"`)            |
| `lastUpdated`     | ISO 8601 timestamp    | When state was last modified                        |
| `auth`            | AuthState             | Authentication and server connections               |
| `agents`          | AgentsState           | Configuration for each agent (Claude Code, etc.)    |
| `config`          | CliConfig             | CLI configuration metadata                          |
| `tools`           | ToolsState (optional) | Legacy, superseded by `dependencies`                |
| `dependencies`    | DependenciesState     | Installed binaries shared by declarative features   |
| `telemetry`       | TelemetryState        | Telemetry configuration and pending events          |
| `stats`           | StatsState (optional) | Legacy stats consent, moved to the config store     |
| `agentExtensions` | AgentExtension[]      | Installed agent extensions per project/global scope |
| `integrations`    | IntegrationsState     | Generic declarative integration install records     |

### Auth Section

| Field                | Type              | Description                                  |
| -------------------- | ----------------- | -------------------------------------------- |
| `isAuthenticated`    | boolean           | Whether at least one valid connection exists |
| `connections`        | AuthConnection[]  | List of configured server connections        |
| `activeConnectionId` | string (optional) | ID of the currently active connection        |

#### AuthConnection Fields

| Field             | Type                    | Required | Description                                 |
| ----------------- | ----------------------- | -------- | ------------------------------------------- |
| `id`              | string                  | ✅       | Hash identifier (from serverUrl + orgKey)   |
| `type`            | 'cloud' \| 'on-premise' | ✅       | Server type classification                  |
| `serverUrl`       | string                  | ✅       | Server URL (e.g., `https://sonarcloud.io`)  |
| `orgKey`          | string                  | ❌\*     | Organization key (for SonarQube Cloud only) |
| `region`          | 'eu' \| 'us' \| 'au'    | ❌\*     | Cloud region (for SonarQube Cloud only)     |
| `authenticatedAt` | ISO 8601 timestamp      | ✅       | When connection was established             |

\*Required only for SonarQube Cloud connections

### Agents Section

The `agents` section is kept for compatibility with existing agent-specific setup flows. Newer integrations may also write to `agentExtensions` and `integrations`.

| Field            | Type        | Description                     |
| ---------------- | ----------- | ------------------------------- |
| `claude-code`    | AgentConfig | Claude Code agent configuration |
| `[other-agents]` | AgentConfig | Future agents can be added      |

#### AgentConfig Fields

| Field                    | Type                          | Description                           |
| ------------------------ | ----------------------------- | ------------------------------------- |
| `configured`             | boolean                       | Whether agent is fully configured     |
| `configuredAt`           | ISO 8601 timestamp (optional) | When agent was configured             |
| `configuredByCliVersion` | string (optional)             | CLI version that configured the agent |
| `hooks.installed`        | InstalledHook[]               | List of installed hooks               |
| `skills.installed`       | InstalledSkill[]              | List of installed skills              |

#### Hook Types

- `PreToolUse`: Executes before Claude Code invokes a tool
- `PostToolUse`: Executes after Claude Code invokes a tool
- `SessionStart`: Executes when Claude Code session starts
- `UserPromptSubmit`: Executes when the user submits a prompt

### Agent Extensions Section

The `agentExtensions` registry stores per-project or global artifacts installed for an agent, such as hooks, skills, and instruction files.

| Field             | Type             | Description                |
| ----------------- | ---------------- | -------------------------- |
| `agentExtensions` | AgentExtension[] | Installed agent extensions |

#### Base Agent Extension Fields

| Field                 | Type               | Description                                            |
| --------------------- | ------------------ | ------------------------------------------------------ |
| `id`                  | string             | Stable state entry identifier                          |
| `agentId`             | string             | Agent identifier, e.g. `claude-code`                   |
| `projectRoot`         | string             | Absolute path to the associated project or global root |
| `global`              | boolean            | Whether the extension was installed globally           |
| `projectKey`          | string (optional)  | SonarQube project key associated with the extension    |
| `orgKey`              | string (optional)  | SonarQube Cloud organization key                       |
| `serverUrl`           | string (optional)  | SonarQube server URL                                   |
| `updatedByCliVersion` | string             | CLI version that last updated the extension            |
| `updatedAt`           | ISO 8601 timestamp | Last update time                                       |

#### Agent Extension Variants

- `HookExtension`: `kind: 'hook'`, plus `name` and `hookType`
- `SkillExtension`: `kind: 'skill'`, plus `name` and optional `version`
- `InstructionsExtension`: `kind: 'instructions'`, plus `name`

### Config Section

| Field        | Type   | Description             |
| ------------ | ------ | ----------------------- |
| `cliVersion` | string | Latest CLI version used |

### Tools Section

Legacy. Entries are folded into `dependencies.installed` on load and this list is deleted.

| Field       | Type            | Description              |
| ----------- | --------------- | ------------------------ |
| `installed` | InstalledTool[] | Array of installed tools |

#### InstalledTool Fields

| Field                   | Type               | Description                             |
| ----------------------- | ------------------ | --------------------------------------- |
| `name`                  | string             | Tool identifier (e.g., `sonar-secrets`) |
| `version`               | string             | Installed tool version                  |
| `path`                  | string             | Full path to tool binary                |
| `installedAt`           | ISO 8601 timestamp | Installation time                       |
| `installedByCliVersion` | string             | CLI version that installed the tool     |

### Telemetry Section

| Field            | Type                   | Description                             |
| ---------------- | ---------------------- | --------------------------------------- |
| `enabled`        | boolean                | Legacy, now the `telemetry.enabled` key |
| `firstUseDate`   | ISO 8601 timestamp     | When the CLI was first used             |
| `installationId` | string (optional)      | Stable installation identifier          |
| `events`         | StoredTelemetryEvent[] | Pending telemetry events not yet sent   |

### Stats Section

Independent of the `telemetry` section above: this data is never transmitted, and is consumed only locally.
Legacy: consent now lives in the `stats.enabled` config key, and post-update moves this object there and removes it.

| Field     | Type    | Description                               |
| --------- | ------- | ----------------------------------------- |
| `enabled` | boolean | Legacy, now `stats.enabled` in the config |

### Integrations Section

The `integrations.installed` registry is the generic state surface for declarative integrations such as Git, Claude, Copilot, and future tools. It records which integration has installed features and where each feature was installed.

| Field       | Type                   | Description                        |
| ----------- | ---------------------- | ---------------------------------- |
| `installed` | InstalledIntegration[] | Installed declarative integrations |

#### InstalledIntegration Fields

| Field                   | Type                          | Description                                      |
| ----------------------- | ----------------------------- | ------------------------------------------------ |
| `id`                    | string                        | Stable state entry identifier                    |
| `integrationId`         | string                        | Integration identifier                           |
| `installedByCliVersion` | string                        | CLI version that first installed the integration |
| `installedAt`           | ISO 8601 timestamp            | Initial installation time                        |
| `updatedByCliVersion`   | string                        | CLI version that last updated the integration    |
| `updatedAt`             | ISO 8601 timestamp            | Last update time                                 |
| `features`              | InstalledIntegrationFeature[] | Features installed for this integration          |

#### InstalledIntegrationFeature Fields

| Field                   | Type                            | Description                                   |
| ----------------------- | ------------------------------- | --------------------------------------------- |
| `featureId`             | string                          | Feature identifier from the declaration       |
| `scope`                 | `'project' \| 'global'`         | Installation scope                            |
| `targetRoot`            | string                          | Root path associated with this feature target |
| `installedByCliVersion` | string                          | CLI version that first installed the feature  |
| `installedAt`           | ISO 8601 timestamp              | Initial installation time                     |
| `updatedByCliVersion`   | string                          | CLI version that last updated the feature     |
| `updatedAt`             | ISO 8601 timestamp              | Last update time                              |
| `resources`             | InstalledIntegrationResource[]  | Resources applied for the feature             |
| `operations`            | InstalledIntegrationOperation[] | Operations applied for the feature            |
| `attrs`                 | object (optional)               | Command-specific scalar metadata              |

#### InstalledIntegrationResource Fields

| Field                 | Type               | Description                                                     |
| --------------------- | ------------------ | --------------------------------------------------------------- |
| `id`                  | string             | Resource identifier from the declaration                        |
| `resourceType`        | string             | Resource type, e.g. `whole-file`, `json-patch`, or `yaml-patch` |
| `version`             | string (optional)  | Resource declaration version                                    |
| `path`                | string (optional)  | Resolved path for resources written to disk                     |
| `updatedByCliVersion` | string             | CLI version that last updated the resource                      |
| `updatedAt`           | ISO 8601 timestamp | Last resource update time                                       |

#### InstalledIntegrationOperation Fields

| Field                 | Type               | Description                               |
| --------------------- | ------------------ | ----------------------------------------- |
| `id`                  | string             | Operation identifier from the declaration |
| `version`             | string (optional)  | Operation declaration version             |
| `updatedByCliVersion` | string             | CLI version that last ran the operation   |
| `updatedAt`           | ISO 8601 timestamp | Last operation execution time             |
