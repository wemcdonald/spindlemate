/**
 * Browser <-> server WebSocket contract (`/ws`). JSON messages.
 */
import type { Diagnose, DiscoveryInfo, FileEntry, MachineStatus } from "./status.js";

export type ConnectionState = "disconnected" | "connecting" | "connected" | "stale" | "busy" | "released";

export interface MachineIdentity {
  host: string;
  name: string | undefined;
  model: string | undefined;
  serial: string | undefined;
  firmware: string | undefined;
}

export interface ConsoleLine {
  ts: number;
  dir: "out" | "in" | "info" | "error";
  /** who sent it (for "out") */
  source: "ui" | "server" | "copilot" | "mcp" | undefined;
  text: string;
}

export type JogAxis = "x" | "y" | "z" | "a";

/** server -> browser */
export type ServerMessage =
  | {
      type: "hello";
      readOnly: boolean;
      connection: ConnectionState;
      identity: MachineIdentity | undefined;
      status: MachineStatus | undefined;
      diagnose: Diagnose | undefined;
      console: ConsoleLine[];
    }
  | { type: "status"; status: MachineStatus }
  | { type: "diagnose"; diagnose: Diagnose }
  | { type: "connection"; connection: ConnectionState; identity: MachineIdentity | undefined; discovered: DiscoveryInfo | undefined }
  | { type: "console"; line: ConsoleLine }
  | { type: "files"; dir: string; entries: FileEntry[] }
  | { type: "error"; message: string };

/** browser -> server */
export type ClientMessage =
  | { type: "command"; line: string }
  | { type: "realtime"; action: "hold" | "resume" | "reset" | "status" }
  | { type: "home" }
  | { type: "unlock" }
  | { type: "jogStep"; axis: JogAxis; distance: number; feed: number }
  | { type: "jogStart"; axis: JogAxis; direction: 1 | -1; feed: number }
  | { type: "jogStop" }
  | { type: "heartbeat" }
  | { type: "listFiles"; dir: string }
  | { type: "diagnose" }
  | { type: "release" }
  | { type: "reconnect" };
