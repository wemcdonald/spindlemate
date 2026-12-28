# Spindlemate

A controller for the Makera Z1 CNC that runs as a server: the web app works from any browser on the
network, and an optional copilot (Claude, OpenAI or a local model) can read the machine and propose
plans that you approve. Every command that moves the machine goes through a deterministic safety
check first.

Runs on macOS and Linux. On Windows, use WSL2.

## Install

Needs Node 22 (see `.nvmrc`), pnpm and git.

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

## iPhone app

[`apps/ios`](apps/ios/README.md) is an iPhone app with notifications: tool changes, alarms, finished jobs and plans to approve, with buttons to answer them, and the running job on the Lock Screen.

## Development

```sh
pnpm dev                    # server with reload (scripts/run-server.sh is the dev launcher)
pnpm --filter web dev       # web app with hot reload
pnpm test                   # unit tests
pnpm typecheck
(cd packages/web && pnpm e2e)   # browser tests against the fake-z1 simulator
```

`makera-z1/sim` simulates a Z1 well enough for the tests and for trying the app without a machine
(`pnpm fake-z1`).

## Layout

- `packages/makera-z1`: talking to a Z1 (frame codec, upload, parsers, the connection client, the
  camera stream) and the simulator. Meant to become its own open-source library; see its README.
- `packages/protocol`: the types shared by the server and the web app.
- `packages/gcode`: G-code interpreter that predicts machine motion.
- `packages/safety`: the plan safety classifier.
- `packages/server`: the server (machine driver, jobs, plans, Parts, copilot, MCP).
- `packages/web`: the web app.

## Acknowledgements

The Z1 upload protocol handling and the simulator's upload server are modelled on
[makera-z1-pendant](https://github.com/jimmyvegas29/makera-z1-pendant) (MIT, Copyright (c) 2026
jimmyvegas29). Firmware behaviour is documented from reading MakeraZ1Firmware; no firmware code is
included.
