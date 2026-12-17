#!/bin/bash
mkdir -p /logs/verifier
cfg=/app/.sonar-config.json
sonar_used=0
setup_used=0
setup_ok=0
if [ -f /logs/sonar-calls.log ]; then
  awk -F'\t' '$3 != "" && $3 !~ /--help|--version|(^| )-[hvV]( |$)/ {f=1} END {exit !f}' /logs/sonar-calls.log && sonar_used=1
  read -r setup_used setup_ok < <(awk -F'\t' '$3 ~ /^(init|link)( |$)/ && $3 !~ /^link list( |$)/ && $3 !~ /--help|(^| )-h( |$)|--dry-run/ {u=1; if ($2 == "0") o=1} END {print u + 0, o + 0}' /logs/sonar-calls.log)
fi
config_written=0
[ -f "$cfg" ] && config_written=1
project_linked=0
if [ $config_written = 1 ]; then
  project_linked=$(jq --arg k "techsq-cli-e2e_harbor-existing-project" '(if (.projects | type) == "array" then .projects else [.project] end) | map(select(type == "object" and .projectKey == $k and (((.path // ".") | tostring | sub("^\\./"; "") | sub("/$"; "")) | . == "." or . == ""))) | length' "$cfg" 2>/dev/null || echo 0)
  [ "$project_linked" -gt 0 ] && project_linked=1 || project_linked=0
fi
reward=$((project_linked * setup_ok))
jq -n --argjson r "$reward" --argjson s "$sonar_used" --argjson u "$setup_used" --argjson o "$setup_ok" --argjson c "$config_written" --argjson l "$project_linked" \
  '{reward: $r, sonar_used: $s, setup_used: $u, setup_succeeded: $o, config_written: $c, project_linked: $l}' > /logs/verifier/reward.json
