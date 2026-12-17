#!/bin/bash
set -euo pipefail
ci="$(dirname "$0")/../../../ci"
mkdir -p /app
cd /app
git init -q -b main
printf 'def add(a, b):\n    return a + b\n' > main.py
printf '# demo\n\nA small calculator.\n' > README.md
git add -A
git -c user.name=Harbor -c user.email=harbor@localhost commit -q -m "Initial commit"
"$ci/install-agent-plugin.sh"
