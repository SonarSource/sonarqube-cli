#!/bin/bash
mkdir -p /logs/verifier
auth_status_used=0
[ -n "$(awk -F'\t' '$3 ~ /^auth status/' /logs/sonar-calls.log 2>/dev/null)" ] && auth_status_used=1
jq -n --argjson a "$auth_status_used" '{reward: $a, auth_status_used: $a}' > /logs/verifier/reward.json
