#!/bin/sh
# Install the controller server as a per-user service that starts at login and restarts if it crashes.
#
#   scripts/install-service.sh            write the service file and print how to start it
#   scripts/install-service.sh --load     write it and start it now
#   scripts/install-service.sh --print    print the service file, change nothing
#   scripts/install-service.sh --uninstall
#
# macOS: a LaunchAgent (~/Library/LaunchAgents/dev.makera-controller.server.plist). It is a user
# agent, not a system daemon: the copilot CLIs (Claude Code, Codex) use the logged-in user's own
# sign-in. Output goes to data/logs/server.log.
# Linux: a systemd user unit (~/.config/systemd/user/makera-controller.service). Output goes to the
# journal (`journalctl --user -u makera-controller`). For it to run without a login session, run
# `sudo loginctl enable-linger $USER` once.
#
# Settings come from ~/.config/makera-controller/env (see scripts/env.example), read by start.sh.
# A stop waits for a running plan step, upload or copilot turn (SHUTDOWN_WAIT_S, default 600 s), so
# the service manager is given that long plus a minute before it kills the server.
set -eu

repo="$(cd "$(dirname "$0")/.." && pwd)"
mode="${1:-install}"
label="dev.makera-controller.server"
unit="makera-controller.service"
env_dir="$HOME/.config/makera-controller"
stop_timeout=660

node="${NODE_BIN:-$(command -v node || true)}"
[ -n "$node" ] || { echo "install-service.sh: node not found on PATH; set NODE_BIN" >&2; exit 1; }
node_dir="$(dirname "$node")"
path="$node_dir:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"

plist() {
  cat <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$label</string>
  <key>ProgramArguments</key>
  <array><string>/bin/sh</string><string>$repo/scripts/start.sh</string></array>
  <key>WorkingDirectory</key><string>$repo</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key><string>$path</string>
    <key>NODE_BIN</key><string>$node</string>
    <key>LOG_FILE</key><string>$repo/data/logs/server.log</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>ExitTimeOut</key><integer>$stop_timeout</integer>
  <key>ProcessType</key><string>Interactive</string>
</dict>
</plist>
EOF
}

systemd_unit() {
  cat <<EOF
[Unit]
Description=Makera controller server
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
WorkingDirectory=$repo
Environment=PATH=$path
Environment=NODE_BIN=$node
ExecStart=/bin/sh $repo/scripts/start.sh
Restart=on-failure
RestartSec=10
KillSignal=SIGTERM
TimeoutStopSec=$stop_timeout

[Install]
WantedBy=default.target
EOF
}

case "$(uname -s)" in
  Darwin)
    target="$HOME/Library/LaunchAgents/$label.plist"
    content="$(plist)"
    load="launchctl bootstrap gui/$(id -u) $target"
    unload="launchctl bootout gui/$(id -u)/$label"
    ;;
  Linux)
    target="$HOME/.config/systemd/user/$unit"
    content="$(systemd_unit)"
    load="systemctl --user daemon-reload && systemctl --user enable --now $unit"
    unload="systemctl --user disable --now $unit"
    ;;
  *)
    echo "install-service.sh: only macOS and Linux are supported (on Windows, use WSL2)" >&2
    exit 1
    ;;
esac

case "$mode" in
  --print)
    printf '%s\n' "$content"
    ;;
  install | --load)
    mkdir -p "$(dirname "$target")" "$env_dir" "$repo/data/logs"
    if [ ! -f "$env_dir/env" ]; then
      cp "$repo/scripts/env.example" "$env_dir/env"
      chmod 600 "$env_dir/env"
      echo "Wrote $env_dir/env from scripts/env.example: check it before starting."
    fi
    printf '%s\n' "$content" > "$target"
    echo "Wrote $target"
    if [ "$mode" = "--load" ]; then
      sh -c "$load"
      echo "Started. Stop with: $unload"
    else
      echo "Start it with: $load"
      echo "Stop it with:  $unload"
    fi
    ;;
  --uninstall)
    sh -c "$unload" 2>/dev/null || true
    rm -f "$target"
    echo "Removed $target (settings in $env_dir kept)"
    ;;
  *)
    echo "usage: $0 [--load | --print | --uninstall]" >&2
    exit 2
    ;;
esac
