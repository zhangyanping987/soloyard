#!/usr/bin/env bash
# One-line installer for soloyard (Linux / macOS) with automatic dependency installation.
# Automatically checks/installs suitable Node.js LTS (>= 18.15), Git (>= 2.37),
# and basic tools (git-lfs, gh, ripgrep; bubblewrap on Linux when sudo needs no password),
# then lets the AI tools already on this computer check themselves once.
#
# Usage:
#   curl -fsSL <raw-url>/scripts/install.sh | bash
#   curl -fsSL <raw-url>/scripts/install.sh | bash -s -- --with-tools
#   curl -fsSL <raw-url>/scripts/install.sh | bash -s -- --full
#   curl -fsSL <raw-url>/scripts/install.sh | bash -s -- relay
#   curl -fsSL <raw-url>/scripts/install.sh | bash -s -- join <relay-url> <token>
set -euo pipefail

REPO_SLUG="${AGENT_FLEET_SLUG:-zhangyanping987/soloyard}"
REPO_URL="${AGENT_FLEET_REPO:-https://github.com/$REPO_SLUG.git}"
INSTALL_DIR="${AGENT_FLEET_HOME:-$HOME/.agent-fleet}"
BIN_DIR="${AGENT_FLEET_BIN_DIR:-$HOME/.local/bin}"
NODE_INSTALL_DIR="${AGENT_FLEET_NODE_DIR:-$HOME/.local/node}"
NODE_LTS_VER="${AGENT_FLEET_NODE_VERSION:-22.14.0}"
WITH_TOOLS="${AGENT_FLEET_WITH_TOOLS:-0}"
WITH_SELF_CHECK="${AGENT_FLEET_WITH_SELF_CHECK:-0}"
if [ "${AGENT_FLEET_FULL:-0}" = "1" ]; then
  WITH_TOOLS=1
  WITH_SELF_CHECK=1
fi
POSITIONAL=()
while [ $# -gt 0 ]; do
  case "$1" in
    --with-tools) WITH_TOOLS=1; shift ;;
    --with-self-check) WITH_SELF_CHECK=1; shift ;;
    --full) WITH_TOOLS=1; WITH_SELF_CHECK=1; shift ;;
    --no-agent-setup) export AGENT_FLEET_SKIP_AGENT_SETUP=1; shift ;;
    --no-open) export AGENT_FLEET_NO_OPEN=1; shift ;;
    *) POSITIONAL+=("$1"); shift ;;
  esac
done
set -- "${POSITIONAL[@]+"${POSITIONAL[@]}"}"
MODE="${1:-worker}"

OS_NAME="$(uname -s)"
ARCH_RAW="$(uname -m)"

has_cmd() { command -v "$1" >/dev/null 2>&1; }

can_sudo_nopass() {
  if [ "$(id -u)" -eq 0 ]; then return 0; fi
  has_cmd sudo && sudo -n true >/dev/null 2>&1
}

run_priv() {
  if [ "$(id -u)" -eq 0 ]; then
    "$@"
  elif has_cmd sudo; then
    sudo "$@"
  else
    return 1
  fi
}

check_node_ok() {
  local bin="$1"
  [ -x "$bin" ] || return 1
  "$bin" -e 'const [maj,min]=process.versions.node.split(".").map(Number);process.exit((maj>18||(maj===18&&min>=15))?0:1);' >/dev/null 2>&1
}

find_existing_node() {
  if has_cmd node && check_node_ok "$(command -v node)"; then
    command -v node
    return 0
  fi
  local candidates=(
    "$NODE_INSTALL_DIR/bin/node"
    "/opt/homebrew/bin/node"
    "/usr/local/bin/node"
    "$HOME/.volta/bin/node"
    "$HOME/.asdf/shims/node"
  )
  for c in "${candidates[@]}"; do
    if check_node_ok "$c"; then echo "$c"; return 0; fi
  done
  if [ -d "$HOME/.nvm/versions/node" ]; then
    local latest
    latest="$(find "$HOME/.nvm/versions/node" -maxdepth 3 -path '*/bin/node' -type f 2>/dev/null | sort -V | tail -n 1 || true)"
    if [ -n "$latest" ] && check_node_ok "$latest"; then echo "$latest"; return 0; fi
  fi
  return 1
}

# Checksums of the default version, from https://nodejs.org/dist/v22.14.0/SHASUMS256.txt.
# Kept here so that a mirror can only ever deliver the official file.
node_sha256() {
  case "$1" in
    node-v22.14.0-linux-x64.tar.xz) echo 69b09dba5c8dcb05c4e4273a4340db1005abeafe3927efda2bc5b249e80437ec ;;
    node-v22.14.0-linux-arm64.tar.xz) echo 08bfbf538bad0e8cbb0269f0173cca28d705874a67a22f60b57d99dc99e30050 ;;
    node-v22.14.0-darwin-x64.tar.gz) echo 6698587713ab565a94a360e091df9f6d91c8fadda6d00f0cf6526e9b40bed250 ;;
    node-v22.14.0-darwin-arm64.tar.gz) echo e9404633bc02a5162c5c573b1e2490f5fb44648345d64a958b17e325729a5e42 ;;
    *) fetch "https://nodejs.org/dist/v${NODE_LTS_VER}/SHASUMS256.txt" - | awk -v f="$1" '$2 == f { print $1 }' ;;
  esac
}

fetch() {
  if has_cmd curl; then curl -fsSL --connect-timeout 10 --max-time 180 "$1" -o "$2"; else wget -q --timeout=20 -O "$2" "$1"; fi
}

file_sha256() {
  if has_cmd sha256sum; then sha256sum "$1"; elif has_cmd shasum; then shasum -a 256 "$1"; else openssl dgst -sha256 -r "$1"; fi | awk '{ print $1 }'
}

install_portable_node() {
  local plat arch ext archive tmpdir url1 url2
  case "$OS_NAME" in
    Linux) plat="linux"; ext="tar.xz" ;;
    Darwin) plat="darwin"; ext="tar.gz" ;;
    *) echo "ERROR: Unsupported OS for automatic Node.js install: $OS_NAME" >&2; return 1 ;;
  esac
  case "$ARCH_RAW" in
    x86_64|amd64) arch="x64" ;;
    arm64|aarch64) arch="arm64" ;;
    *) echo "ERROR: Unsupported CPU architecture for automatic Node.js install: $ARCH_RAW" >&2; return 1 ;;
  esac
  if ! has_cmd curl && ! has_cmd wget; then
    echo "ERROR: curl or wget is required to download Node.js." >&2
    return 1
  fi
  archive="node-v${NODE_LTS_VER}-${plat}-${arch}.${ext}"
  url1="https://nodejs.org/dist/v${NODE_LTS_VER}/${archive}"
  url2="https://npmmirror.com/mirrors/node/v${NODE_LTS_VER}/${archive}"
  tmpdir="$(mktemp -d)"
  # The trap outlives this function and would fire again in the caller, where tmpdir is gone.
  trap 'rm -rf "${tmpdir:-}"; trap - RETURN' RETURN

  echo "==> Downloading portable Node.js v${NODE_LTS_VER} (${plat}-${arch})..."
  local want url dl_ok=0
  want="$(node_sha256 "$archive" || true)"
  if [ -z "$want" ]; then
    echo "ERROR: Could not get the official checksum of $archive. Please install Node.js >= 18.15 manually." >&2
    return 1
  fi
  for url in "$url1" "$url2"; do
    if fetch "$url" "$tmpdir/$archive"; then
      if [ "$(file_sha256 "$tmpdir/$archive")" = "$want" ]; then dl_ok=1; break; fi
      echo "    The file from $url does not match the official checksum, not using it." >&2
    else
      echo "    Download failed: $url" >&2
    fi
  done
  if [ "$dl_ok" -eq 0 ]; then
    echo "ERROR: Failed to download Node.js v${NODE_LTS_VER}. Please install Node.js >= 18.15 manually." >&2
    return 1
  fi

  # Unpacked and tried next to the old folder first; the old one only makes way for one that runs.
  local fresh="$NODE_INSTALL_DIR.new-$$" old="$NODE_INSTALL_DIR.old-$(date +%Y%m%d%H%M%S)"
  mkdir -p "$fresh"
  if ! tar "-x$([ "$ext" = "tar.xz" ] && echo J || echo z)f" "$tmpdir/$archive" -C "$fresh" --strip-components=1 || ! check_node_ok "$fresh/bin/node"; then
    rm -rf "$fresh"
    echo "ERROR: The downloaded Node.js does not run on this computer; nothing was changed." >&2
    return 1
  fi
  if [ -e "$NODE_INSTALL_DIR" ]; then
    mv "$NODE_INSTALL_DIR" "$old"
    echo "    The previous $NODE_INSTALL_DIR was kept as $old"
  fi
  if ! mv "$fresh" "$NODE_INSTALL_DIR"; then
    if [ -e "$old" ]; then mv "$old" "$NODE_INSTALL_DIR"; fi
    rm -rf "$fresh"
    echo "ERROR: Could not put the new Node.js in place; the previous one is back." >&2
    return 1
  fi
  echo "    Installed Node.js v${NODE_LTS_VER} into $NODE_INSTALL_DIR (zero sudo)."
}

ensure_node() {
  local found=""
  found="$(find_existing_node || true)"
  if [ -n "$found" ]; then
    export PATH="$(dirname "$found"):$PATH"
    NODE_BIN="$found"
    echo "    Found Node.js: $NODE_BIN ($("$NODE_BIN" -v))"
    return 0
  fi
  echo "==> Node.js >= 18.15 not found, installing automatically..."
  if [ "$OS_NAME" = "Darwin" ] && has_cmd brew; then
    brew install node || install_portable_node
  else
    install_portable_node
  fi
  found="$(find_existing_node || true)"
  if [ -z "$found" ]; then
    echo "ERROR: Node.js installation did not yield a valid binary (>= 18.15)." >&2
    exit 1
  fi
  export PATH="$(dirname "$found"):$PATH"
  NODE_BIN="$found"
}

ensure_git() {
  if has_cmd git; then
    echo "    Found Git: $(git --version)"
    return 0
  fi
  echo "==> Git not found, installing automatically..."
  if [ "$OS_NAME" = "Darwin" ] && has_cmd brew; then
    brew install git
  elif has_cmd apt-get; then
    run_priv apt-get update -qq && run_priv apt-get install -y -qq git
  elif has_cmd dnf; then
    run_priv dnf install -y -q git
  elif has_cmd yum; then
    run_priv yum install -y -q git
  elif has_cmd pacman; then
    run_priv pacman -Sy --noconfirm git
  else
    echo "ERROR: Could not auto-install git. Please install Git >= 2.37 first." >&2
    exit 1
  fi
}

install_optional_tools() {
  if [ "$WITH_TOOLS" != "1" ]; then
    return 0
  fi
  if [ "$OS_NAME" = "Linux" ] && ! has_cmd bwrap; then
    if has_cmd apt-get && can_sudo_nopass; then
      echo "==> Installing optional sandbox tool (bubblewrap)..."
      run_priv apt-get install -y -qq bubblewrap >/dev/null 2>&1 || echo "    NOTE: bubblewrap optional install skipped (will fall back cleanly)."
    elif has_cmd dnf && can_sudo_nopass; then
      run_priv dnf install -y -q bubblewrap >/dev/null 2>&1 || true
    fi
  fi
  if [ "$OS_NAME" = "Darwin" ] && has_cmd brew; then
    for tool in gh git-lfs ripgrep; do
      brew list "$tool" >/dev/null 2>&1 || brew install "$tool" >/dev/null 2>&1 || true
    done
  fi
}

append_path_profile() {
  local dir="$1"
  local line="export PATH=\"$dir:\$PATH\""
  for rc in "$HOME/.bashrc" "$HOME/.zshrc"; do
    [ -f "$rc" ] || continue
    if ! grep -Fq "$dir" "$rc" 2>/dev/null; then
      printf '\n# Added by soloyard installer\n%s\n' "$line" >> "$rc"
    fi
  done
}

echo "==> Checking prerequisites (node >= 18.15, git >= 2.37)..."
ensure_node
ensure_git
install_optional_tools

echo "==> Installing soloyard into $INSTALL_DIR..."
if [ -d "$INSTALL_DIR/.git" ]; then
  git -C "$INSTALL_DIR" fetch --quiet origin
  git -C "$INSTALL_DIR" pull --ff-only --quiet
elif [ -d "$INSTALL_DIR" ] && [ -f "$INSTALL_DIR/bin/agent-fleet.mjs" ]; then
  echo "    Existing local directory detected at $INSTALL_DIR, keeping files."
else
  if has_cmd gh && gh auth status >/dev/null 2>&1; then
    gh repo clone "$REPO_SLUG" "$INSTALL_DIR" -- --depth 1 || git clone --depth 1 "$REPO_URL" "$INSTALL_DIR"
  else
    git clone --depth 1 "$REPO_URL" "$INSTALL_DIR"
  fi
fi

chmod +x "$INSTALL_DIR/bin/agent-fleet.mjs" "$INSTALL_DIR/scripts/install.sh" "$INSTALL_DIR/relay/install-relay.sh" 2>/dev/null || true

mkdir -p "$BIN_DIR"
cat > "$BIN_DIR/soloyard" <<EOF
#!/usr/bin/env bash
exec "$NODE_BIN" "$INSTALL_DIR/bin/agent-fleet.mjs" "\$@"
EOF
chmod +x "$BIN_DIR/soloyard"

case ":$PATH:" in
  *":$BIN_DIR:"*) ;;
  *)
    append_path_profile "$BIN_DIR"
    echo "    Added $BIN_DIR to shell PATH profile."
    ;;
esac
if [ -d "$NODE_INSTALL_DIR/bin" ]; then
  append_path_profile "$NODE_INSTALL_DIR/bin"
fi

if [ "$MODE" != "relay" ]; then
  if [ "$WITH_TOOLS" = "1" ]; then
    echo "==> Installing optional basic tools (git-lfs, gh, ripgrep) into $BIN_DIR, no sudo..."
    "$BIN_DIR/soloyard" env install || true
  else
    echo "==> Base install complete (skipping optional downloads). Install git-lfs / gh / ripgrep / plugins anytime via click in http://127.0.0.1:4310/guide"
  fi
fi

open_url_if_desktop() {
  local url="$1"
  if [ "${AGENT_FLEET_NO_OPEN:-0}" = "1" ] || [ -n "${SSH_CONNECTION:-}" ]; then
    return 0
  fi
  if [ "$OS_NAME" = "Darwin" ] && has_cmd open; then
    open "$url" >/dev/null 2>&1 || true
  elif [ -n "${DISPLAY:-}" ] || [ -n "${WAYLAND_DISPLAY:-}" ]; then
    has_cmd xdg-open && (xdg-open "$url" >/dev/null 2>&1 &) || true
  fi
}

case "$MODE" in
  relay)
    echo "==> Setting up zero-trust bell-relay..."
    exec "$BIN_DIR/soloyard" setup-relay
    ;;
  join)
    shift
    "$BIN_DIR/soloyard" join "$@"
    if "$BIN_DIR/soloyard" install; then
      echo "    Setup Wizard (first-time): http://127.0.0.1:4310/guide"
      echo "    Control UI: http://127.0.0.1:4310 (you can close this terminal safely)"
      open_url_if_desktop "http://127.0.0.1:4310/guide"
    else
      echo "    Run: soloyard up   # Setup Wizard: http://127.0.0.1:4310/guide"
    fi
    ;;
  none)
    echo "==> Installed. Run: soloyard init && soloyard up"
    ;;
  *)
    echo "==> Installed successfully! Enabling background auto-start..."
    if "$BIN_DIR/soloyard" install; then
      echo "    Setup Wizard (first-time): http://127.0.0.1:4310/guide"
      echo "    Control UI: http://127.0.0.1:4310 (you can close this terminal safely)"
      open_url_if_desktop "http://127.0.0.1:4310/guide"
    else
      echo "    NOTE: Auto-start could not be enabled automatically in this environment."
      echo "    Run: soloyard up   # Setup Wizard: http://127.0.0.1:4310/guide"
    fi
    ;;
esac

if [ "${AGENT_FLEET_SKIP_AGENT_SETUP:-0}" != "1" ] && [ "$MODE" != "relay" ]; then
  "$BIN_DIR/soloyard" setup-agent --quiet || true
fi

# Optional initial self-check (off by default for lean base install; opt in with --with-self-check or --full).
if [ "$WITH_SELF_CHECK" = "1" ] && [ "${AGENT_FLEET_SKIP_SELF_CHECK:-0}" != "1" ] && [ "$MODE" != "relay" ] && [ "$MODE" != "none" ]; then
  "$BIN_DIR/soloyard" self-check --if-new || true
fi
