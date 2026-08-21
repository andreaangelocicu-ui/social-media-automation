#!/bin/zsh
# Install (or reinstall) the Reply Bot dashboard as a macOS launchd user agent so it starts at
# login, restarts if it crashes, and keeps the auto-mode schedule running on a headless Mac mini.
#
#   ./scripts/install-service.sh            # install + start
#   ./scripts/install-service.sh uninstall  # stop + remove
set -e
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
LABEL="com.locoagent.dashboard"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
LOGDIR="$HOME/Library/Logs/locoagent"
BUN="$HOME/.bun/bin/bun"

if [[ "$1" == "uninstall" ]]; then
  launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
  rm -f "$PLIST"; echo "Removed $LABEL"; exit 0
fi
[[ -x "$BUN" ]] || { echo "bun not found at $BUN — install it first: curl -fsSL https://bun.sh/install | bash"; exit 1; }
mkdir -p "$LOGDIR" "$HOME/Library/LaunchAgents"

cat > "$PLIST" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key><array>
    <string>$BUN</string><string>run</string><string>dashboard/server.ts</string>
  </array>
  <key>WorkingDirectory</key><string>$ROOT</string>
  <key>EnvironmentVariables</key><dict>
    <key>PATH</key><string>$HOME/.bun/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin</string>
    <key>HOME</key><string>$HOME</string>
    <key>DASHBOARD_HOST</key><string>${DASHBOARD_HOST:-127.0.0.1}</string>
    <key>DASHBOARD_PORT</key><string>${DASHBOARD_PORT:-4317}</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>StandardOutPath</key><string>$LOGDIR/dashboard.log</string>
  <key>StandardErrorPath</key><string>$LOGDIR/dashboard.err.log</string>
</dict></plist>
PLIST

launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
launchctl bootstrap "gui/$(id -u)" "$PLIST"
launchctl kickstart -k "gui/$(id -u)/$LABEL"
sleep 2
echo "Installed $LABEL"
echo "  dashboard : http://${DASHBOARD_HOST:-127.0.0.1}:${DASHBOARD_PORT:-4317}"
echo "  logs      : $LOGDIR/dashboard.log"
echo "  status    : launchctl print gui/$(id -u)/$LABEL | head -20"
