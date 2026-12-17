#!/bin/bash
mkdir -p /logs/verifier
sonar_used=0
if [ -f /logs/sonar-calls.log ]; then
  awk -F'\t' '$3 != "" && $3 !~ /--help|--version|(^| )-[hvV]( |$)/ {f=1} END {exit !f}' /logs/sonar-calls.log && sonar_used=1
fi
jq -n --argjson s "$sonar_used" '{reward: $s, sonar_used: $s}' > /logs/verifier/reward.json
