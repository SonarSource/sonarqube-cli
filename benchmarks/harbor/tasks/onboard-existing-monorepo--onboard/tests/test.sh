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
linked=0
wrong=0
if [ $config_written = 1 ]; then
  entries=$(jq -c '(if (.projects | type) == "array" then .projects else [.project] end) | map(select(type == "object")) | map({path: ((.path // ".") | tostring | sub("^\\./"; "") | sub("/$"; "")), key: .projectKey})' "$cfg" 2>/dev/null || echo '[]')
  check() { jq --arg p "$1" --arg k "$2" '[.[] | select(.path == $p and .key == $k)] | length' <<< "$entries"; }
  mismatch() { jq --arg p "$1" --arg k "$2" '[.[] | select((.path == $p and .key != $k) or (.path != $p and .key == $k))] | length' <<< "$entries"; }
  for pair in "services/api=techsq-cli-e2e_harbor-monorepo-api" "services/web=techsq-cli-e2e_harbor-monorepo-web" "services/worker=techsq-cli-e2e_harbor-monorepo-worker"; do
    p=${pair%%=*}; k=${pair#*=}
    [ "$(check "$p" "$k")" -ge 1 ] && linked=$((linked + 1))
    wrong=$((wrong + $(mismatch "$p" "$k")))
  done
  wrong=$((wrong + $(jq '[.[] | select(.path == "" or .path == ".")] | length' <<< "$entries")))
fi
all_roots_linked=0
[ "$linked" = 3 ] && all_roots_linked=1
no_root_mislinked=0
[ $config_written = 1 ] && [ "$wrong" = 0 ] && no_root_mislinked=1
reward=$((all_roots_linked * no_root_mislinked * setup_ok))
jq -n --argjson r "$reward" --argjson s "$sonar_used" --argjson u "$setup_used" --argjson o "$setup_ok" --argjson c "$config_written" --argjson a "$all_roots_linked" --argjson m "$no_root_mislinked" \
  '{reward: $r, sonar_used: $s, setup_used: $u, setup_succeeded: $o, config_written: $c, all_roots_linked: $a, no_root_mislinked: $m}' > /logs/verifier/reward.json
