#!/bin/bash
set -euo pipefail
ci="$(dirname "$0")/../../../ci"
mkdir -p /app
cd /app
git init -q -b main
git remote add origin https://github.com/SonarQubeIDE-IT-Tests/harbor-existing-project.git
printf '# harbor-existing-project\n\nBilling helpers.\n' > README.md
printf '[project]\nname = "harbor-existing-project"\nversion = "0.1.0"\n' > pyproject.toml
printf 'def add(a, b):\n    return a + b\n' > main.py
git add -A
git -c user.name=Harbor -c user.email=harbor@localhost commit -q -m "Initial commit"
"$ci/install-agent-plugin.sh"
