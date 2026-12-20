// PostgreSQL backend for shared adapter state (gap G1). See store.ts for the contract.
// The database and its user belong to the adapter alone. The connection URL (with password) is a secret ref.

import pg from "pg";
import type { MyMarkEvent } from "./webhooks.ts";
import type { ReportRun } from "./reports.ts";
import { chainRecord, GENESIS, type AuditEntry } from "./audit.ts";
import { auditFields, checkReplay, deadWhere, DEAD_COLS, readCa, rowToAction, rowToDead, rowToEvent, type AdapterStore, type AuditHead, type AuditRow, type DeadDelivery, type DeadFilter, type DeadRowDb, type DueDelivery, type OutboxAction, type OutboxActionRecord, type OutboxStatus, type RateResult } from "./store.ts";

/** Turns ? placeholders into $n, numbering from `from`. */
const dollars = (sql: string, from = 1) => {
  let i = from - 1;
  return sql.replace(/\?/g, () => `$${++i}`);
};

const SCHEMA_LOCK = 727274001; // pg_advisory_xact_lock key: copies starting together migrate one at a time

export const MIGRATIONS: string[] = [
  // 1: events, outbox with leases, report runs, rate-limit buckets
  `
  CREATE TABLE events (
    seq BIGSERIAL PRIMARY KEY,
    id TEXT NOT NULL UNIQUE,
    tenant_id TEXT NOT NULL,
    type TEXT NOT NULL,
    occurred_at TEXT NOT NULL,
    data TEXT NOT NULL,
    fingerprint TEXT NOT NULL UNIQUE,
    created_ms BIGINT NOT NULL
  );
  CREATE INDEX events_tenant ON events (tenant_id, seq);
  CREATE TABLE outbox (
    rid BIGSERIAL PRIMARY KEY,
    event_id TEXT NOT NULL REFERENCES events(id) ON DELETE CASCADE,
    subscriber_url TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('pending', 'delivered', 'dead')),
    attempts INTEGER NOT NULL DEFAULT 0,
    next_attempt_ms BIGINT NOT NULL,
    last_error TEXT,
    updated_ms BIGINT NOT NULL,
    lease_owner TEXT,
    lease_until_ms BIGINT,
    UNIQUE (event_id, subscriber_url)
  );
  CREATE INDEX outbox_due ON outbox (status, next_attempt_ms);
  CREATE TABLE report_runs (
    run_id TEXT PRIMARY KEY,
    tenant_id TEXT NOT NULL,
    data TEXT NOT NULL,
    created_ms BIGINT NOT NULL,
    updated_ms BIGINT NOT NULL
  );
  CREATE TABLE rate_buckets (
    key TEXT PRIMARY KEY,
    tokens DOUBLE PRECISION NOT NULL,
    last_ms BIGINT NOT NULL,
    granted BOOLEAN NOT NULL
  );
  `,
  // 2: dead event replay (counter on each delivery, and a record of operator actions)
  `
  ALTER TABLE outbox ADD COLUMN replays INTEGER NOT NULL DEFAULT 0;
  CREATE TABLE outbox_actions (
    id BIGSERIAL PRIMARY KEY,
    at_ms BIGINT NOT NULL,
    operator TEXT NOT NULL,
    reason TEXT NOT NULL,
    command TEXT NOT NULL,
    filter TEXT NOT NULL,
    rows INTEGER NOT NULL
  );
  `,
  // 3: central audit (G8). Append-only: a trigger refuses UPDATE, DELETE and TRUNCATE, and those rights are revoked.
  // The adapter's role owns the table, so it could still undo this; a separate owner role is decision AD-3.
  `
  CREATE TABLE audit_log (
    chain TEXT NOT NULL,
    seq BIGINT NOT NULL,
    ts_ms BIGINT NOT NULL,
    tenant_id TEXT,
    action TEXT NOT NULL,
    record TEXT NOT NULL,
    hash TEXT NOT NULL,
    PRIMARY KEY (chain, seq)
  );
  CREATE INDEX audit_log_ts ON audit_log (ts_ms);
  CREATE TABLE audit_heads (chain TEXT PRIMARY KEY, seq BIGINT NOT NULL, hash TEXT NOT NULL);
  CREATE FUNCTION audit_log_append_only() RETURNS trigger LANGUAGE plpgsql AS $f$
    BEGIN RAISE EXCEPTION 'audit_log is append-only'; END
  $f$;
  CREATE TRIGGER audit_log_no_change BEFORE UPDATE OR DELETE ON audit_log FOR EACH ROW EXECUTE FUNCTION audit_log_append_only();
  CREATE TRIGGER audit_log_no_truncate BEFORE TRUNCATE ON audit_log FOR EACH STATEMENT EXECUTE FUNCTION audit_log_append_only();
  REVOKE UPDATE, DELETE, TRUNCATE ON audit_log FROM PUBLIC;
  REVOKE UPDATE, DELETE, TRUNCATE ON audit_log FROM CURRENT_USER;
  `,
];

export class PostgresStore implements AdapterStore {
  readonly kind = "postgres" as const;
  private readonly pool: pg.Pool;

  constructor(cfg: { url: string; caFile?: string; poolMax: number; applicationName?: string }) {
    const ca = readCa(cfg.caFile);
    this.pool = new pg.Pool({
      connectionString: cfg.url,
      max: cfg.poolMax,
      application_name: cfg.applicationName ?? "mymark-erp-adapter",
      ...(ca ? { ssl: { ca, rejectUnauthorized: true } } : {}),
      connectionTimeoutMillis: 10000,
      statement_timeout: 15000,
    });
    // An idle client losing its connection must not crash the process; the pool replaces it.
    this.pool.on("error", () => {});
  }

  private async tx<T>(fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
    const c = await this.pool.connect();
    try {
      await c.query("BEGIN");
      const out = await fn(c);
      await c.query("COMMIT");
      return out;
    } catch (e) {
      await c.query("ROLLBACK").catch(() => {});
      throw e;
    } finally {
      c.release();
    }
  }

  async init(): Promise<void> {
    await this.tx(async (c) => {
      await c.query("SELECT pg_advisory_xact_lock($1)", [SCHEMA_LOCK]);
      await c.query("CREATE TABLE IF NOT EXISTS adapter_schema (version INTEGER NOT NULL)");
      const r = await c.query<{ version: number }>("SELECT version FROM adapter_schema");
      let version = r.rows[0]?.version ?? 0;
      if (!r.rows.length) await c.query("INSERT INTO adapter_schema (version) VALUES (0)");
      for (; version < MIGRATIONS.length; version++) await c.query(MIGRATIONS[version] as string);
      await c.query("UPDATE adapter_schema SET version = $1", [version]);
    });
  }

  async close(): Promise<void> {
    await this.pool.end();
  }

  async rateTake(key: string, capacity: number, refillPerSec: number): Promise<RateResult> {
    // One atomic statement; the row lock serialises copies hitting the same bucket. SET expressions see the old row.
    const now = Date.now();
    const refilled = "LEAST($2::float8, b.tokens + GREATEST(0, $4::bigint - b.last_ms) / 1000.0 * $3::float8)";
    const r = await this.pool.query<{ tokens: number; granted: boolean }>(
      `INSERT INTO rate_buckets AS b (key, tokens, last_ms, granted) VALUES ($1, $2::float8 - 1, $4, true)
       ON CONFLICT (key) DO UPDATE SET
         tokens = CASE WHEN ${refilled} >= 1 THEN ${refilled} - 1 ELSE ${refilled} END,
         granted = ${refilled} >= 1,
         last_ms = GREATEST(b.last_ms, $4::bigint)
       RETURNING tokens, granted`,
      [key, capacity, refillPerSec, now],
    );
    const row = r.rows[0] as { tokens: number; granted: boolean };
    const tokens = Number(row.tokens);
    return row.granted
      ? { allowed: true, remaining: Math.floor(tokens), retryAfterSec: 0 }
      : { allowed: false, remaining: 0, retryAfterSec: Math.max(1, Math.ceil((1 - tokens) / refillPerSec)) };
  }

  async runPut(run: ReportRun, nowMs: number): Promise<void> {
    await this.pool.query(
      "INSERT INTO report_runs (run_id, tenant_id, data, created_ms, updated_ms) VALUES ($1, $2, $3, $4, $4) ON CONFLICT (run_id) DO UPDATE SET data = EXCLUDED.data, updated_ms = EXCLUDED.updated_ms",
      [run.runId, run.tenantId, JSON.stringify(run), nowMs],
    );
  }

  async runGet(runId: string) {
    const r = await this.pool.query<{ data: string; updated_ms: string }>("SELECT data, updated_ms FROM report_runs WHERE run_id = $1", [runId]);
    const row = r.rows[0];
    return row ? { run: JSON.parse(row.data) as ReportRun, updatedMs: Number(row.updated_ms) } : undefined;
  }

  async eventInsert(ev: MyMarkEvent, fingerprint: string, urls: string[], nowMs: number): Promise<boolean> {
    return this.tx(async (c) => {
      const ins = await c.query(
        "INSERT INTO events (id, tenant_id, type, occurred_at, data, fingerprint, created_ms) VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT (fingerprint) DO NOTHING",
        [ev.id, ev.tenantId, ev.type, ev.occurredAt, JSON.stringify(ev.data), fingerprint, nowMs],
      );
      if (ins.rowCount === 0) return false;
      for (const u of urls) await c.query("INSERT INTO outbox (event_id, subscriber_url, status, next_attempt_ms, updated_ms) VALUES ($1, $2, 'pending', $3, $3)", [ev.id, u, nowMs]);
      return true;
    });
  }

  async eventList(tenantId: string, afterId?: string): Promise<MyMarkEvent[]> {
    const cols = "id, tenant_id, type, occurred_at, data";
    if (afterId) {
      const a = await this.pool.query<{ seq: string }>("SELECT seq FROM events WHERE id = $1 AND tenant_id = $2", [afterId, tenantId]);
      if (a.rows[0]) return (await this.pool.query(`SELECT ${cols} FROM events WHERE tenant_id = $1 AND seq > $2 ORDER BY seq LIMIT 500`, [tenantId, a.rows[0].seq])).rows.map(rowToEvent);
    }
    return (await this.pool.query(`SELECT ${cols} FROM (SELECT seq, ${cols} FROM events WHERE tenant_id = $1 ORDER BY seq DESC LIMIT 500) t ORDER BY seq`, [tenantId])).rows.map(rowToEvent);
  }

  async outboxClaim(owner: string, nowMs: number, leaseMs: number, urls: string[], limit: number): Promise<DueDelivery[]> {
    if (!urls.length) return [];
    // SKIP LOCKED: copies polling at the same moment take disjoint rows instead of waiting on each other.
    const r = await this.pool.query<{ rid: string; url: string; attempts: number; id: string; tenant_id: string; type: string; occurred_at: string; data: string }>(
      `WITH c AS (
         UPDATE outbox o SET lease_owner = $1, lease_until_ms = $2::bigint + $3::bigint
         WHERE o.rid IN (SELECT rid FROM outbox WHERE status = 'pending' AND next_attempt_ms <= $2 AND (lease_until_ms IS NULL OR lease_until_ms < $2)
                         AND subscriber_url = ANY($4::text[]) ORDER BY rid LIMIT $5 FOR UPDATE SKIP LOCKED)
         RETURNING o.rid, o.subscriber_url, o.attempts, o.event_id)
       SELECT c.rid, c.subscriber_url AS url, c.attempts, e.id, e.tenant_id, e.type, e.occurred_at, e.data
       FROM c JOIN events e ON e.id = c.event_id ORDER BY c.rid`,
      [owner, nowMs, leaseMs, urls, limit],
    );
    return r.rows.map((x) => ({ rid: Number(x.rid), url: x.url, attempts: Number(x.attempts), event: rowToEvent(x) }));
  }

  async outboxFinish(rid: number, owner: string, status: OutboxStatus, attempts: number, nextAttemptMs: number, lastError: string | null, nowMs: number): Promise<void> {
    await this.pool.query(
      "UPDATE outbox SET status = $1, attempts = $2, next_attempt_ms = $3, last_error = $4, updated_ms = $5, lease_owner = NULL, lease_until_ms = NULL WHERE rid = $6 AND lease_owner = $7",
      [status, attempts, nextAttemptMs, lastError, nowMs, rid, owner],
    );
  }

  async outboxStats() {
    const out = { pending: 0, delivered: 0, dead: 0 };
    for (const r of (await this.pool.query<{ status: OutboxStatus; n: string }>("SELECT status, COUNT(*) AS n FROM outbox GROUP BY status")).rows) out[r.status] = Number(r.n);
    return out;
  }

  async retryPendingNow(nowMs: number): Promise<number> {
    return (await this.pool.query("UPDATE outbox SET next_attempt_ms = $1 WHERE status = 'pending' AND next_attempt_ms > $1", [nowMs])).rowCount ?? 0;
  }

  async prune(eventCutoffMs: number, runCutoffMs: number, nowMs: number): Promise<void> {
    await this.tx(async (c) => {
      await c.query(
        "DELETE FROM events e WHERE e.created_ms < $1 AND NOT EXISTS (SELECT 1 FROM outbox o WHERE o.event_id = e.id AND o.status IN ('pending', 'dead'))",
        [eventCutoffMs],
      ); // outbox rows go with ON DELETE CASCADE
      await c.query("DELETE FROM report_runs WHERE updated_ms < $1", [runCutoffMs]);
      await c.query("DELETE FROM rate_buckets WHERE last_ms < $1", [nowMs - 3600_000]);
    });
  }

  private async selectDead(q: pg.Pool | pg.PoolClient, f: DeadFilter, opts: { limit?: number; lock?: boolean } = {}): Promise<DeadDelivery[]> {
    const w = deadWhere(f);
    const params: (string | number)[] = [...w.params];
    let sql = `SELECT o.rid, ${DEAD_COLS} FROM outbox o JOIN events e ON e.id = o.event_id WHERE ${dollars(w.sql)} ORDER BY o.rid`;
    if (opts.limit) {
      params.push(opts.limit);
      sql += ` LIMIT $${params.length}`;
    }
    if (opts.lock) sql += " FOR UPDATE OF o";
    return (await q.query<DeadRowDb>(sql, params)).rows.map(rowToDead);
  }

  private async recordAction(c: pg.PoolClient, a: OutboxAction, f: DeadFilter, rows: number, nowMs: number): Promise<void> {
    await c.query("INSERT INTO outbox_actions (at_ms, operator, reason, command, filter, rows) VALUES ($1, $2, $3, $4, $5, $6)", [nowMs, a.operator, a.reason, a.command, JSON.stringify(f), rows]);
  }

  async outboxListDead(f: DeadFilter, limit: number): Promise<DeadDelivery[]> {
    return this.selectDead(this.pool, f, { limit });
  }

  async outboxReplay(f: DeadFilter, a: OutboxAction, dryRun: boolean, nowMs: number): Promise<DeadDelivery[]> {
    checkReplay(f, a);
    return this.tx(async (c) => {
      const rows = await this.selectDead(c, f, { lock: !dryRun });
      if (dryRun || !rows.length) return rows;
      await c.query(
        "UPDATE outbox SET status = 'pending', attempts = 0, next_attempt_ms = $1, replays = replays + 1, lease_owner = NULL, lease_until_ms = NULL, updated_ms = $1 WHERE rid = ANY($2::bigint[]) AND status = 'dead'",
        [nowMs, rows.map((r) => r.rid)],
      );
      await this.recordAction(c, a, f, rows.length, nowMs);
      return rows;
    });
  }

  async outboxPurgeDead(f: DeadFilter, a: OutboxAction, dryRun: boolean, nowMs: number): Promise<DeadDelivery[]> {
    checkReplay(f, a);
    return this.tx(async (c) => {
      const rows = await this.selectDead(c, f, { lock: !dryRun });
      if (dryRun || !rows.length) return rows;
      await c.query("DELETE FROM outbox WHERE rid = ANY($1::bigint[]) AND status = 'dead'", [rows.map((r) => r.rid)]);
      await this.recordAction(c, a, f, rows.length, nowMs);
      return rows;
    });
  }

  async outboxActions(limit: number): Promise<OutboxActionRecord[]> {
    return (await this.pool.query("SELECT at_ms, operator, reason, command, filter, rows FROM outbox_actions ORDER BY id DESC LIMIT $1", [limit])).rows.map(rowToAction);
  }

  async outboxDeadCount(olderThanMs: number): Promise<number> {
    return Number((await this.pool.query<{ n: string }>("SELECT COUNT(*) AS n FROM outbox WHERE status = 'dead' AND updated_ms < $1", [olderThanMs])).rows[0]?.n ?? 0);
  }

  async auditAppend(chain: string, ts: string, entry: AuditEntry): Promise<void> {
    await this.tx(async (c) => {
      await c.query("INSERT INTO audit_heads (chain, seq, hash) VALUES ($1, 0, $2) ON CONFLICT (chain) DO NOTHING", [chain, GENESIS]);
      const h = (await c.query<{ seq: string; hash: string }>("SELECT seq, hash FROM audit_heads WHERE chain = $1 FOR UPDATE", [chain])).rows[0] as { seq: string; hash: string };
      const seq = Number(h.seq) + 1;
      const { text, hash } = chainRecord(h.hash, auditFields(chain, seq, ts, entry));
      await c.query("INSERT INTO audit_log (chain, seq, ts_ms, tenant_id, action, record, hash) VALUES ($1, $2, $3, $4, $5, $6, $7)", [chain, seq, Date.parse(ts), entry.tenantId ?? null, entry.action, text, hash]);
      await c.query("UPDATE audit_heads SET seq = $2, hash = $3 WHERE chain = $1", [chain, seq, hash]);
    });
  }

  async auditHeads(): Promise<AuditHead[]> {
    return (await this.pool.query<{ chain: string; seq: string; hash: string }>("SELECT chain, seq, hash FROM audit_heads WHERE seq > 0 ORDER BY chain")).rows.map((h) => ({ chain: h.chain, seq: Number(h.seq), hash: h.hash }));
  }

  async auditChains(): Promise<string[]> {
    return (await this.pool.query<{ chain: string }>("SELECT DISTINCT chain FROM audit_log ORDER BY chain")).rows.map((r) => r.chain);
  }

  async auditRead(chain: string, afterSeq: number, limit: number): Promise<AuditRow[]> {
    return (await this.pool.query<{ seq: string; record: string; hash: string }>("SELECT seq, record, hash FROM audit_log WHERE chain = $1 AND seq > $2 ORDER BY seq LIMIT $3", [chain, afterSeq, limit])).rows.map((r) => ({ seq: Number(r.seq), record: r.record, hash: r.hash }));
  }
}
