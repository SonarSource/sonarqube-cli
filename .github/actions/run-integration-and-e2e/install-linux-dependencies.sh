#!/usr/bin/env bash
set -euo pipefail

max_attempts=3
retry_delay_seconds=10

for ((attempt = 1; attempt <= max_attempts; attempt++)); do
  echo "Install Linux dependencies: attempt ${attempt}/${max_attempts}"
  # Reject incomplete index refreshes instead of installing from stale indexes.
  if sudo apt-get update -o APT::Update::Error-Mode=any &&
    sudo apt-get install -y libsecret-1-0 gnome-keyring dbus-x11 unzip; then
    exit 0
  else
    status=$?
  fi

  if ((attempt == max_attempts)); then
    echo "Install Linux dependencies failed after ${max_attempts} attempts (exit ${status})." >&2
    exit "${status}"
  fi

  echo "Package setup failed (exit ${status}); retrying in ${retry_delay_seconds} seconds." >&2
  sleep "${retry_delay_seconds}"
done
