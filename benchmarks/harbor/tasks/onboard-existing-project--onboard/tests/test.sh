#!/bin/bash
mkdir -p /logs/verifier
cfg=/app/.sonar-config.json
init_used=0
init_ok=0
if [ -f /logs/sonar-calls.log ]; then
  read -r init_used init_ok < <(awk -F'\t' '$3 ~ /^init( |$)/ && $3 !~ /--help|(^| )-h( |$)|--dry-run/ {u=1; if ($2 == "0") o=1} END {print u + 0, o + 0}' /logs/sonar-calls.log)
fi
config_written=0
[ -f "$cfg" ] && config_written=1
project_linked=0
if [ $config_written = 1 ]; then
  project_linked=$(jq --arg k "SonarQubeIDE-IT-Tests_harbor-existing-project" '(if (.projects | type) == "array" then .projects else [.project] end) | map(select(type == "object" and .projectKey == $k and (((.path // ".") | tostring | sub("^\\./"; "") | sub("/$"; "")) | . == "." or . == ""))) | length' "$cfg" 2>/dev/null || echo 0)
  [ "$project_linked" -gt 0 ] && project_linked=1 || project_linked=0
fi
reward=$((project_linked * init_ok))
jq -n --argjson r "$reward" --argjson u "$init_used" --argjson o "$init_ok" --argjson c "$config_written" --argjson l "$project_linked" \
  '{reward: $r, init_used: $u, init_succeeded: $o, config_written: $c, project_linked: $l}' > /logs/verifier/reward.json
