#!/bin/bash
set -euo pipefail
ci="$(dirname "$0")/../../../ci"
mkdir -p /app
cd /app
git init -q -b main
git remote add origin https://github.com/SonarQubeIDE-IT-Tests/harbor-monorepo.git
mkdir -p services/api services/web services/worker
printf '# Monorepo\n\nServices: api, web, worker.\n' > README.md
printf '[project]\nname = "harbor-monorepo-api"\nversion = "0.1.0"\n' > services/api/pyproject.toml
printf 'def ping():\n    return "ok"\n' > services/api/main.py
printf '{"name": "harbor-monorepo-web", "version": "0.1.0"}\n' > services/web/package.json
printf 'console.log("web");\n' > services/web/index.js
printf '[project]\nname = "harbor-monorepo-worker"\nversion = "0.1.0"\n' > services/worker/pyproject.toml
printf 'def run():\n    return 1\n' > services/worker/worker.py
git add -A
git -c user.name=Harbor -c user.email=harbor@localhost commit -q -m "Initial commit"
"$ci/install-agent-plugin.sh"
