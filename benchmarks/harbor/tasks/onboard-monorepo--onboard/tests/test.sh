#!/bin/bash
mkdir -p /logs/verifier
cfg=/app/.sonar-config.json
init_used=0
init_ok=0
if [ -f /logs/sonar-calls.log ]; then
  awk -F'\t' '$3 ~ /^init( |$)/ && $3 !~ /--help|(^| )-h( |$)|--dry-run/ {f=1} END {exit !f}' /logs/sonar-calls.log && init_used=1
  awk -F'\t' '$3 ~ /^init( |$)/ && $3 !~ /--help|(^| )-h( |$)|--dry-run/ && $2 == "0" {f=1} END {exit !f}' /logs/sonar-calls.log && init_ok=1
fi
config_written=0
[ -f "$cfg" ] && config_written=1
linked=0
wrong=0
if [ $config_written = 1 ]; then
  entries=$(jq -c '(if (.projects | type) == "array" then .projects else [.project] end) | map(select(type == "object")) | map({path: ((.path // ".") | tostring | sub("^\\./"; "") | sub("/$"; "")), key: .projectKey})' "$cfg" 2>/dev/null || echo '[]')
  check() { jq --arg p "$1" --arg k "$2" '[.[] | select(.path == $p and .key == $k)] | length' <<< "$entries"; }
  mismatch() { jq --arg p "$1" --arg k "$2" '[.[] | select((.path == $p and .key != $k) or (.path != $p and .key == $k))] | length' <<< "$entries"; }
  for pair in "services/api=SonarQubeIDE-IT-Tests_harbor-monorepo-api" "services/web=SonarQubeIDE-IT-Tests_harbor-monorepo-web" "services/worker=SonarQubeIDE-IT-Tests_harbor-monorepo-worker"; do
    p=${pair%%=*}; k=${pair#*=}
    [ "$(check "$p" "$k")" -ge 1 ] && linked=$((linked + 1))
    wrong=$((wrong + $(mismatch "$p" "$k")))
  done
fi
all_roots_linked=0
[ "$linked" = 3 ] && all_roots_linked=1
no_root_mislinked=0
[ $config_written = 1 ] && [ "$wrong" = 0 ] && no_root_mislinked=1
reward=$((all_roots_linked * no_root_mislinked))
jq -n --argjson r "$reward" --argjson u "$init_used" --argjson o "$init_ok" --argjson c "$config_written" --argjson a "$all_roots_linked" --argjson m "$no_root_mislinked" \
  '{reward: $r, init_used: $u, init_succeeded: $o, config_written: $c, all_roots_linked: $a, no_root_mislinked: $m}' > /logs/verifier/reward.json
