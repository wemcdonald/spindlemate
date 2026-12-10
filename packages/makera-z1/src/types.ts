/** The connection to the machine, as the client sees it. */
export type ConnectionState = "disconnected" | "connecting" | "connected" | "stale" | "busy" | "released";

/** Who the machine says it is (discovery and the version frame). */
export interface MachineIdentity {
  host: string;
  name: string | undefined;
  model: string | undefined;
  serial: string | undefined;
  firmware: string | undefined;
}

export type JogAxis = "x" | "y" | "z" | "a";

export interface Vec3 {
  x: number;
  y: number;
  z: number;
}

/** The machine's travel envelope in machine coordinates (mm). */
export interface Travel {
  min: Vec3;
  max: Vec3;
}
