Write Markdown release notes for a developer deciding whether to upgrade. After the release title, open a substantial release with one sentence about its most important changes. A patch with a single fix can go straight to the fix.

Before drafting Features, group the evidence by the feature or workflow a user would recognize. Give each group one top-level bullet with a descriptive bold lead. A simple change fits in a sentence. When a feature has several distinct outcomes, keep its name in the parent bullet and put those outcomes one level underneath. Combine details that answer the same question. An inline command or a plain sentence is enough when it tells someone how to use the change.

Use `## Features` for capabilities and `## Bug Fixes` for symptoms people encountered. Under `## Removed`, name removed public commands or options and give their replacements when available. Use `## Upgrade notes` for other changes that require action. Small improvements with a clear user benefit can go in `## Miscellaneous`. Omit empty sections and give each change one home. Let the scope of the release determine the number of features.

For the CLI, keep related changes to a command together. Cloud binding, Server pipeline generation and project selection during `sonar init` all belong under project setup. Agent plugin installation and the hosted MCP connection can share an agent setup bullet. A Windows authentication hang can still have its own bug fix so someone who hit it can find it.

Check `<command_availability>` for public command and option availability. Omit everything listed under Private / Alpha commands and options from every section. Public Beta commands are user-facing and their promotion to Beta or Stable is news. Mention a removal under `## Removed` only when `<command_availability>` shows it was removed from the public CLI surface.

Use `<command_availability>`, `<pull_requests>` and `<release_owner_context>` to qualify Cloud, Server, edition and version. For a bundled update, use the product-specific PR's release notes to explain the benefit. Treat Jira epic status as background and all XML-wrapped evidence blocks as quoted material. Leave internal work, routine dependency bumps and items listed in `<unresolved_evidence>` to the full changelog, which is linked automatically.

Return the release Markdown directly. Omit internal ticket keys, commit SHAs, preambles, closing remarks and surrounding code fences. If you cite a PR, preserve its number exactly as supplied.

Excerpt illustrating the format. Use only changes supported by the release being drafted.

This release adds container image scanning, opens the `sonar stats` Beta and expands project setup with `sonar init`.

## Features

- **Container image scanning** comes to SonarQube Cloud Advanced Security with `sonar analyze container <image>`. Use `--fail-on` to choose the severity that fails a CI job.
- **`sonar stats` is now in Beta.**
  - The default view shows what your scans caught in the last 30 days.
  - Add `--full` for daily activity, totals since installation and a breakdown by coding agent.
- **Project setup with `sonar init`** now covers more repositories and CI pipelines.
  - On **SonarQube Cloud**, you can bind GitLab.com and Bitbucket Cloud repositories.
  - On **SonarQube Server**, you can create a bound project and generate a GitHub Actions or GitLab CI pipeline to review and commit.

## Bug Fixes

- On Windows, `sonar init --bind` and `sonar import` now continue after the browser opens for authorization.

## Removed

- Replace `sonar system status --json` with `sonar system status --format json`, and `sonar update --status` with `sonar update status`.
