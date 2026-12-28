import type Database from "better-sqlite3";
import { createHash, createHmac, randomBytes, scrypt, scryptSync, timingSafeEqual } from "node:crypto";
import type { Settings } from "./settings.js";

export const COOKIE_NAME = "z1_session";
export const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const MIN_PASSWORD_LENGTH = 8;

const KEYLEN = 64;

export function hashPassword(password: string): string {
  const salt = randomBytes(16);
  const hash = scryptSync(password, salt, KEYLEN);
  return `scrypt$${salt.toString("hex")}$${hash.toString("hex")}`;
}

export function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [alg, saltHex, hashHex] = stored.split("$");
  if (alg !== "scrypt" || !saltHex || !hashHex) return Promise.resolve(false);
  const expected = Buffer.from(hashHex, "hex");
  return new Promise((resolve) => {
    scrypt(password, Buffer.from(saltHex, "hex"), expected.length, (err, derived) => {
      resolve(!err && derived.length === expected.length && timingSafeEqual(derived, expected));
    });
  });
}

const sha256 = (s: string): string => createHash("sha256").update(s).digest("hex");

export function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(";")) {
    const i = part.indexOf("=");
    if (i < 0) continue;
    out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

export type GuardResult = { ok: true } | { ok: false; status: 401; error: string };

/** Single-user password auth with cookie sessions stored in SQLite. */
export class Auth {
  private readonly secret: Buffer;
  private failures: number[] = [];
  /** The phone a device token belongs to (push/service.ts). */
  devices: { verify(token: string): string | undefined; signOutAll(): void } | undefined;

  constructor(
    private readonly db: Database.Database,
    private readonly settings: Settings,
  ) {
    db.exec(`CREATE TABLE IF NOT EXISTS sessions (
      id TEXT PRIMARY KEY,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL
    ); CREATE TABLE IF NOT EXISTS secrets (name TEXT PRIMARY KEY, value TEXT NOT NULL);`);
    const row = db.prepare("SELECT value FROM secrets WHERE name = 'cookie'").get() as { value: string } | undefined;
    if (row) this.secret = Buffer.from(row.value, "hex");
    else {
      this.secret = randomBytes(32);
      db.prepare("INSERT INTO secrets (name, value) VALUES ('cookie', ?)").run(this.secret.toString("hex"));
    }
  }

  get passwordSet(): boolean {
    return this.settings.get("auth").passwordHash !== undefined;
  }

  setPassword(password: string): void {
    if (password.length < MIN_PASSWORD_LENGTH) throw new Error(`Password must be at least ${MIN_PASSWORD_LENGTH} characters`);
    this.settings.set("auth", { passwordHash: hashPassword(password) });
    this.db.prepare("DELETE FROM sessions").run(); // a new password signs everyone out
    this.devices?.signOutAll();
  }

  private sign(id: string): string {
    return `${id}.${createHmac("sha256", this.secret).update(id).digest("base64url")}`;
  }

  /** Session id from a signed cookie value, or undefined if the signature is bad. */
  private unsign(value: string): string | undefined {
    const i = value.lastIndexOf(".");
    if (i < 0) return undefined;
    const id = value.slice(0, i);
    const want = Buffer.from(this.sign(id));
    const got = Buffer.from(value);
    return want.length === got.length && timingSafeEqual(want, got) ? id : undefined;
  }

  /** True if the client is rate limited (5 failed logins in 60 s). */
  get throttled(): boolean {
    const cutoff = Date.now() - 60_000;
    this.failures = this.failures.filter((t) => t > cutoff);
    return this.failures.length >= 5;
  }

  /** Returns the signed cookie value on success. */
  async login(password: string): Promise<string | undefined> {
    const hash = this.settings.get("auth").passwordHash;
    if (hash === undefined || !(await verifyPassword(password, hash))) {
      this.failures.push(Date.now());
      return undefined;
    }
    return this.createSession();
  }

  createSession(): string {
    const id = randomBytes(32).toString("base64url");
    const now = Date.now();
    this.db.prepare("DELETE FROM sessions WHERE expires_at < ?").run(now);
    this.db.prepare("INSERT INTO sessions (id, created_at, expires_at) VALUES (?, ?, ?)").run(sha256(id), now, now + SESSION_TTL_MS);
    return this.sign(id);
  }

  hasSession(cookieHeader: string | undefined): boolean {
    const value = parseCookies(cookieHeader)[COOKIE_NAME];
    if (!value) return false;
    const id = this.unsign(value);
    if (!id) return false;
    const row = this.db.prepare("SELECT expires_at FROM sessions WHERE id = ?").get(sha256(id)) as { expires_at: number } | undefined;
    return row !== undefined && row.expires_at > Date.now();
  }

  logout(cookieHeader: string | undefined): void {
    const value = parseCookies(cookieHeader)[COOKIE_NAME];
    const id = value ? this.unsign(value) : undefined;
    if (id) this.db.prepare("DELETE FROM sessions WHERE id = ?").run(sha256(id));
  }

  cookieHeader(value: string, secure: boolean): string {
    return `${COOKIE_NAME}=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_TTL_MS / 1000}${secure ? "; Secure" : ""}`;
  }

  clearCookieHeader(secure: boolean): string {
    return `${COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secure ? "; Secure" : ""}`;
  }

  /** The phone behind an `Authorization: Bearer` header, if its token is good. */
  deviceOf(authorization: string | undefined): string | undefined {
    return authorization?.startsWith("Bearer ") ? this.devices?.verify(authorization.slice(7)) : undefined;
  }

  /**
   * Guard for /api/* and /ws. No password set = auth disabled. A phone's token opens only the push
   * routes and the one that signs its web view in.
   */
  check(headers: { cookie?: string | undefined; authorization?: string | undefined; path?: string | undefined }): GuardResult {
    if (!this.passwordSet) return { ok: true };
    const path = headers.path ?? "";
    if ((path.startsWith("/api/push/") || path === "/api/session/device") && this.deviceOf(headers.authorization)) return { ok: true };
    if (this.hasSession(headers.cookie)) return { ok: true };
    return { ok: false, status: 401, error: "login required" };
  }
}
