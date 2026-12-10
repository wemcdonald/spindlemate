/**
 * The server's machine driver: makera-z1's connection client, with commands tagged by who sent them
 * (the Journal shows it). Commands with no source given are the UI's.
 */
import { MachineDriver as Z1Driver, type DriverOptions } from "makera-z1/node";

export type CommandSource = "ui" | "server" | "copilot" | "mcp";

export class MachineDriver extends Z1Driver<CommandSource> {
  constructor(opts: DriverOptions) {
    super(opts, { default: "ui", internal: "server" });
  }
}

export { DEFAULT_DRIVER_OPTIONS, ReadOnlyError, UPLOAD_INACTIVITY_MS, type DriverEvents, type DriverOptions, type HomedRecord } from "makera-z1/node";
