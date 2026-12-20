// Shared adapter state (gap G1): report runs, events + delivery outbox + webhook dedupe, and rate-limit buckets.
//
// Two backends behind one interface:
//  - sqlite:   a local file. One host. Report runs and events survive restarts; rate limits stay in memory
//              (a restart resetting them is harmless). Default for development and single-copy deployments.
//  - postgres: a database owned by the adapter alone (never MyCuRe's or ERPNext's). Any number of adapter
//              copies can share it: report runs, events, dedupe and rate limits are seen by every copy, and
//              outbox rows are leased so two copies never send the same row at the same time.
//
// Every read of a report run or event is filtered by tenant by the caller (ReportRunner / EventHub), using the
// tenant from the verified token.

import { closeSync, existsSync, mkdirSync, openSync, readFileSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { RateLimiter } from "./ratelimit.ts";
import type { MyMarkEvent } from "./webhooks.ts";
import type { ReportRun } from "./reports.ts";
import { chainRecord, GENESIS, type AuditEntry } from "./audit.ts";

export type OutboxStatus = "pending" | "delivered" | "dead";

export interface DueDelivery {
  rid: number;
  url: string;
  attempts: number;
  event: MyMarkEvent;
}

/** Selects dead deliveries for the operator tool. Every set field narrows the selection. */
export interface DeadFilter {
  tenants?: string[];
  subscriber?: string;
  /** Died at or after (ms). */
  sinceMs?: number;
  /** Died before (ms). */
  beforeMs?: number;
  eventIds?: string[];
}

export interface DeadDelivery {
  rid: number;
  eventId: string;
  tenantId: string;
  type: string;
  erpDoctype: string;
  erpName: string;
  subscriberUrl: string;
  attempts: number;
  replays: number;
  lastError: string | null;
  diedAt: string;
}

/** Who did what, recorded in outbox_actions for every replay or purge that changes rows. */
export interface OutboxAction {
  operator: string;
  reason: string;
  command: "replay" | "purge-dead";
}

export interface OutboxActionRecord extends OutboxAction {
  at: string;
  filter: DeadFilter;
  rows: number;
}

export const hasFilter = (f: DeadFilter) => Boolean(f.tenants?.length || f.subscriber || f.sinceMs !== undefined || f.beforeMs !== undefined || f.eventIds?.length);

/** WHERE clause over `outbox o JOIN events e`, with ? placeholders (Postgres converts them to $n). */
export function deadWhere(f: DeadFilter): { sql: string; params: (string | number)[] } {
  const w = ["o.status = 'dead'"];
  const p: (string | number)[] = [];
  const inList = (col: string, vals: string[]) => {
    w.push(`${col} IN (${vals.map(() => "?").join(", ")})`);
    p.push(...vals);
  };
  if (f.tenants?.length) inList("e.tenant_id", f.tenants);
  if (f.eventIds?.length) inList("e.id", f.eventIds);
  if (f.subscriber) {
    w.push("o.subscriber_url = ?");
    p.push(f.subscriber);
  }
  if (f.sinceMs !== undefined) {
    w.push("o.updated_ms >= ?");
    p.push(f.sinceMs);
  }
  if (f.beforeMs !== undefined) {
    w.push("o.updated_ms < ?");
    p.push(f.beforeMs);
  }
  return { sql: w.join(" AND "), params: p };
}

export interface DeadRowDb {
  rid: number | string;
  event_id: string;
  tenant_id: string;
  type: string;
  data: string;
  subscriber_url: string;
  attempts: number | string;
  replays: number | string;
  last_error: string | null;
  updated_ms: number | string;
}
export const DEAD_COLS = "e.id AS event_id, e.tenant_id, e.type, e.data, o.subscriber_url, o.attempts, o.replays, o.last_error, o.updated_ms";
export const rowToDead = (r: DeadRowDb): DeadDelivery => {
  const d = JSON.parse(r.data) as { erpDoctype: string; erpName: string };
  return {
    rid: Number(r.rid),
    eventId: r.event_id,
    tenantId: r.tenant_id,
    type: r.type,
    erpDoctype: d.erpDoctype,
    erpName: d.erpName,
    subscriberUrl: r.subscriber_url,
    attempts: Number(r.attempts),
    replays: Number(r.replays),
    lastError: r.last_error,
    diedAt: new Date(Number(r.updated_ms)).toISOString(),
  };
};
export const rowToAction = (r: { at_ms: number | string; operator: string; reason: string; command: string; filter: string; rows: number | string }): OutboxActionRecord => ({
  at: new Date(Number(r.at_ms)).toISOString(),
  operator: r.operator,
  reason: r.reason,
  command: r.command as OutboxAction["command"],
  filter: JSON.parse(r.filter) as DeadFilter,
  rows: Number(r.rows),
});

export function checkReplay(f: DeadFilter, a: OutboxAction): void {
  if (!hasFilter(f)) throw new Error("refused: a replay or purge needs at least one filter");
  if (a.command === "purge-dead" && f.beforeMs === undefined) throw new Error("refused: purge-dead needs a --before time");
  if (!a.operator.trim() || !a.reason.trim()) throw new Error("refused: operator and reason are required");
}

export interface RateResult {
  allowed: boolean;
  remaining: number;
  retryAfterSec: number;
}

export interface AuditHead {
  chain: string;
  seq: number;
  hash: string;
}

export interface AuditRow {
  seq: number;
  record: string;
  hash: string;
}

/** The fields hashed into one audit record. chain and seq are inside, so a record cannot be moved unnoticed. */
export const auditFields = (chain: string, seq: number, ts: string, entry: AuditEntry) => ({ ts, chain, seq, ...entry });

export interface AdapterStore {
  readonly kind: "sqlite" | "postgres";
  /** Create or upgrade the schema. Safe to run from several copies at once. */
  init(): Promise<void>;
  close(): Promise<void>;

  rateTake(key: string, capacity: number, refillPerSec: number): Promise<RateResult>;

  runPut(run: ReportRun, nowMs: number): Promise<void>;
  /** Returns the run and when it was last written. */
  runGet(runId: string): Promise<{ run: ReportRun; updatedMs: number } | undefined>;

  /** Stores the event and one pending delivery per subscriber URL in one transaction. False = duplicate fingerprint. */
  eventInsert(ev: MyMarkEvent, fingerprint: string, subscriberUrls: string[], nowMs: number): Promise<boolean>;
  eventList(tenantId: string, afterId?: string): Promise<MyMarkEvent[]>;

  /** Lease up to `limit` due deliveries for `owner` until nowMs + leaseMs. Only rows for `urls` are taken. */
  outboxClaim(owner: string, nowMs: number, leaseMs: number, urls: string[], limit: number): Promise<DueDelivery[]>;
  /** Record an attempt's outcome and release the lease. Ignored if the lease now belongs to someone else. */
  outboxFinish(rid: number, owner: string, status: OutboxStatus, attempts: number, nextAttemptMs: number, lastError: string | null, nowMs: number): Promise<void>;
  outboxStats(): Promise<Record<OutboxStatus, number>>;
  /** Operator action: make every pending delivery due now (after a long subscriber outage). Returns rows changed. */
  retryPendingNow(nowMs: number): Promise<number>;

  /** Drop delivered events older than eventCutoffMs (dead ones are kept until replayed or purged), runs older
   * than runCutoffMs, and idle rate buckets. */
  prune(eventCutoffMs: number, runCutoffMs: number, nowMs: number): Promise<void>;

  // Operator tool (dead event replay). Replay and purge refuse an empty filter; dryRun changes nothing.
  outboxListDead(f: DeadFilter, limit: number): Promise<DeadDelivery[]>;
  /** Dead -> pending, due now, attempts reset, replays + 1. Returns the rows replayed (or that would be). */
  outboxReplay(f: DeadFilter, a: OutboxAction, dryRun: boolean, nowMs: number): Promise<DeadDelivery[]>;
  /** Deletes dead deliveries (needs f.beforeMs). Returns the rows deleted (or that would be). */
  outboxPurgeDead(f: DeadFilter, a: OutboxAction, dryRun: boolean, nowMs: number): Promise<DeadDelivery[]>;
  outboxActions(limit: number): Promise<OutboxActionRecord[]>;
  /** Dead deliveries that died before olderThanMs (start-up warning). */
  outboxDeadCount(olderThanMs: number): Promise<number>;

  // Central audit (G8). audit_log is append-only: the database refuses UPDATE and DELETE on it.
  /** Appends one record to `chain` in one transaction (locks the chain's head row, so the chain stays linear). */
  auditAppend(chain: string, ts: string, entry: AuditEntry): Promise<void>;
  auditHeads(): Promise<AuditHead[]>;
  /** Chains that have at least one record. */
  auditChains(): Promise<string[]>;
  auditRead(chain: string, afterSeq: number, limit: number): Promise<AuditRow[]>;
}

export type StoreConfig =
  | { kind: "sqlite"; path: string }
  | { kind: "postgres"; url: string; caFile?: string; poolMax: number; applicationName?: string };

export async function openStore(cfg: StoreConfig): Promise<AdapterStore> {
  const store = cfg.kind === "sqlite" ? new SqliteStore(cfg.path) : new (await import("./store-postgres.ts")).PostgresStore(cfg);
  await store.init();
  return store;
}

interface EventRow {
  id: string;
  tenant_id: string;
  type: string;
  occurred_at: string;
  data: string;
}
export const rowToEvent = (r: EventRow): MyMarkEvent => ({ id: r.id, tenantId: r.tenant_id, type: r.type, occurredAt: r.occurred_at, data: JSON.parse(r.data) });

// ---------------------------------------------------------------------------------------------------------------
// SQLite

/** Schema version 1 is the G6 outbox file; version 2 adds leases and report runs. */
const SQLITE_V1 = `
  CREATE TABLE IF NOT EXISTS events (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    id TEXT NOT NULL UNIQUE,
    tenant_id TEXT NOT NULL,
    type TEXT NOT NULL,
    occurred_at TEXT NOT NULL,
    data TEXT NOT NULL,
    fingerprint TEXT NOT NULL UNIQUE,
    created_ms INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS events_tenant ON events (tenant_id, seq);
  CREATE TABLE IF NOT EXISTS outbox (
    rowid INTEGER PRIMARY KEY AUTOINCREMENT,
    event_id TEXT NOT NULL REFERENCES events(id),
    subscriber_url TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('pending', 'delivered', 'dead')),
    attempts INTEGER NOT NULL DEFAULT 0,
    next_attempt_ms INTEGER NOT NULL,
    last_error TEXT,
    updated_ms INTEGER NOT NULL,
    UNIQUE (event_id, subscriber_url)
  );
  CREATE INDEX IF NOT EXISTS outbox_due ON outbox (status, next_attempt_ms);
`;

export class SqliteStore implements AdapterStore {
  readonly kind = "sqlite" as const;
  private readonly file: string;
  private db!: DatabaseSync;
  private limiter: RateLimiter | undefined;

  constructor(file: string) {
    this.file = file;
  }

  async init(): Promise<void> {
    if (this.file !== ":memory:") {
      mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
      if (!existsSync(this.file)) closeSync(openSync(this.file, "a", 0o600));
    }
    this.db = new DatabaseSync(this.file);
    this.db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA busy_timeout = 5000;");
    this.tx(() => {
      const version = (this.db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
      if (version < 2) this.upgradeToV2();
      if (version < 3) {
        this.db.exec(`
          ALTER TABLE outbox ADD COLUMN replays INTEGER NOT NULL DEFAULT 0;
          CREATE TABLE IF NOT EXISTS outbox_actions (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            at_ms INTEGER NOT NULL,
            operator TEXT NOT NULL,
            reason TEXT NOT NULL,
            command TEXT NOT NULL,
            filter TEXT NOT NULL,
            rows INTEGER NOT NULL
          );
          PRAGMA user_version = 3;
        `);
      }
      if (version < 4) {
        this.db.exec(`
          CREATE TABLE IF NOT EXISTS audit_log (
            chain TEXT NOT NULL,
            seq INTEGER NOT NULL,
            ts_ms INTEGER NOT NULL,
            tenant_id TEXT,
            action TEXT NOT NULL,
            record TEXT NOT NULL,
            hash TEXT NOT NULL,
            PRIMARY KEY (chain, seq)
          );
          CREATE TABLE IF NOT EXISTS audit_heads (chain TEXT PRIMARY KEY, seq INTEGER NOT NULL, hash TEXT NOT NULL);
          CREATE TRIGGER IF NOT EXISTS audit_log_no_update BEFORE UPDATE ON audit_log BEGIN SELECT RAISE(ABORT, 'audit_log is append-only'); END;
          CREATE TRIGGER IF NOT EXISTS audit_log_no_delete BEFORE DELETE ON audit_log BEGIN SELECT RAISE(ABORT, 'audit_log is append-only'); END;
          PRAGMA user_version = 4;
        `);
      }
    });
  }

  /** v1 is the G6 outbox file; v2 (G1) adds leases and report runs. */
  private upgradeToV2(): void {
    {
      this.db.exec(SQLITE_V1);
      const cols = (this.db.prepare("PRAGMA table_info(outbox)").all() as { name: string }[]).map((c) => c.name);
      if (!cols.includes("lease_owner")) this.db.exec("ALTER TABLE outbox ADD COLUMN lease_owner TEXT");
      if (!cols.includes("lease_until_ms")) this.db.exec("ALTER TABLE outbox ADD COLUMN lease_until_ms INTEGER");
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS report_runs (
          run_id TEXT PRIMARY KEY,
          tenant_id TEXT NOT NULL,
          data TEXT NOT NULL,
          created_ms INTEGER NOT NULL,
          updated_ms INTEGER NOT NULL
        );
        PRAGMA user_version = 2;
      `);
    }
  }

  private tx<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const out = fn();
      this.db.exec("COMMIT");
      return out;
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }

  async close(): Promise<void> {
    this.db.close();
  }

  async rateTake(key: string, capacity: number, refillPerSec: number): Promise<RateResult> {
    // One host: the in-memory limiter is exact and costs no disk write per request.
    this.limiter ??= new RateLimiter(capacity, refillPerSec);
    return this.limiter.take(key);
  }

  async runPut(run: ReportRun, nowMs: number): Promise<void> {
    this.db
      .prepare("INSERT INTO report_runs (run_id, tenant_id, data, created_ms, updated_ms) VALUES (?, ?, ?, ?, ?) ON CONFLICT (run_id) DO UPDATE SET data = excluded.data, updated_ms = excluded.updated_ms")
      .run(run.runId, run.tenantId, JSON.stringify(run), nowMs, nowMs);
  }

  async runGet(runId: string) {
    const r = this.db.prepare("SELECT data, updated_ms FROM report_runs WHERE run_id = ?").get(runId) as { data: string; updated_ms: number } | undefined;
    return r ? { run: JSON.parse(r.data) as ReportRun, updatedMs: Number(r.updated_ms) } : undefined;
  }

  async eventInsert(ev: MyMarkEvent, fingerprint: string, urls: string[], nowMs: number): Promise<boolean> {
    return this.tx(() => {
      const ins = this.db
        .prepare("INSERT INTO events (id, tenant_id, type, occurred_at, data, fingerprint, created_ms) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT (fingerprint) DO NOTHING")
        .run(ev.id, ev.tenantId, ev.type, ev.occurredAt, JSON.stringify(ev.data), fingerprint, nowMs);
      if (ins.changes === 0) return false;
      const ob = this.db.prepare("INSERT INTO outbox (event_id, subscriber_url, status, next_attempt_ms, updated_ms) VALUES (?, ?, 'pending', ?, ?)");
      for (const u of urls) ob.run(ev.id, u, nowMs, nowMs);
      return true;
    });
  }

  async eventList(tenantId: string, afterId?: string): Promise<MyMarkEvent[]> {
    const after = afterId ? (this.db.prepare("SELECT seq FROM events WHERE id = ? AND tenant_id = ?").get(afterId, tenantId) as { seq: number } | undefined) : undefined;
    const rows = after
      ? this.db.prepare("SELECT id, tenant_id, type, occurred_at, data FROM events WHERE tenant_id = ? AND seq > ? ORDER BY seq LIMIT 500").all(tenantId, after.seq)
      : this.db.prepare("SELECT * FROM (SELECT seq, id, tenant_id, type, occurred_at, data FROM events WHERE tenant_id = ? ORDER BY seq DESC LIMIT 500) ORDER BY seq").all(tenantId);
    return (rows as unknown as EventRow[]).map(rowToEvent);
  }

  async outboxClaim(owner: string, nowMs: number, leaseMs: number, urls: string[], limit: number): Promise<DueDelivery[]> {
    if (!urls.length) return [];
    // One UPDATE ... RETURNING statement: atomic even if a second process opened the same file.
    const claimed = this.db
      .prepare(
        `UPDATE outbox SET lease_owner = ?, lease_until_ms = ?
         WHERE rowid IN (SELECT rowid FROM outbox WHERE status = 'pending' AND next_attempt_ms <= ? AND (lease_until_ms IS NULL OR lease_until_ms < ?)
                         AND subscriber_url IN (SELECT value FROM json_each(?)) ORDER BY rowid LIMIT ?)
         RETURNING rowid AS rid, subscriber_url, attempts, event_id`,
      )
      .all(owner, nowMs + leaseMs, nowMs, nowMs, JSON.stringify(urls), limit) as { rid: number; subscriber_url: string; attempts: number; event_id: string }[];
    const ev = this.db.prepare("SELECT id, tenant_id, type, occurred_at, data FROM events WHERE id = ?");
    return claimed
      .sort((a, b) => a.rid - b.rid)
      .map((c) => ({ rid: Number(c.rid), url: c.subscriber_url, attempts: Number(c.attempts), event: rowToEvent(ev.get(c.event_id) as unknown as EventRow) }));
  }

  async outboxFinish(rid: number, owner: string, status: OutboxStatus, attempts: number, nextAttemptMs: number, lastError: string | null, nowMs: number): Promise<void> {
    this.db
      .prepare("UPDATE outbox SET status = ?, attempts = ?, next_attempt_ms = ?, last_error = ?, updated_ms = ?, lease_owner = NULL, lease_until_ms = NULL WHERE rowid = ? AND lease_owner = ?")
      .run(status, attempts, nextAttemptMs, lastError, nowMs, rid, owner);
  }

  async outboxStats() {
    const out = { pending: 0, delivered: 0, dead: 0 };
    for (const r of this.db.prepare("SELECT status, COUNT(*) AS n FROM outbox GROUP BY status").all() as { status: OutboxStatus; n: number }[]) out[r.status] = Number(r.n);
    return out;
  }

  async retryPendingNow(nowMs: number): Promise<number> {
    return Number(this.db.prepare("UPDATE outbox SET next_attempt_ms = ? WHERE status = 'pending' AND next_attempt_ms > ?").run(nowMs, nowMs).changes);
  }

  async prune(eventCutoffMs: number, runCutoffMs: number): Promise<void> {
    this.tx(() => {
      const old = "SELECT id FROM events WHERE created_ms < ? AND NOT EXISTS (SELECT 1 FROM outbox o WHERE o.event_id = events.id AND o.status IN ('pending', 'dead'))";
      this.db.prepare(`DELETE FROM outbox WHERE event_id IN (${old})`).run(eventCutoffMs);
      this.db.prepare(`DELETE FROM events WHERE id IN (${old})`).run(eventCutoffMs);
      this.db.prepare("DELETE FROM report_runs WHERE updated_ms < ?").run(runCutoffMs);
    });
  }

  private selectDead(f: DeadFilter, limit?: number): DeadDelivery[] {
    const w = deadWhere(f);
    const sql = `SELECT o.rowid AS rid, ${DEAD_COLS} FROM outbox o JOIN events e ON e.id = o.event_id WHERE ${w.sql} ORDER BY o.rowid${limit ? " LIMIT ?" : ""}`;
    return (this.db.prepare(sql).all(...w.params, ...(limit ? [limit] : [])) as unknown as DeadRowDb[]).map(rowToDead);
  }

  private recordAction(a: OutboxAction, f: DeadFilter, rows: number, nowMs: number): void {
    this.db.prepare("INSERT INTO outbox_actions (at_ms, operator, reason, command, filter, rows) VALUES (?, ?, ?, ?, ?, ?)").run(nowMs, a.operator, a.reason, a.command, JSON.stringify(f), rows);
  }

  async outboxListDead(f: DeadFilter, limit: number): Promise<DeadDelivery[]> {
    return this.selectDead(f, limit);
  }

  async outboxReplay(f: DeadFilter, a: OutboxAction, dryRun: boolean, nowMs: number): Promise<DeadDelivery[]> {
    checkReplay(f, a);
    return this.tx(() => {
      const rows = this.selectDead(f);
      if (dryRun || !rows.length) return rows;
      const upd = this.db.prepare("UPDATE outbox SET status = 'pending', attempts = 0, next_attempt_ms = ?, replays = replays + 1, lease_owner = NULL, lease_until_ms = NULL, updated_ms = ? WHERE rowid = ? AND status = 'dead'");
      for (const r of rows) upd.run(nowMs, nowMs, r.rid);
      this.recordAction(a, f, rows.length, nowMs);
      return rows;
    });
  }

  async outboxPurgeDead(f: DeadFilter, a: OutboxAction, dryRun: boolean, nowMs: number): Promise<DeadDelivery[]> {
    checkReplay(f, a);
    return this.tx(() => {
      const rows = this.selectDead(f);
      if (dryRun || !rows.length) return rows;
      const del = this.db.prepare("DELETE FROM outbox WHERE rowid = ? AND status = 'dead'");
      for (const r of rows) del.run(r.rid);
      this.recordAction(a, f, rows.length, nowMs);
      return rows;
    });
  }

  async outboxActions(limit: number): Promise<OutboxActionRecord[]> {
    return (this.db.prepare("SELECT at_ms, operator, reason, command, filter, rows FROM outbox_actions ORDER BY id DESC LIMIT ?").all(limit) as never[]).map(rowToAction);
  }

  async outboxDeadCount(olderThanMs: number): Promise<number> {
    return Number((this.db.prepare("SELECT COUNT(*) AS n FROM outbox WHERE status = 'dead' AND updated_ms < ?").get(olderThanMs) as { n: number }).n);
  }

  async auditAppend(chain: string, ts: string, entry: AuditEntry): Promise<void> {
    this.tx(() => {
      const head = this.db.prepare("SELECT seq, hash FROM audit_heads WHERE chain = ?").get(chain) as { seq: number; hash: string } | undefined;
      const seq = Number(head?.seq ?? 0) + 1;
      const { text, hash } = chainRecord(head?.hash ?? GENESIS, auditFields(chain, seq, ts, entry));
      this.db.prepare("INSERT INTO audit_log (chain, seq, ts_ms, tenant_id, action, record, hash) VALUES (?, ?, ?, ?, ?, ?, ?)").run(chain, seq, Date.parse(ts), entry.tenantId ?? null, entry.action, text, hash);
      this.db.prepare("INSERT INTO audit_heads (chain, seq, hash) VALUES (?, ?, ?) ON CONFLICT (chain) DO UPDATE SET seq = excluded.seq, hash = excluded.hash").run(chain, seq, hash);
    });
  }

  async auditHeads(): Promise<AuditHead[]> {
    return (this.db.prepare("SELECT chain, seq, hash FROM audit_heads ORDER BY chain").all() as unknown as AuditHead[]).map((h) => ({ chain: h.chain, seq: Number(h.seq), hash: h.hash }));
  }

  async auditChains(): Promise<string[]> {
    return (this.db.prepare("SELECT DISTINCT chain FROM audit_log ORDER BY chain").all() as { chain: string }[]).map((r) => r.chain);
  }

  async auditRead(chain: string, afterSeq: number, limit: number): Promise<AuditRow[]> {
    return (this.db.prepare("SELECT seq, record, hash FROM audit_log WHERE chain = ? AND seq > ? ORDER BY seq LIMIT ?").all(chain, afterSeq, limit) as unknown as AuditRow[]).map((r) => ({ seq: Number(r.seq), record: r.record, hash: r.hash }));
  }
}

export function readCa(caFile: string | undefined): Buffer | undefined {
  return caFile ? readFileSync(caFile) : undefined;
}
