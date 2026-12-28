// The APNs client: token auth and HTTP/2, with nothing but node:http2 and node:crypto.
// The provider token is an ES256 JWT signed with the `.p8` key, reused for 50 minutes (Apple
// refuses one older than an hour, and one refreshed more often than every 20 minutes). One HTTP/2
// session per APNs host, kept open and reopened after Apple closes it.
import { createPrivateKey, type KeyObject, sign } from "node:crypto";
import { readFileSync } from "node:fs";
import { type ClientHttp2Session, connect } from "node:http2";

export interface ApnsConfig {
  /** The `.p8` signing key's PEM. */
  key: string;
  keyId: string;
  teamId: string;
  /** Sends everything to this origin instead of Apple (tests). */
  endpoint?: string | undefined;
}

export const APNS_HOSTS = { production: "https://api.push.apple.com", sandbox: "https://api.sandbox.push.apple.com" } as const;
/** A provider token is reused this long. */
export const JWT_TTL_MS = 50 * 60_000;
/** A request with no answer in this long failed (a retry follows). */
export const APNS_TIMEOUT_MS = 10_000;
/** A connection idle this long is replaced before use: NATs and Apple drop idle ones silently. */
export const APNS_IDLE_MS = 5 * 60_000;

export type ApnsPushType = "alert" | "background" | "liveactivity";

export interface ApnsRequest {
  /** The device token (hex), or a Live Activity's push or push-to-start token. */
  token: string;
  env: "sandbox" | "production";
  /** The app's bundle id; `.push-type.liveactivity` is added for Live Activities. */
  topic: string;
  pushType: ApnsPushType;
  /** 10: deliver now; 5: when it suits the device (background pushes must be 5). */
  priority: 5 | 10;
  payload: object;
  collapseId?: string;
  /** Unix seconds after which APNs stops trying; 0 (default): deliver once or drop. */
  expiration?: number;
}

export interface ApnsResponse {
  status: number;
  apnsId: string | null;
  /** APNs' `reason` (`BadDeviceToken`, `Unregistered`, `TooManyRequests`…) on an error. */
  reason: string | null;
}

/** What the sender needs: tests substitute a recorder. */
export interface ApnsSender {
  send(req: ApnsRequest): Promise<ApnsResponse>;
  close(): Promise<void>;
}

const b64url = (v: string | Buffer) => Buffer.from(v).toString("base64url");

export interface ApnsClientOptions {
  now?: () => number;
  timeoutMs?: number;
}

export class ApnsClient implements ApnsSender {
  private readonly key: KeyObject;
  private jwt: { token: string; at: number } | null = null;
  private readonly sessions = new Map<string, { session: ClientHttp2Session; usedAt: number }>();
  private readonly now: () => number;
  private readonly timeoutMs: number;

  constructor(
    private readonly config: ApnsConfig,
    private readonly opts: ApnsClientOptions = {},
  ) {
    this.key = createPrivateKey(config.key);
    if (this.key.asymmetricKeyType !== "ec") throw new Error("APNS_KEY_FILE must be the .p8 EC (P-256) signing key");
    this.now = opts.now ?? Date.now;
    this.timeoutMs = opts.timeoutMs ?? APNS_TIMEOUT_MS;
  }

  /** The provider token, minted again after JWT_TTL_MS (or after APNs said it's expired). */
  providerToken(): string {
    const now = this.now();
    if (this.jwt && now - this.jwt.at < JWT_TTL_MS) return this.jwt.token;
    const header = b64url(JSON.stringify({ alg: "ES256", kid: this.config.keyId }));
    const claims = b64url(JSON.stringify({ iss: this.config.teamId, iat: Math.floor(now / 1000) }));
    const signature = sign("sha256", Buffer.from(`${header}.${claims}`), { key: this.key, dsaEncoding: "ieee-p1363" });
    this.jwt = { token: `${header}.${claims}.${b64url(signature)}`, at: now };
    return this.jwt.token;
  }

  private session(origin: string): ClientHttp2Session {
    const now = this.now();
    const open = this.sessions.get(origin);
    if (open && !open.session.closed && !open.session.destroyed) {
      if (now - open.usedAt < APNS_IDLE_MS) {
        open.usedAt = now;
        return open.session;
      }
      // Idle too long: it may be dead without knowing it. Start a new one.
      this.drop(origin, open.session);
    }
    const s = connect(origin);
    const forget = () => {
      if (this.sessions.get(origin)?.session === s) this.sessions.delete(origin);
    };
    s.on("close", forget);
    s.on("goaway", () => this.drop(origin, s));
    s.on("error", () => this.drop(origin, s));
    // An idle connection mustn't keep the process alive.
    s.unref();
    this.sessions.set(origin, { session: s, usedAt: now });
    return s;
  }

  /** Forget a session and tear it down (after a timeout, GOAWAY, an error, or idleness). */
  private drop(origin: string, s: ClientHttp2Session): void {
    if (this.sessions.get(origin)?.session === s) this.sessions.delete(origin);
    if (!s.destroyed) s.destroy();
  }

  send(req: ApnsRequest): Promise<ApnsResponse> {
    const origin = this.config.endpoint ? new URL(this.config.endpoint).origin : APNS_HOSTS[req.env];
    const topic = req.pushType === "liveactivity" ? `${req.topic}.push-type.liveactivity` : req.topic;
    const headers: Record<string, string> = {
      ":method": "POST",
      ":path": `/3/device/${req.token}`,
      authorization: `bearer ${this.providerToken()}`,
      "apns-topic": topic,
      "apns-push-type": req.pushType,
      "apns-priority": String(req.priority),
      "apns-expiration": String(req.expiration ?? 0),
      "content-type": "application/json",
    };
    if (req.collapseId) headers["apns-collapse-id"] = req.collapseId;
    const body = JSON.stringify(req.payload);
    return new Promise<ApnsResponse>((resolve, reject) => {
      let session: ClientHttp2Session;
      try {
        session = this.session(origin);
      } catch (err) {
        reject(err);
        return;
      }
      const stream = session.request(headers);
      let status = 0;
      let apnsId: string | null = null;
      const chunks: Buffer[] = [];
      const timer = setTimeout(() => {
        // A hung stream may mean a dead connection: drop it, so the retry connects afresh.
        this.drop(origin, session);
        reject(new Error(`APNs did not answer in ${this.timeoutMs} ms`));
      }, this.timeoutMs);
      stream.on("response", (h) => {
        status = Number(h[":status"]);
        apnsId = (h["apns-id"] as string | undefined) ?? null;
      });
      stream.on("data", (d: Buffer) => chunks.push(d));
      stream.on("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
      // A stream reset or a GOAWAY before the answer ends the stream without a response.
      stream.on("close", () => {
        clearTimeout(timer);
        if (!status) reject(new Error(`APNs closed the stream (code ${stream.rstCode})`));
      });
      stream.on("end", () => {
        clearTimeout(timer);
        if (!status) {
          reject(new Error("APNs ended the stream without an answer"));
          return;
        }
        let reason: string | null = null;
        const text = Buffer.concat(chunks).toString("utf8");
        if (text) {
          try {
            reason = (JSON.parse(text) as { reason?: string }).reason ?? null;
          } catch {
            reason = text.slice(0, 200);
          }
        }
        // An expired or refused provider token: mint a fresh one for the next request.
        if (status === 403 && (reason === "ExpiredProviderToken" || reason === "InvalidProviderToken")) this.jwt = null;
        resolve({ status, apnsId, reason });
      });
      stream.end(body);
    });
  }

  async close(): Promise<void> {
    await Promise.all(
      [...this.sessions.values()].map(
        ({ session: s }) => new Promise<void>((resolve) => (s.closed || s.destroyed ? resolve() : s.close(() => resolve()))),
      ),
    );
    this.sessions.clear();
  }
}

/**
 * The client from APNS_KEY_FILE, APNS_KEY_ID and APNS_TEAM_ID; undefined when they aren't set.
 * A key that can't be read is a warning, not a crash: the machine matters more than its notifications.
 */
export function apnsFromEnv(env: NodeJS.ProcessEnv, warn: (message: string) => void): ApnsClient | undefined {
  const file = env["APNS_KEY_FILE"];
  const keyId = env["APNS_KEY_ID"];
  const teamId = env["APNS_TEAM_ID"];
  if (!file || !keyId || !teamId) return undefined;
  try {
    return new ApnsClient({ key: readFileSync(file, "utf8"), keyId, teamId, endpoint: env["APNS_ENDPOINT"] || undefined });
  } catch (e) {
    warn(`APNS_KEY_FILE can't be used: ${e instanceof Error ? e.message : String(e)}`);
    return undefined;
  }
}
