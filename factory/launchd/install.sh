#!/bin/bash
# Installs or removes the factory-control LaunchAgent that runs the server with the node bundled in Agent Islands.
set -euo pipefail
LABEL=studio.agentislands.factory-control
APP="${AGENT_ISLANDS_APP:-/Applications/Agent Islands.app}"
NODE="$APP/Contents/Resources/qa/runtime/bin/node"
MAIN="$APP/Contents/Resources/factory/server/main.mjs"
STATE="$HOME/Library/Application Support/Agent Islands/factory"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
DOMAIN="gui/$(id -u)"
TEMPLATE="$(cd "$(dirname "$0")" && pwd)/$LABEL.plist"

case "${1:-}" in
 install)
  [ -x "$NODE" ] || { echo "Bundled node not found: $NODE" >&2; exit 1; }
  [ -f "$MAIN" ] || { echo "Factory server not found: $MAIN" >&2; exit 1; }
  mkdir -p "$HOME/Library/LaunchAgents" "$STATE"
  chmod 700 "$STATE"
  sed -e "s|__NODE__|$NODE|" -e "s|__MAIN__|$MAIN|" -e "s|__LOG__|$STATE/factory-control.log|g" "$TEMPLATE" > "$PLIST"
  plutil -lint "$PLIST" >/dev/null
  launchctl bootout "$DOMAIN/$LABEL" 2>/dev/null || true
  launchctl bootstrap "$DOMAIN" "$PLIST"
  launchctl kickstart -k "$DOMAIN/$LABEL"
  echo "Installed $LABEL"
  ;;
 uninstall)
  launchctl bootout "$DOMAIN/$LABEL" 2>/dev/null || true
  rm -f "$PLIST"
  echo "Removed $LABEL"
  ;;
 *) echo "Usage: $0 install|uninstall" >&2; exit 2 ;;
esac
