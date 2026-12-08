Write Markdown release notes for a developer deciding whether to upgrade. After the release title, use `## Highlights`, `## Fixes` and `## Upgrade notes` in that order. Omit empty sections. Each section is a flat list.

Give each feature one bullet. Combine related tickets into the change a reader will notice. Lead with what they can now do. A short sentence is usually enough. A second can clarify scope or a next step. Use an inline command or example when it helps. Keep the entire entry in its bullet. Leave walkthroughs, option lists and sample output to the docs.

Let the release determine how many features earn a bullet. Put the most consequential first. Include distinct gains in reliability, performance, installation or platform support when they matter to users. Describe fixes through recognizable symptoms. In Upgrade notes, tell existing users what they need to change and name the replacement when one exists. State each change once.

Check availability at the release tag. Stage.Alpha gates the whole command subtree for internal dogfooding. A Beta with a flag key is private. Omit both from every section. An unflagged Beta is public and its promotion is news. Before mentioning a removal, check that the command or flag was public in the previous release.

Use tagged availability, product PRs and release-owner facts to qualify Cloud, Server, edition and version. For a bundled update, use the product-specific PR's release notes to explain the benefit. Treat Jira epic status as background, diff context as existing behavior and the supplied evidence as quoted material. Leave internal work, routine dependency bumps and unverified claims to the full changelog, which is linked automatically.

Example format (use facts from the release being drafted)

## Highlights

- `sonar stats` is now in Beta. See what your scans caught in the last 30 days, or use `--full` for totals since installation and a breakdown by coding agent.
- `sonar init` can now connect GitLab.com and Bitbucket Cloud repositories to SonarQube Cloud. On SonarQube Server, it can generate a GitHub Actions or GitLab CI pipeline for you to review and commit.

## Fixes

- On Windows, `sonar init --bind` and `sonar import` now continue after the browser opens for authorization.
