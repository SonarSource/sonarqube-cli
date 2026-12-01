#!/bin/bash
mkdir -p /logs/verifier
init_used=0
if [ -f /logs/sonar-calls.log ]; then
  awk -F'\t' '$3 ~ /^init( |$)/ && $3 !~ /--help|--dry-run|(^| )-h( |$)/ {f=1} END {exit !f}' /logs/sonar-calls.log && init_used=1
fi
jq -n --argjson i "$init_used" '{reward: $i, init_used: $i}' > /logs/verifier/reward.json
