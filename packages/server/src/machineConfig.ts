import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CAMERA_STREAM_CHOICES, CAMERA_STREAM_KEY, parseConfigGet, type ConnectionState, type MachineConfigChange, type MachineStatus } from "@mc/protocol";
import type { CommandSource } from "./driver.js";
import type { Store } from "./store.js";

/**
 * Read and write the Z1's own settings in /sd/config.txt (Settings → Camera today, Machine Config
 * next). Reads are `config-get sd <key>`. A write is allowed only for a listed key and value, only
 * when the machine is connected, Idle and no plan is running, and always:
 *   1. reads the old value,
 *   2. saves a copy of the whole config.txt on the server,
 *   3. sends `config-set sd <key> <value>`,
 *   4. reads the value back, and fails if it doesn't match,
 *   5. logs the old and new values.
 * Never offered to the copilot: only Will writes machine config.
 */

export interface ConfigDriver {
  readonly connection: ConnectionState;
  readonly lastStatus: MachineStatus | undefined;
  readonly uploading: boolean;
  readonly opts: { readOnly: boolean };
  command(line: string, source: CommandSource, opts?: { expectReply?: boolean; hideReply?: boolean; quietMs?: number; timeoutMs?: number }): Promise<string[]>;
}

export interface MachineConfigDeps {
  driver: ConfigDriver;
  store: Store;
  /** Where config.txt copies go before each write. */
  backupDir: string;
  /** A reason while a plan is running (writes are refused). */
  manualLock?: (() => string | undefined) | undefined;
  now?: () => number;
}

/** Bad key or value: the request is wrong (HTTP 400). */
export class ConfigRequestError extends Error {}
/** The machine can't take it now (not connected, not Idle, plan running…): HTTP 409. */
export class ConfigBusyError extends Error {}

/** Writable keys and a check for each value (an error message, or undefined when fine). */
const WRITABLE: Readonly<Record<string, (v: string) => string | undefined>> = {
  [CAMERA_STREAM_KEY]: (v) => (/^\d+$/.test(v) && CAMERA_STREAM_CHOICES.includes(Number(v)) ? undefined : `must be one of ${CAMERA_STREAM_CHOICES.join(", ")}`),
};

const KEY_RE = /^[A-Za-z0-9_]+(\.[A-Za-z0-9_]+)*$/;

export class MachineConfigService {
  constructor(private readonly deps: MachineConfigDeps) {}

  /** `config-get sd <key>` for each key; null when the key isn't in config.txt. */
  async read(keys: readonly string[]): Promise<{ key: string; value: string | null }[]> {
    for (const k of keys) if (!KEY_RE.test(k)) throw new ConfigRequestError(`not a config key: ${k}`);
    this.mustBeIdle("read");
    const out: { key: string; value: string | null }[] = [];
    for (const key of keys) out.push({ key, value: await this.get(key) });
    return out;
  }

  async write(key: string, value: string): Promise<MachineConfigChange> {
    const check = WRITABLE[key];
    if (!check) throw new ConfigRequestError(`${key} can't be changed from the controller`);
    const bad = check(value);
    if (bad !== undefined) throw new ConfigRequestError(`${key} ${bad}`);
    const lock = this.deps.manualLock?.();
    if (lock !== undefined) throw new ConfigBusyError(`not while a plan runs (${lock})`);
    if (this.deps.driver.opts.readOnly) throw new ConfigBusyError("the server is in read-only mode");
    this.mustBeIdle("change");

    const before = await this.get(key);
    if (before === value) return { key, before, after: value, changed: false, backup: undefined };

    const backup = await this.backup();
    const reply = await this.deps.driver.command(`config-set sd ${key} ${value}`, "ui");
    const text = reply.join(" ").trim();
    if (!/has been set to/i.test(text)) throw new Error(`config-set didn't confirm: ${text || "no reply"}`);
    const after = await this.get(key);
    if (after !== value) throw new Error(`wrote ${key} = ${value}, but it reads back as ${after ?? "missing"}`);
    this.deps.store.log("ui", "machine_config_changed", { key, before, after, backup });
    return { key, before, after, changed: true, backup };
  }

  private mustBeIdle(what: string): void {
    const d = this.deps.driver;
    if (d.connection !== "connected") throw new ConfigBusyError(`can't ${what} machine config: the machine isn't connected (${d.connection})`);
    if (d.uploading) throw new ConfigBusyError(`can't ${what} machine config during an upload`);
    const state = d.lastStatus?.state;
    if (state !== "Idle") throw new ConfigBusyError(`can't ${what} machine config while the machine is ${state ?? "not reporting"}: it must be Idle`);
  }

  private async get(key: string): Promise<string | null> {
    const r = parseConfigGet(await this.deps.driver.command(`config-get sd ${key}`, "ui"));
    if (!r || r.key !== key) throw new Error(`no answer to config-get ${key}`);
    return r.value === undefined ? null : stripComment(r.value);
  }

  /** Copy config.txt to the server before changing it. Refuses to write if the copy looks wrong. */
  private async backup(): Promise<string> {
    // The Z1 sends a file in bursts: wait up to 2 s of silence (not the usual 250 ms) and 60 s in all.
    const raw = await this.deps.driver.command("cat /sd/config.txt -e", "ui", { hideReply: true, quietMs: 2000, timeoutMs: 60_000 });
    const lines = raw.map((l) => l.replace(/\x04/g, "")).filter((l) => l.trim() !== "" && !/^ok\b/i.test(l));
    const body = lines.join("\n");
    const looksRight = lines.length >= 10 && !/file not found/i.test(body) && lines.some((l) => /^\s*[a-z_]+(\.[a-z0-9_]+)*\s+\S/i.test(l));
    if (!looksRight) {
      const first = (lines[0] ?? "").slice(0, 80);
      this.deps.store.log("server", "config_backup_failed", { lines: lines.length, rawLines: raw.length, first }); // never the file itself
      throw new Error(`couldn't back up config.txt first, so nothing was changed (the read gave ${lines.length} line${lines.length === 1 ? "" : "s"}${first ? `, starting "${first}"` : ""})`);
    }
    mkdirSync(this.deps.backupDir, { recursive: true });
    const at = new Date(this.deps.now?.() ?? Date.now()).toISOString().replace(/[:.]/g, "-");
    const path = join(this.deps.backupDir, `config-${at}.txt`);
    writeFileSync(path, `${body}\n`);
    return path;
  }
}

/** "11   # comment" -> "11" */
function stripComment(v: string): string {
  return v.replace(/\s+#.*$/, "").trim();
}
