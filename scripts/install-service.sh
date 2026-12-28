#!/bin/sh
# Install the controller server as a per-user service that starts at login and restarts if it crashes.
#
#   scripts/install-service.sh            write the service file and print how to start it
#   scripts/install-service.sh --load     write it and start it now
#   scripts/install-service.sh --print    print the service file, change nothing
#   scripts/install-service.sh --uninstall
#
# Once installed:
#   scripts/install-service.sh --restart  stop gracefully, then start (after a server code change)
#   scripts/install-service.sh --stop     stop it until --start or the next login/boot
#   scripts/install-service.sh --start
#   scripts/install-service.sh --status
#   scripts/install-service.sh --logs     follow the server's output
# A web app change needs only `pnpm build`: the server reads packages/web/dist from disk.
#
# macOS: a LaunchAgent (~/Library/LaunchAgents/dev.spindlemate.server.plist). It is a user
# agent, not a system daemon: the copilot CLIs (Claude Code, Codex) use the logged-in user's own
# sign-in. Output goes to data/logs/server.log.
# Linux: a systemd user unit (~/.config/systemd/user/spindlemate.service). Output goes to the
# journal (`journalctl --user -u spindlemate`). For it to run without a login session, run
# `sudo loginctl enable-linger $USER` once.
#
# Settings come from ~/.config/spindlemate/env (see scripts/env.example), read by start.sh.
# A service installed under the old name (makera-controller) is replaced by --load, which also moves
# its settings.
# A stop waits for a running plan step, upload or copilot turn (SHUTDOWN_WAIT_S, default 600 s), so
# the service manager is given that long plus a minute before it kills the server.
set -eu

repo="$(cd "$(dirname "$0")/.." && pwd)"
mode="${1:-install}"
label="dev.spindlemate.server"
unit="spindlemate.service"
env_dir="$HOME/.config/spindlemate"
# The project's name before it was Spindlemate. --load replaces a service installed under it.
old_label="dev.makera-controller.server"
old_unit="makera-controller.service"
old_env_dir="$HOME/.config/makera-controller"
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
Description=Spindlemate server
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

os="$(uname -s)"
case "$os" in
  Darwin)
    target="$HOME/Library/LaunchAgents/$label.plist"
    old_target="$HOME/Library/LaunchAgents/$old_label.plist"
    old_service="gui/$(id -u)/$old_label"
    content="$(plist)"
    service="gui/$(id -u)/$label"
    load="launchctl bootstrap gui/$(id -u) $target"
    unload="launchctl bootout $service"
    ;;
  Linux)
    target="$HOME/.config/systemd/user/$unit"
    old_target="$HOME/.config/systemd/user/$old_unit"
    content="$(systemd_unit)"
    load="systemctl --user daemon-reload && systemctl --user enable --now $unit"
    unload="systemctl --user disable --now $unit"
    ;;
  *)
    echo "install-service.sh: only macOS and Linux are supported (on Windows, use WSL2)" >&2
    exit 1
    ;;
esac

installed() {
  if [ ! -f "$target" ] && [ -f "$old_target" ]; then
    echo "install-service.sh: installed under the old name, $old_target; run $0 --load to replace it (this restarts the server)" >&2
    exit 1
  fi
  [ -f "$target" ] || { echo "install-service.sh: not installed; run $0 --load first" >&2; exit 1; }
}

# launchd: is the job loaded, and its pid when running
loaded() { launchctl print "${1:-$service}" >/dev/null 2>&1; }
pid_of() { launchctl print "$service" 2>/dev/null | awk '$1 == "pid" { print $3; exit }'; }

# `launchctl bootout` returns while the server is still finishing its work, so wait for it to go.
wait_unloaded() {
  waited=0
  while loaded "${1:-$service}"; do
    if [ $((waited % 15)) -eq 0 ] && [ "$waited" -gt 0 ]; then
      echo "Still stopping after ${waited}s (it waits for a running plan step, upload or copilot turn)..."
    fi
    sleep 1
    waited=$((waited + 1))
    [ "$waited" -le "$stop_timeout" ] || { echo "install-service.sh: still running after ${stop_timeout}s" >&2; exit 1; }
  done
}

# Stop and remove the service installed under the old name, and move its settings.
replace_old() {
  if [ -f "$old_target" ]; then
    echo "Replacing $old_target: stopping it (waits for a running plan step, upload or copilot turn)..."
    if [ "$os" = Darwin ]; then
      if loaded "$old_service"; then
        launchctl bootout "$old_service" 2>/dev/null || true
        wait_unloaded "$old_service"
      fi
    else
      systemctl --user disable --now "$old_unit"
    fi
    rm -f "$old_target"
  fi
  if [ ! -e "$env_dir" ] && [ -d "$old_env_dir" ]; then
    mv "$old_env_dir" "$env_dir"
    echo "Moved settings from $old_env_dir to $env_dir"
  fi
}

case "$mode" in
  --start)
    installed
    if [ "$os" = Darwin ]; then
      if loaded; then launchctl kickstart "$service"; else launchctl bootstrap "gui/$(id -u)" "$target"; fi
    else
      systemctl --user start "$unit"
    fi
    echo "Started"
    ;;
  --stop)
    installed
    if [ "$os" = Darwin ]; then
      if loaded; then
        echo "Stopping..."
        launchctl bootout "$service" 2>/dev/null || true
        wait_unloaded
      fi
    else
      systemctl --user stop "$unit"
    fi
    echo "Stopped (it starts again at the next login, or with --start)"
    ;;
  --restart)
    installed
    echo "Restarting (waits for a running plan step, upload or copilot turn)..."
    if [ "$os" = Darwin ]; then
      # kickstart -k sends SIGTERM, waits for the exit (up to ExitTimeOut), then starts it again
      if loaded; then launchctl kickstart -k "$service"; else launchctl bootstrap "gui/$(id -u)" "$target"; fi
    else
      systemctl --user restart "$unit"
    fi
    echo "Restarted"
    ;;
  --status)
    installed
    if [ "$os" = Darwin ]; then
      if ! loaded; then
        echo "Stopped"
      elif pid="$(pid_of)" && [ -n "$pid" ]; then
        echo "Running (pid $pid)"
      else
        echo "Loaded but not running; last exit:"
        launchctl print "$service" | awk '/last exit/'
      fi
    else
      systemctl --user status "$unit" --no-pager
    fi
    ;;
  --logs)
    if [ "$os" = Darwin ]; then
      tail -n 50 -F "$repo/data/logs/server.log"
    else
      journalctl --user -u "$unit" -n 50 -f
    fi
    ;;
  --print)
    printf '%s\n' "$content"
    ;;
  install | --load)
    if [ "$mode" = "--load" ] && [ "$os" = Darwin ] && loaded; then
      echo "install-service.sh: already running; use --restart (or --uninstall first)" >&2
      exit 1
    fi
    if [ "$mode" = install ] && [ -f "$old_target" ]; then
      # Writing a second service file would start two servers at the next login.
      installed
      echo "install-service.sh: the old $old_target is still there; run $0 --load to replace it" >&2
      exit 1
    fi
    if [ "$mode" = "--load" ]; then replace_old; fi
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
      echo "Started. Manage it with: $0 --status | --restart | --stop | --start | --logs"
    else
      echo "Start it with: $0 --start"
    fi
    ;;
  --uninstall)
    sh -c "$unload" 2>/dev/null || true
    rm -f "$target"
    echo "Removed $target (settings in $env_dir kept)"
    ;;
  *)
    echo "usage: $0 [--load | --print | --uninstall | --start | --stop | --restart | --status | --logs]" >&2
    exit 2
    ;;
esac
