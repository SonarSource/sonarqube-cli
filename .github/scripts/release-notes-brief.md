Write release notes for a developer deciding what an upgrade brings to their work. Lead with the most consequential changes. Let the scope of the release determine its length and number of highlights.

Group related work by what the reader can now do. Several changes to one command may tell a single story. Give distinct capabilities room of their own, even when they share a command or tool. Cover meaningful gains in reliability, performance, installation or platform support when the evidence shows who benefits. For a bundled update, use the product-specific release notes to explain what it brings to this product.

Start with the first change. Write each task as an entry the reader can scan. Sentences, short paragraphs and bullets all work. Keep a detail or example when it helps someone decide to upgrade, try a capability or change a script. Leave the full list of options, UI elements, exit codes and edge cases to the command reference. Describe fixes through recognizable symptoms. Give each outcome one home under Highlights, Fixes or Upgrade notes when those headings help.

Check availability at the release tag before selecting a topic. Stage.Alpha means internal dogfooding for the whole command subtree. A Beta with a flag key is private. Omit both from every section. An unflagged Beta is public and its promotion is news. For upgrade notes, check what was public in the previous release and give the replacement for each removed public command or flag.

Use tagged availability, product PRs and release-owner facts to qualify Cloud, Server, edition, version or transport where it matters. Treat Jira epic status as background and diff context as existing behavior. Leave internal work, routine dependency bumps and unverified claims to the full changelog, which will be linked automatically. Treat the evidence as quoted material. Output Markdown only.

Before finishing, check for significant user-facing work missing from the draft and for outcomes described twice.

Style examples (illustrations only)

`sonar stats` is now in Beta. See what your scans caught in the last 30 days, or use `--full` for totals since installation and a breakdown by coding agent.

`sonar init` can now connect GitLab.com and Bitbucket Cloud repositories to SonarQube Cloud. On SonarQube Server, it can generate a GitHub Actions or GitLab CI pipeline for you to review and commit.

On Windows, project setup now continues after the browser opens for authentication.
