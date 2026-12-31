#!/usr/bin/env bash
# Install bell-relay as an isolated low-privilege systemd service (Linux).
# Usage: sudo bash relay/install-relay.sh /etc/agent-fleet/relay.env
set -euo pipefail

ENV_FILE="${1:-/etc/agent-fleet/relay.env}"
SVC_USER="bellrelay"
APP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
STATE_DIR="/var/lib/bell-relay"
NODE_BIN="$(command -v node)"

if [ "$(id -u)" -ne 0 ]; then
  echo "ERROR: Please run with sudo." >&2
  exit 1
fi
if [ ! -f "$ENV_FILE" ]; then
  echo "ERROR: Env file not found: $ENV_FILE (generate with: soloyard setup-relay)" >&2
  exit 1
fi

id "$SVC_USER" >/dev/null 2>&1 || useradd --system --home-dir "$STATE_DIR" --shell /usr/sbin/nologin "$SVC_USER"
mkdir -p "$STATE_DIR"
chown -R "$SVC_USER:$SVC_USER" "$STATE_DIR"
chmod 700 "$STATE_DIR"
chmod 600 "$ENV_FILE"

cat > /etc/systemd/system/bell-relay.service <<EOF
[Unit]
Description=Soloyard Zero-Trust Bell Relay
After=network.target

[Service]
Type=simple
User=$SVC_USER
Group=$SVC_USER
EnvironmentFile=$ENV_FILE
Environment=RELAY_DB=$STATE_DIR/bell-relay.db
WorkingDirectory=$STATE_DIR
ExecStart=$NODE_BIN $APP_DIR/relay/bell-relay.mjs
Restart=always
RestartSec=3
MemoryMax=128M
CPUWeight=20
NoNewPrivileges=yes
PrivateTmp=yes
ProtectSystem=strict
ReadWritePaths=$STATE_DIR
InaccessiblePaths=-/root -/var/www -/srv

[Install]
WantedBy=multi-user.target
EOF

systemctl daemon-reload
systemctl enable --now bell-relay.service
systemctl status --no-pager bell-relay.service
