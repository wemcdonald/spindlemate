# Spindlemate

An AI-native controller for the Makera Z1 CNC. Say what you want made in plain words: the copilot reads
the machine, works out the steps and proposes a plan. You approve it, and a safety checker that isn't
AI checks every step before the machine moves.

![The copilot has checked the machine and proposed a seven-step plan to probe a walnut blank and cut a coaster. The bed shows the toolpath and the plan's moves in 3D.](docs/images/copilot-plan.png)

## What the copilot does

- **Looks before it answers.** It reads position, offsets, tools, probe results, files and the event
  log. Reading never needs your approval.
- **Proposes plans you can read.** Each step says what moves, where and how far. Steps that lower Z,
  probe, cut or change an offset are marked, and stop to ask you. You choose how often it asks.
- **Can't talk its way past the safety checker.** The checker is ordinary code. It predicts where each
  step ends up, writes its own description next to the copilot's, and refuses moves outside the
  machine's travel or before homing.
- **Follows through.** It hears how the plan ended, with the probed values, and carries on from there.
- **Works on your files too.** It writes G-code, and edits and runs a Part's scripts in a sandbox.
  You can send it photos of the setup.

Use Claude, OpenAI, Gemini, Grok, OpenRouter or a local model, with an API key, or your Claude or
ChatGPT subscription through Claude Code or Codex. Other agents can connect over
[MCP](https://modelcontextprotocol.io) at `/mcp`: they get most of the same tools, and their plans wait for
the same approval.

The AI is optional. Without it, Spindlemate is a full controller: jogging, probing, work origins, tool
changes, files, camera and a 3D view of the bed.

## Parts with many steps

A Part is a git repo with its brief, G-code and steps. A run takes you through each piece: cuts, probing,
alignment, measurements and the things to do by hand. The copilot knows the Part and where the run is.

![A run of nine brass inserts, waiting for the bar to be moved to the rotary chuck. The bed shows the fourth axis, the stock and the part.](docs/images/part-run.png)

See [the Part format](docs/part-format.md).

## On your phone

<img src="docs/images/phone-plan.png" width="300" align="right" alt="The same plan on a phone, with Run and Decline.">

The web app fits a phone: swipe between the machine, the copilot and the bed. STOP is always on screen.

The [iPhone app](apps/ios/README.md) adds notifications for tool changes, alarms, finished jobs and
plans to approve, with buttons to answer them. The running job shows on the Lock Screen.

<img src="docs/images/phone-notification.png" width="380" alt="A notification: Tool change, put T3 in the spindle.">

<br clear="both">

*The screenshots show the simulated Z1, with a scripted copilot.*

## Install

Runs on macOS and Linux. On Windows, use WSL2. Needs Node 22 (see `.nvmrc`), pnpm and git.

```sh
git clone <this repo> spindlemate
cd spindlemate
pnpm install
pnpm build            # the web app, served by the server from packages/web/dist
```

Set a login password (an empty one turns login off):

```sh
pnpm --filter server passwd    # type it, then Ctrl-D
```

## Run

Settings live in `~/.config/spindlemate/env`. Copy `scripts/env.example` there and edit it;
it lists every setting. The important ones:

- `MACHINE_HOST`: the Z1's IP address. Leave it unset to find the machine on the LAN.
- `READ_ONLY=0` lets the server move the machine. The default is read-only.
- `BIND` and `PORT`: where the web app listens (default `127.0.0.1:8080`).
- On macOS, `MACHINE_TRANSPORT=nc` if the server can't reach the machine (macOS Local Network
  privacy can block node).

Then either run it in a terminal:

```sh
pnpm start
```

or install it as a service that starts at login and restarts if it crashes:

```sh
scripts/install-service.sh          # writes a LaunchAgent (macOS) or systemd user unit (Linux)
scripts/install-service.sh --load   # same, and starts it
scripts/install-service.sh --uninstall
```

Once it's installed, the same script runs it:

```sh
scripts/install-service.sh --restart   # after a server code change: stops gracefully, then starts
scripts/install-service.sh --stop      # stopped until --start or the next login
scripts/install-service.sh --start
scripts/install-service.sh --status
scripts/install-service.sh --logs      # follows data/logs/server.log (the journal on Linux)
```

A change to the web app needs only `pnpm build`; the server reads `packages/web/dist` from disk, so
reloading the page picks it up. The machine takes one connection at a time, so stop the service
before running `pnpm dev` against the real machine.

Stopping the server waits for a running plan step, an upload or a copilot turn to finish (up to
10 minutes, `SHUTDOWN_WAIT_S`); stop it a second time to stop at once. A job the machine is playing
keeps running while the server is down, and the server picks it up again when it starts.

After pulling an update: `pnpm install && pnpm build`, then `scripts/install-service.sh --restart`.

## Development

```sh
pnpm dev                    # server with reload (scripts/run-server.sh is the dev launcher)
pnpm --filter web dev       # web app with hot reload
pnpm test                   # unit tests
pnpm typecheck
(cd packages/web && pnpm e2e)   # browser tests against the fake-z1 simulator
```

`makera-z1/sim` simulates a Z1 well enough for the tests and for trying the app without a machine
(`pnpm fake-z1`). `packages/web/scripts/readme-screenshots.ts` retakes the web screenshots above.

## Layout

- `packages/makera-z1`: talking to a Z1 (frame codec, upload, parsers, the connection client, the
  camera stream) and the simulator. Meant to become its own open-source library; see its README.
- `packages/protocol`: the types shared by the server and the web app.
- `packages/gcode`: G-code interpreter that predicts machine motion.
- `packages/safety`: the plan safety classifier.
- `packages/server`: the server (machine driver, jobs, plans, Parts, copilot, MCP).
- `packages/web`: the web app.
- `apps/ios`: the iPhone app.

## Acknowledgements

The Z1 upload protocol handling and the simulator's upload server are modelled on
[makera-z1-pendant](https://github.com/jimmyvegas29/makera-z1-pendant) (MIT, Copyright (c) 2026
jimmyvegas29). Firmware behaviour is documented from reading MakeraZ1Firmware; no firmware code is
included.
