# makera-z1

Talk to a Makera Z1 CNC from TypeScript. It holds the wire layer only: no UI, no safety checks, no
opinions about how you run jobs.

- `makera-z1`: no I/O, safe in a browser.
  - The frame codec for the Z1's TCP protocol (port 2222).
  - The file upload state machine, which skips a file when its MD5 already matches.
  - Parsers for the status report, `$#` offsets, probe results, `M498` tool data, discovery
    packets, `ls` and `diagnose`.
  - The alarm table, read from the firmware's halt reasons.
  - The read-only command allowlist, and a jog clamp to a travel envelope.
- `makera-z1/node`: the connection client (`MachineDriver`). It covers UDP discovery,
  connect and reconnect, status polling, a serialized command queue with reply collection,
  realtime bytes, play/pause/abort, uploads, continuous jog and a read-only mode. It also has the
  transports (TCP, and a `/usr/bin/nc` relay for macOS Local Network privacy) and the camera stream.
- `makera-z1/sim`: `FakeZ1`, a simulator that speaks the same protocol (status, commands, uploads,
  probing, tool changes, discovery), and `FakeCamera`. Use them for tests, and to try software
  without a machine (`pnpm sim`).

Status: a workspace package of the Makera controller, not yet published. Its API may change.

## Example

```ts
import { DEFAULT_DRIVER_OPTIONS, MachineDriver, tcpTransport } from "makera-z1/node";

const z1 = new MachineDriver(
  { ...DEFAULT_DRIVER_OPTIONS, host: "192.168.1.50", transport: tcpTransport, readOnly: true },
  { default: "app", internal: "driver" },
);
z1.on("status", (s) => console.log(s.state, s.mpos));
z1.start();
console.log(await z1.command("version", "app"));
```

The Z1 takes one client at a time, so close Makera Studio first.

## Sources

Behaviour was learned from a stock Z1 (firmware 1.0.12 and 1.1.4) and by reading MakeraZ1Firmware;
comments cite the firmware files. No firmware code is included.

The upload protocol handling and the simulator's upload server are modelled on
[makera-z1-pendant](https://github.com/jimmyvegas29/makera-z1-pendant), MIT, Copyright (c) 2026
jimmyvegas29.
