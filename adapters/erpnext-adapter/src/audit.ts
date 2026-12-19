// Append-only audit log (JSON lines). Each entry carries the SHA-256 of the previous entry, so a deleted
// or edited line breaks the chain and verifyAuditChain() reports where. No tokens, secrets or request
// bodies are written: only who, which tenant, what action, which record, outcome and latency.

import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";

export interface AuditEntry {
  requestId: string;
  clientId?: string;
  subject?: string;
  tenantId?: string;
  action: string;
  target?: string;
  outcome: "ok" | "denied" | "error" | "rejected";
  status: number;
  code?: string;
  latencyMs?: number;
  detail?: string;
}

const GENESIS = "0".repeat(64);

function sha256(s: string): string {
  return createHash("sha256").update(s).digest("hex");
}

export class AuditLog {
  private readonly file: string;
  private prev: string;

  constructor(file: string) {
    this.file = file;
    mkdirSync(path.dirname(file), { recursive: true, mode: 0o750 });
    this.prev = GENESIS;
    if (existsSync(file)) {
      const lines = readFileSync(file, "utf8").trimEnd().split("\n").filter(Boolean);
      const last = lines.at(-1);
      if (last) this.prev = (JSON.parse(last) as { hash: string }).hash;
    }
  }

  write(entry: AuditEntry): void {
    const record = { ts: new Date().toISOString(), ...entry, prev: this.prev };
    const hash = sha256(this.prev + JSON.stringify(record));
    appendFileSync(this.file, JSON.stringify({ ...record, hash }) + "\n", { mode: 0o600 });
    this.prev = hash;
  }
}

/** Returns the 1-based line number of the first broken link, or 0 if the whole chain is intact. */
export function verifyAuditChain(file: string): { ok: boolean; lines: number; brokenAt: number } {
  const lines = readFileSync(file, "utf8").trimEnd().split("\n").filter(Boolean);
  let prev = GENESIS;
  for (let i = 0; i < lines.length; i++) {
    const { hash, ...record } = JSON.parse(lines[i] as string) as Record<string, unknown> & { hash: string; prev: string };
    if (record.prev !== prev || sha256(prev + JSON.stringify(record)) !== hash) return { ok: false, lines: lines.length, brokenAt: i + 1 };
    prev = hash;
  }
  return { ok: true, lines: lines.length, brokenAt: 0 };
}
