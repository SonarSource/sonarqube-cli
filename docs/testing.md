---
title: Testing
description: Which test level to choose, the harnesses and fixtures to use, what to fake, and how to run tests.
---

# Testing

## Choose a test level

- Prefer integration tests; use unit tests when recreating a case through the harness is prohibitively complex. Follow an existing spec for the same area before extending test infrastructure.
- Integration tests live in `tests/integration/specs/`: they drive the compiled CLI through its commands.
- Unit tests live in `tests/unit/`: they call a module or command handler directly.
- Use E2E tests (`tests/e2e/`) only when the behavior depends on a real external system that the integration harness does not replace: the OS keychain, installer and binary downloads, SonarQube Cloud staging, or external tools.

## Harnesses and fixtures

Test through the public entry point: the `sonar` command in integration tests.

- Integration specs use a fresh `TestHarness`, compiled binary, temporary environment, fake keychain, and fake servers. Dispose the harness in `afterEach`. Use its state builder and existing Git helpers rather than hand-rolling fixtures.
- `TestHarness` is in `tests/integration/harness/index.ts`. Seed state and binaries with `harness.state()` (`tests/integration/harness/environment-builder.ts`).
- Start fake servers from the harness: `newFakeServer()` (SonarQube Server and Cloud), `newFakeBinariesServer()`, `newFakeGitHubServer()`, `newFakeGitLabServer()`, `newFakeUpdateScriptServer()`, `newFakeObservabilityServer()`.
- Reuse `tests/integration/harness/recording-stub.ts` for external-binary fixtures: compiled stubs run on Windows, and per-executable configuration prevents secrets/SCA stubs from sharing settings.
- Use `run()` for commands, `runWithStdin()` for piped input, and `runInteractive()` for prompt flows. Prompts gated by `console.canPrompt()` need `SONARQUBE_CLI_MOCK_TTY=1`; `runInteractive()` does not create a real terminal. Use `runWithRealTty()` when the test needs `process.stdin.isTTY` to be true, guarded with `it.skipIf(IS_WINDOWS)`. It disables browser launches by default.
- Unit command tests inject `FakeConsole` from `tests/_common/fake-console.ts`; use `setCanPrompt(false)` for noninteractive cases. Use the shared keychain test handle rather than the real keychain.
- The shared keychain test handle is `createKeychainTestHandle()` in `tests/unit/core/host/keychain-test-handle.ts`.
- To replace a dependency of a command in unit tests, inject it through `createCliRuntime()` (`src/core/commands/cli-runtime.ts`).

## Fake vs real

- Keep integration tests deterministic with fake network, keychain, and temporary files. E2E tests cover required real external dependencies; follow sibling specs' environment-variable skip behavior.
- Real in integration tests: the compiled CLI, the file system, and local Git repositories.
- Faked in integration tests: SonarQube, GitHub and GitLab APIs, binary downloads, the OS keychain, and agent CLIs (recording stubs).
- `harness.state().withSecretsBinaryInstalled()` installs the real `sonar-secrets`. Use `withSecretsBinaryResponding()` only for output the real one cannot produce, such as a crash.
- `harness.state().withContextAugmentationBinaryInstalled()` installs a compiled stub, not the real context-augmentation binary.

## Staging organizations

- SonarQube Cloud staging specs use `tests/e2e/_common/staging.ts`: organization `techsq-cli-e2e-tests` (EU), token `SONARQUBE_CLI_E2E_TOKEN`. Without the token they are skipped, not failed. `techsq-cli-e2e-tests-second` is a permanent, normally empty organization for tests that switch organizations; do not delete it. `techsq-cli-harbor` belongs to the Harbor benchmark; do not add test data there. Build the keys of temporary projects with `temporaryProjectKey`: CI deletes projects with such keys after three hours, so never use one for a permanent project.

## Telemetry isolation — all four safeguards are required

- Spawn the CLI through the harness or spread `ISOLATED_CLI_SPAWN_ENV` from `tests/_common/isolated-cli-env.ts`. It disables egress; hand-rolled spawns otherwise inherit production transmission.
- Every unit test enabling telemetry must set `SONAR_USER_HOME` to a temporary directory. Egress off still writes queued events; a later real CLI command could transmit a developer's queue.
- When clearing `__SQ_CLI_TELEMETRY_EGRESS` to exercise workers/draining, mock **both** `Bun.spawn` and the network transport in the same test file.
- Direct calls to `flushTelemetryEvents()` require the network transport mocked: its guard exists only in `flushTelemetry()`.
- To assert on delivered telemetry or Sentry events, use `harness.newFakeObservabilityServer()`: it switches egress to `loopback` and registers the hidden `sonar crash <command|timer|rejection>`. Telemetry arrives after the CLI exits, so wait with `waitForTelemetry()`.
- Sole exception: `tests/integration/specs/telemetry/sentry-startup-output.test.ts` runs the binary with production egress, all traffic routed to a refusing local proxy; do not copy it.

Use the shared isolated preload/spawn environment. `withTelemetryEnabled()` does not require `__SQ_CLI_TELEMETRY_FLUSH__=1`; that switch bypasses fact committing and breaks command-event assertions. Reset ambient project-UUID context between tests that use it. Read [telemetry guidance](../src/core/telemetry/AGENTS.md) for lifecycle changes.

## Avoid

- Module mocks (`mock.module`) of internal modules in new tests: use the harness, `FakeConsole`, or `createCliRuntime()` injection. The network and process mocks that telemetry isolation requires are not affected.
- E2E tests for behavior an integration or unit test covers.
- The real keychain, real network, or your own `SONAR_USER_HOME` in unit and integration tests.

## Run

- Run `bun run pretest:integration` once before iterating with `bun test <file>`; unit files need no setup. Use `bun run test:coverage` or `test:coverage:unit`, never `bun test --coverage`: native LCOV mislabels non-executable lines.

```bash
bun test tests/unit/core/state/state-manager.test.ts
bun run pretest:integration
bun test tests/integration/specs/<command>/<file>.test.ts
```

Repeat `bun run pretest:integration` after changes to the CLI source or test resources.
