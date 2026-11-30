import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";

/** Stored form of an MCP bearer token (settings `mcpTokens`). Only the sha256 hash is kept. */
export interface McpTokenRecord {
  id: string;
  name: string;
  hash: string;
  createdAt: number;
}

export function hashToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

/** New random token. The plaintext is returned once; persist only `record`. */
export function createMcpToken(name: string): { token: string; record: McpTokenRecord } {
  const token = `mcz1_${randomBytes(32).toString("base64url")}`;
  return { token, record: { id: randomUUID(), name, hash: hashToken(token), createdAt: Date.now() } };
}

/** The record a presented token matches, compared in constant time. */
export function verifyMcpToken(token: string, records: readonly McpTokenRecord[]): McpTokenRecord | undefined {
  const h = Buffer.from(hashToken(token), "hex");
  let found: McpTokenRecord | undefined;
  for (const r of records) {
    const rh = Buffer.from(r.hash, "hex");
    if (rh.length === h.length && timingSafeEqual(rh, h)) found = r;
  }
  return found;
}
