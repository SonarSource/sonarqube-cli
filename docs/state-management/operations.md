---
title: State file operations and troubleshooting
description: Inspect the state file, token storage, backward compatibility, and troubleshooting.
---

# State file operations

## Common Operations

### View Current State

```bash
cat ~/.sonar/sonarqube-cli/state.json | jq .
```

### Check Authentication Status

```bash
cat ~/.sonar/sonarqube-cli/state.json | jq '.auth'
```

### View Installed Hooks

```bash
cat ~/.sonar/sonarqube-cli/state.json | jq '.agents."claude-code".hooks.installed'
```

### View Installed Dependencies

```bash
cat ~/.sonar/sonarqube-cli/state.json | jq '.dependencies.installed'
```

---

## Important Notes

### Token Storage

**Tokens are NOT stored in the state file.** They are stored securely in the OS credential store via [`Bun.secrets`](https://bun.com/docs/runtime/secrets):

- **macOS**: Keychain Services
- **Linux**: libsecret (GNOME Keyring, KWallet, etc.)
- **Windows**: Windows Credential Manager

The keychain account is the hostname of the connection's `serverUrl`. The organization is not part of it.
After an update, the CLI moves a token that an older CLI stored under `hostname:org` to the hostname account.
The move runs once. If it fails, the CLI warns and does not retry, and the old `hostname:org` entry stays in the keychain until you remove it by hand.
Sensitive `sonar config` values use `config/<key>` accounts in the same keychain service.
Non-sensitive ones are stored in `~/.sonar/sonarqube-cli/cli-config.properties`, where values are literal (backslashes are not escapes).

### State Modification

The state file is managed automatically by the CLI. Direct manual editing is not recommended. Use CLI commands instead:

```bash
# Add authentication
sonar auth login -s https://sonarcloud.io -o my-org

# Configure Claude Code integration
sonar integrate claude

# Install a Git hook integration
sonar integrate git --hook pre-commit

# Check status
sonar auth status

# Disable telemetry
sonar config set telemetry.enabled false
```

### Backward Compatibility

When the CLI is upgraded, it automatically migrates the state to the new format if needed. The `version` field indicates the state format version.

---

## Troubleshooting

### State File Not Found

If `~/.sonar/sonarqube-cli/state.json` doesn't exist, the CLI falls back to a default in-memory state and creates the file the first time it persists configuration.

### Invalid JSON

If the state file becomes corrupted:

```bash
# Backup the corrupted file
cp ~/.sonar/sonarqube-cli/state.json ~/.sonar/sonarqube-cli/state.json.backup

# Reset to a clean state (requires re-authentication)
rm ~/.sonar/sonarqube-cli/state.json
```

When the file cannot be parsed, the CLI falls back to a default in-memory state until it can write a new valid state file.

### Lost Authentication

If state entries are lost but tokens remain in the keychain:

```bash
# Inspect the active connection
sonar auth status

# Re-authenticate to recreate the missing state entries
sonar auth login -s https://sonarcloud.io -o my-org
```
