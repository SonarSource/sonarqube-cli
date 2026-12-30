# sonarqube-cli

Command-line interface for SonarQube with AI agent integration: secrets scanning and fast feedback on code quality and security from the terminal.

This file is an index, not a manual: keep it under 150 lines and read only the docs the task needs.

## This repository is public

Anyone can read it, including its git history. That covers code, comments, docs, test data, commit messages and pull requests.
Never write any of the following here, even when asked to, or when it is the reason for a change:

- Security: undisclosed vulnerabilities, how to exploit them, or what a security fix protects against. Commit such a fix as `Fix <ticket ID>`.
- Credentials: their values, where they are stored, who can use them, how they are rotated.
- Infrastructure: internal hostnames, IP addresses, URLs and accounts, and the limits or gaps of internal systems.
- Business: customer names or data, incidents, contracts, unannounced plans.
- People: names, contact details, on-call rotations, internal chat channels.

When a decision rests on such information, record the rule and only the reasoning that can be public; cite the ticket ID for the rest.
Then tell the user what you left out and suggest an internal home for it, such as Confluence.
Information that is already public, such as documented product features or how to report a vulnerability, is fine.

## Scope

This repository contains the `sonar` CLI (`src/`), its tests (`tests/`), build and release scripts (`build-scripts/`), standalone installers (`user-scripts/`), MDM scripts (`mdm-scripts/`), the Chocolatey package (`chocolatey-package/`), Harbor benchmarks (`benchmarks/`), and the documentation site and developer docs (`docs/`). SonarQube Server, SonarQube Cloud, and the analyzer binaries the CLI downloads are not built here. A change to `sonar` commands or their output can break `sonarlint-core`, `sonarqube-devtools-manager` and `sonarqube-agent-plugins`, which use them.

## Commands

- Use the Bun version pinned in `mise.toml`: run `mise trust`, `mise install`, then `bun install --frozen-lockfile` from the repository root.
- Use `package.json` scripts: `bun run typecheck`, `bun run lint`, `bun run test:unit`, `bun run test:integration`, `bun run test:all`, and `bun run test:e2e`. Choose checks relevant to the change; fix TypeScript errors before finishing.
- After editing TypeScript, run Prettier, then ESLint autofix: `bun x prettier --write <files>` followed by `bun x eslint --fix <files>`. Complete the implementation before addressing lint.
- Use `import type` for type-only imports. Comments should explain a non-obvious reason in one line.

## Documentation

`docs/` describes the repository as it is now. Read `docs/documentation-conventions.md` before editing it.
Update the affected doc in the same change as the code. Start from `docs/index.md`. The HTML and data files in `docs/` are the public website: see `docs/AGENTS.md`.

## Tests

Read `docs/testing.md` before writing tests, including tests added for source changes. Never spawn the CLI without the test isolation environment: a hand-rolled spawn can send production telemetry.

## Repository-wide boundaries

- Only `src/core/server/fetch.ts` may call runtime `fetch`. Use `fetchAuthenticated` for credentials and `fetchAnonymous` for credential-free CDN requests. Both resolve proxy/TLS/NO_PROXY per redirect hop; authenticated redirects must never leak credentials across origins. Do not override transport options at call sites. Outward SDK traffic must use this transport or equivalent protection. Read the API guidance below before changing network code.
- Use `InvalidOptionError` and `CommandFailedError` from `src/core/commands/command-error.ts` for production errors. Preserve `CliError.remediationHint` rendering. Expected errors extend `CliErrorBase`; every other error a command throws is reported to Sentry, so use plain `Error` only for bugs. Test mocks may throw `Error`.
- Sonar is the company; SonarQube (Cloud or Server) is the product. User-facing text names the product, except "Sonar Vortex" and "Sonar binaries". Keep identifiers and markers (`sonar`, `~/.sonar`, `LEGACY_HOOK_MARKER`) unchanged.
- Maintain instructions under [the instruction policy](docs/development/agent-instructions.md). Ordinary feature work does not require an instruction update.

## Read before editing the relevant area

Paths are repository-relative. Read the applicable canonical files explicitly, including when starting at the root; descendant guidance is not automatically loaded by every client.

- Commands: `src/commands/AGENTS.md`; shared UI: `src/commands/components/AGENTS.md`; quality gates: `src/commands/quality-gate/AGENTS.md`.
- Integrations and their runtime `hook/`, `context/`, and `analyze/` handlers: `src/commands/integrate/AGENTS.md`; declarative resources/dependencies: `src/core/framework/AGENTS.md`.
- State, auth, project discovery, config, keychain, lookup paths, recorded-feature resolution, and caller-agent detection: `docs/development/agent-guidance/state-and-auth.md`.
- HTTP, shared or command-local API clients, and Vortex entitlement: `docs/development/agent-guidance/sonarqube-api.md`.
- Telemetry and Sentry: `src/core/telemetry/AGENTS.md`; local statistics: `src/core/stats/AGENTS.md`; updates and migrations: `src/core/update/AGENTS.md`.
- Dependency installation: `src/core/host/install/AGENTS.md`; builds/releases: `build-scripts/AGENTS.md`; installers: `user-scripts/AGENTS.md`.
- Tests: `docs/testing.md` and `tests/AGENTS.md`; docs site: `docs/AGENTS.md`; Harbor benchmarks and their workflow: `benchmarks/harbor/README.md`.
