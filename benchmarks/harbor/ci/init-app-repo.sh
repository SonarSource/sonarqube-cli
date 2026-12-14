#!/bin/bash
set -euo pipefail
mkdir -p /app
cd /app
git init -q
printf 'sonar.projectKey=techsq-cli-e2e_sonarqube-cli\nsonar.organization=%s\n' "${HB_SONAR_ORG:-sonarsource}" > sonar-project.properties
