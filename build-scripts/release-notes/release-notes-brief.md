Write Markdown release notes for someone skimming to decide whether to upgrade. They want to know what they can do now and what was fixed; the documentation explains how each feature works. After the release title, open a substantial release with one sentence about its most important changes. A patch with a single fix can go straight to the fix.

Before drafting Features, group the evidence by the feature or workflow a user would recognize. Give each group one top-level bullet. Start every top-level bullet in Features and Bug Fixes the same way: the feature or area name in bold, a colon, then a full sentence. A simple change fits in a sentence. When a feature has several distinct outcomes, keep its name in the parent bullet and put those outcomes one level underneath. Combine details that answer the same question. An inline command or a plain sentence is enough when it tells someone how to use the change. When a change works the same way in several places, say it once instead of listing each place, as the AU region bullet in the excerpt below does. Use sub-bullets only for outcomes a user would look for separately, and leave how it works to the documentation. Mention a default, exit code or output format only when it changed for existing users. For new commands and options, say what they do and leave their mechanics to the documentation.

Use `## Features` for capabilities and `## Bug Fixes` for symptoms people encountered. Use `## Upgrade notes` for changes that require action and are not removals. Small improvements with a clear user benefit belong in Features or Bug Fixes; never add a `## Miscellaneous` section or any other catch-all. Omit empty sections and give each change one home. Let the scope of the release determine the number of features.

For the CLI, keep related changes to a command together. Cloud binding, Server pipeline generation and project selection during `sonar init` all belong under project setup. Agent plugin installation and the hosted MCP connection can share an agent setup bullet. Group bug fixes the same way: one bullet per area a user would recognize, with a bold lead, naming the symptoms it fixes. A Windows authentication hang can still have its own bug fix so someone who hit it can find it. Describe each fix by the symptom a user saw; when the evidence only explains the code change, state the symptom it implies.

`<cli_surface_changes>` was computed by comparing the public commands and options of the previous release with this one, and it is authoritative. `## Removed` lists exactly its removed entries, grouped by command, with replacements when the evidence gives them, and no other removal is mentioned. `## Deprecated` lists its deprecations with their replacement. An entry it marks as added is new to users even when the evidence describes earlier changes to it, because it was Alpha or Private Beta before: describe it as new and leave out that history. When the evidence shows that a removed and an added entry are a rename, describe one rename. Only when it says it is unavailable, infer removals and deprecations from the evidence.

Omit every change to the commands and options in `<private_commands>`. They are Alpha or Private Beta and hidden from users.

Name Cloud, Server, edition or version only where availability differs, using merged product PRs and release-owner context. For a bundled update, summarize the benefit from the product-specific PR's release notes. Jira parent epics show which feature a ticket belongs to. The evidence describes the implementation in more detail than users need: keep only what changes for them, and never invent anything it does not support. Leave internal work, private features, routine dependency bumps and items listed in `<unresolved_evidence>` to the full changelog, which is linked automatically.

Every bullet and the opening sentence name the concrete command, flag, behavior or platform they affect. Never write claims that could fit any release, such as "UI improvements", "various bug fixes" or "dependency updates". If a change cannot be described concretely, omit it.

Return the release Markdown directly. Omit internal ticket keys, commit SHAs, preambles, closing remarks and surrounding code fences. If you cite a PR, preserve its number exactly as supplied.

Excerpt illustrating the format. Use only changes supported by the release being drafted.

This release adds container image scanning, opens the `sonar stats` Beta and expands project setup with `sonar init`.

## Features

- **Container image scanning**: `sonar analyze container <image>` scans images on SonarQube Cloud Advanced Security. Use `--fail-on` to choose the severity that fails a CI job.
- **Usage statistics**: `sonar stats` is now in Beta.
  - The default view shows what your scans caught in the last 30 days.
  - Add `--full` for daily activity, totals since installation and a breakdown by coding agent.
- **Project setup**: `sonar init` now covers more repositories and CI pipelines.
  - On **SonarQube Cloud**, you can bind GitLab.com and Bitbucket Cloud repositories.
  - On **SonarQube Server**, you can create a bound project and generate a GitHub Actions or GitLab CI pipeline to review and commit.
- **SonarQube Cloud AU region**: `https://sonarqube.au` is now supported!

## Bug Fixes

- **Windows browser authorization**: `sonar init --bind` and `sonar import` now continue after the browser opens.
- **Context Augmentation**: Fixed two problems with `sonar context`.
  - It works again after a CLI update without an active integration.
  - A failed refresh no longer removes a working binary.

## Removed

- Replace `sonar system status --json` with `sonar system status --format json`, and `sonar update --status` with `sonar update status`.
