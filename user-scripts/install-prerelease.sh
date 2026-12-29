#!/usr/bin/env bash
set -euo pipefail

INSTALL_DIR="$HOME/.local/share/sonarqube-cli/bin"
BINARY_NAME="sonar"
TMP_DIR=""

cleanup() {
  [[ -n "$TMP_DIR" ]] && rm -rf "$TMP_DIR"
}
trap cleanup EXIT

BASE_URL="https://repox.jfrog.io/artifactory/sonarsource-public-builds/org/sonarsource/cli/sonarqube-cli"

detect_os() {
  local os
  os="$(uname -s)"
  case "$os" in
    Linux*)  echo "linux" ;;
    Darwin*) echo "macos" ;;
    *)
      echo "Unsupported operating system: $os" >&2
      exit 1
      ;;
  esac
}

detect_platform() {
  case "$(detect_os)" in
    linux)
      case "$(uname -m)" in
        aarch64 | arm64) echo "linux-arm64" ;;
        x86_64 | amd64) echo "linux-x86-64" ;;
        *)
          echo "Unsupported Linux architecture: $(uname -m)" >&2
          exit 1
          ;;
      esac
      ;;
    macos) echo "macos-arm64" ;;
  esac
}

fetch_with_auth() {
  local url="$1"
  local token="$2"
  if command -v curl &>/dev/null; then
    curl -fsSL -H "Authorization: Bearer $token" "$url"
  elif command -v wget &>/dev/null; then
    wget -qO- --header="Authorization: Bearer $token" "$url"
  else
    echo "Error: neither curl nor wget is available. Please install one and retry." >&2
    exit 1
  fi
}

# Optional fourth argument "quiet": return 1 on failure instead of exiting (stderr suppressed).
download_with_auth() {
  local url="$1"
  local dest="$2"
  local token="$3"
  local quiet="${4:-}"
  if command -v curl &>/dev/null; then
    if [[ -n "$quiet" ]]; then
      curl -fsSL -H "Authorization: Bearer $token" "$url" -o "$dest" 2>/dev/null
    else
      curl -fsSL -H "Authorization: Bearer $token" "$url" -o "$dest"
    fi
    return
  fi
  if command -v wget &>/dev/null; then
    if [[ -n "$quiet" ]]; then
      wget -qO "$dest" --header="Authorization: Bearer $token" "$url" 2>/dev/null
    else
      wget -qO "$dest" --header="Authorization: Bearer $token" "$url"
    fi
    return
  fi
  if [[ -n "$quiet" ]]; then
    return 1
  fi
  echo "Error: neither curl nor wget is available. Please install one and retry." >&2
  exit 1
}

# Tries .bin first, then .exe for legacy Artifactory artifacts. Remove .exe fallback once .bin is released.
download_cli_prerelease_artifact() {
  local version="$1"
  local platform="$2"
  local dest="$3"
  local token="$4"
  local base="sonarqube-cli-${version}-${platform}"
  local url_bin="$BASE_URL/$version/${base}.bin"
  local url_exe="$BASE_URL/$version/${base}.exe"

  if download_with_auth "$url_bin" "$dest" "$token" quiet; then
    echo "  $url_bin"
    return 0
  fi
  if download_with_auth "$url_exe" "$dest" "$token" quiet; then
    echo "  $url_exe"
    return 0
  fi

  echo "Error: could not download sonarqube-cli pre-release (tried .bin and .exe):" >&2
  echo "  $url_bin" >&2
  echo "  $url_exe" >&2
  exit 1
}

resolve_latest_version() {
  local token="$1"
  local api_url="https://repox.jfrog.io/artifactory/api/search/latestVersion?g=org.sonarsource.cli&a=sonarqube-cli&repos=sonarsource-public-builds"
  local version
  version="$(fetch_with_auth "$api_url" "$token" | tr -d '[:space:]')"
  if [[ -z "$version" ]]; then
    echo "Error: could not determine the latest pre-release version." >&2
    exit 1
  fi
  echo "$version"
}

usage() {
  echo "Usage: $0 [--version <version>] [--token <jfrog-token>]"
  echo ""
  echo "Options:"
  echo "  --version   Pre-release version to install (e.g. 0.6.0.424); defaults to latest"
  echo "  --token     JFrog API token (or set ARTIFACTORY_ACCESS_TOKEN env var)"
  exit 1
}

# Detect the best shell profile file to update (inspired by nvm_detect_profile).
# Honors $PROFILE override, detects shell from $SHELL, respects $ZDOTDIR for zsh.
# Outputs exactly one file path, or nothing if no profile is found.
detect_profile() {
  if [[ "${PROFILE:-}" == "/dev/null" ]]; then
    return
  fi
  if [[ -n "${PROFILE:-}" && -f "$PROFILE" ]]; then
    echo "$PROFILE"
    return
  fi

  local detected=""
  case "${SHELL+${SHELL##*/}}" in
    bash)
      if [[ -f "$HOME/.bashrc" ]]; then
        detected="$HOME/.bashrc"
      elif [[ -f "$HOME/.bash_profile" ]]; then
        detected="$HOME/.bash_profile"
      fi
      ;;
    zsh)
      if [[ -f "${ZDOTDIR:-$HOME}/.zshrc" ]]; then
        detected="${ZDOTDIR:-$HOME}/.zshrc"
      elif [[ -f "${ZDOTDIR:-$HOME}/.zprofile" ]]; then
        detected="${ZDOTDIR:-$HOME}/.zprofile"
      fi
      ;;
  esac

  if [[ -z "$detected" ]]; then
    for f in ".profile" ".bashrc" ".bash_profile" ".zprofile" ".zshrc"; do
      if [[ -f "$HOME/$f" ]]; then
        detected="$HOME/$f"
        break
      fi
    done
  fi

  [[ -n "$detected" ]] && echo "$detected"
}

# Appends the sonarqube-cli PATH export to the best shell profile,
# skipping if it is already present. Uses detect_profile() to choose
# the target file and reports the outcome on stdout.
update_profile() {
  local path_line='export PATH="$HOME/.local/share/sonarqube-cli/bin:$PATH"'
  local detected_profile
  detected_profile="$(detect_profile || true)"

  if [[ -z "$detected_profile" ]]; then
    echo "No shell profile files found. Add the following line to your shell profile manually:"
    echo "  $path_line"
  elif grep -qF 'sonarqube-cli/bin' "$detected_profile" 2>/dev/null; then
    echo "Already present in $detected_profile, skipping."
  else
    printf '\n# Added by sonarqube-cli installer\n%s\n' "$path_line" >> "$detected_profile"
    echo "Updated PATH in: $detected_profile"
  fi
}

print_completion() {
  local dest="$INSTALL_DIR/$BINARY_NAME"
  echo ""
  echo "Installation complete! (pre-release $version)"
  echo ""
  echo "sonar has been installed to: $dest"
  echo ""
  case ":${PATH:-}:" in
    *":$INSTALL_DIR:"*) ;;
    *)
      echo "What happens next:"
      echo "  - Any NEW terminal window you open will have 'sonar' available automatically."
      echo "  - This current terminal window won't see it yet — you have two options:"
      echo ""
      echo "    Option 1: Open a new terminal window (recommended)"
      echo ""
      echo "    Option 2: Activate it in this window right now by running:"
      echo "      export PATH=\"$INSTALL_DIR:\$PATH\""
      echo "      (This only applies to this window — you won't need to run it again.)"
      echo ""
      ;;
  esac
  echo "Once ready, run 'sonar --help' to get started."
}

main() {
  local version=""
  local token="${ARTIFACTORY_ACCESS_TOKEN:-}"

  while [[ $# -gt 0 ]]; do
    case "$1" in
      --version)
        version="$2"
        shift 2
        ;;
      --token)
        token="$2"
        shift 2
        ;;
      *)
        echo "Unknown option: $1" >&2
        usage
        ;;
    esac
  done

  if [[ -z "$token" ]]; then
    echo "Error: JFrog token is required. Pass --token or set ARTIFACTORY_ACCESS_TOKEN." >&2
    usage
  fi

  if [[ -z "$version" ]]; then
    echo "Fetching latest pre-release version..."
    version="$(resolve_latest_version "$token")"
  fi

  local platform
  platform="$(detect_platform)"

  local artifact_basename="sonarqube-cli-${version}-${platform}"
  local dest="$INSTALL_DIR/$BINARY_NAME"
  TMP_DIR="$(mktemp -d -t 'sonarqube-cli-install.XXXXXX')"

  echo "Installing pre-release sonarqube-cli $version"
  echo "Detected platform: $platform"
  echo "Downloading from:"

  mkdir -p "$INSTALL_DIR"

  local tmp_bin="$TMP_DIR/$artifact_basename"

  download_cli_prerelease_artifact "$version" "$platform" "$tmp_bin" "$token"

  local updating=false
  if [[ -f "$dest" ]]; then
    updating=true
  fi
  mv "$tmp_bin" "$dest"
  chmod +x "$dest"

  if [[ "$platform" == macos-* ]]; then
    xattr -d com.apple.quarantine "$dest" 2>/dev/null || true
  fi

  echo "Installed sonar to: $dest"

  update_profile

  if [[ "$updating" == true ]]; then
    "$dest" update --post-update || echo "Warning: Could not run post-update actions." >&2
  fi

  print_completion
}

main "$@"
