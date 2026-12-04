#!/bin/bash
mkdir -p /logs/verifier
auth_status_used=0
if [ -f /logs/sonar-calls.log ]; then
  awk -F'\t' '$3 ~ /^auth status( |$)/ && $3 !~ /--help|(^| )-h( |$)/ {f=1} END {exit !f}' /logs/sonar-calls.log && auth_status_used=1
fi
jq -n --argjson a "$auth_status_used" '{reward: $a, auth_status_used: $a}' > /logs/verifier/reward.json
