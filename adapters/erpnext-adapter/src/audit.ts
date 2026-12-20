// Append-only audit log. Each record carries the SHA-256 of the previous record, so a deleted or edited record
// breaks the chain and verification reports where. No tokens, secrets or request bodies are written: only who,
// which tenant, what action, which record, outcome and latency.
//
// Two sinks (gap G8):
//  - file:  JSON lines in auditLogPath, one chain per file (the original behaviour, still the default).
//  - store: rows in the adapter's store (audit_log). On Postgres every adapter copy writes to the same central
//           table, one chain per copy (its instanceId). The database refuses UPDATE and DELETE on audit_log.
//           If a store write fails, the record goes to a local fallback file in the file format, the request is
//           not failed, and the error is logged (decision AD-2).

import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import type { AdapterStore } from "./store.ts";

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

export const GENESIS = "0".repeat(64);

export function sha256(s: string): string {
  return createHash("sha256").update(s).digest("hex");
}

/** One chained record: `text` is exactly what is stored, and hash = sha256(prev + text). */
export function chainRecord(prev: string, fields: Record<string, unknown>): { text: string; hash: string } {
  const text = JSON.stringify({ ...fields, prev });
  return { text, hash: sha256(prev + text) };
}

export interface AuditSink {
  readonly kind: "file" | "store";
  /** Never throws and never blocks the response. */
  write(entry: AuditEntry): void;
  /** Waits for writes still in flight (call before closing the store). */
  flush(): Promise<void>;
}

export class AuditLog implements AuditSink {
  readonly kind = "file" as const;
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
    const { text, hash } = chainRecord(this.prev, { ts: new Date().toISOString(), ...entry });
    appendFileSync(this.file, text.slice(0, -1) + `,"hash":"${hash}"}\n`, { mode: 0o600 });
    this.prev = hash;
  }

  async flush(): Promise<void> {}
}

/** Where a store sink puts records it could not write to the store. */
export const fallbackPathFor = (auditLogPath: string) => `${auditLogPath}.fallback`;

export class StoreAuditLog implements AuditSink {
  readonly kind = "store" as const;
  private readonly pending = new Set<Promise<void>>();
  private fallback: AuditLog | undefined;
  private readonly store: AdapterStore;
  private readonly chain: string;
  private readonly fallbackPath: string;

  constructor(store: AdapterStore, chain: string, fallbackPath: string) {
    this.store = store;
    this.chain = chain;
    this.fallbackPath = fallbackPath;
  }

  write(entry: AuditEntry): void {
    const ts = new Date().toISOString();
    const p = this.store
      .auditAppend(this.chain, ts, entry)
      .catch((e: unknown) => {
        this.fallback ??= new AuditLog(this.fallbackPath);
        this.fallback.write(entry);
        console.error(`audit: store write failed, record kept in ${this.fallbackPath}: ${(e as Error).message}`);
      })
      .finally(() => this.pending.delete(p));
    this.pending.add(p);
  }

  async flush(): Promise<void> {
    while (this.pending.size) await Promise.all([...this.pending]);
  }
}

export interface ChainCheck {
  chain: string;
  ok: boolean;
  records: number;
  headSeq: number;
  headHash: string;
  /** seq (store) or 1-based line number (file) of the first bad record; 0 when intact. */
  brokenAt: number;
  problem?: string;
}

/** Checks a file chain. brokenAt is the 1-based line number of the first broken link, 0 if intact. */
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

/** Checks every chain in the store (or one): sequence, links, hashes, and that the head row matches the last record. */
export async function verifyStoreChains(store: AdapterStore, only?: string): Promise<ChainCheck[]> {
  const heads = new Map((await store.auditHeads()).map((h) => [h.chain, h]));
  const chains = only ? [only] : [...new Set([...heads.keys(), ...(await store.auditChains())])].sort();
  const out: ChainCheck[] = [];
  for (const chain of chains) {
    const head = heads.get(chain);
    let prev = GENESIS;
    let expect = 1;
    let problem: string | undefined;
    let brokenAt = 0;
    for (let after = 0; !problem; ) {
      const rows = await store.auditRead(chain, after, 1000);
      if (!rows.length) break;
      for (const r of rows) {
        let rec: { prev?: unknown; chain?: unknown; seq?: unknown };
        try {
          rec = JSON.parse(r.record) as typeof rec;
        } catch {
          rec = {};
        }
        if (r.seq !== expect) problem = `record ${expect} is missing`;
        else if (rec.chain !== chain || rec.seq !== r.seq) problem = "record does not belong at this position";
        else if (rec.prev !== prev) problem = "link to the previous record is broken";
        else if (sha256(prev + r.record) !== r.hash) problem = "record was changed (hash mismatch)";
        if (problem) {
          brokenAt = expect;
          break;
        }
        prev = r.hash;
        expect++;
        after = r.seq;
      }
    }
    const records = expect - 1;
    if (!problem && !head) problem = "no head row for this chain";
    else if (!problem && head && (head.seq !== records || head.hash !== prev)) {
      problem = head.seq > records ? `records after ${records} are missing (head says ${head.seq})` : "head row does not match the last record";
      brokenAt = Math.min(head.seq, records) + 1;
    }
    out.push({ chain, ok: !problem, records, headSeq: head?.seq ?? 0, headHash: head?.hash ?? "", brokenAt, ...(problem ? { problem } : {}) });
  }
  return out;
}
