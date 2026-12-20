// Inbound ERPNext webhooks -> verified, de-duplicated MyMark events -> signed delivery to subscribers.
//
// ERPNext signs the raw body: X-Frappe-Webhook-Signature = base64(HMAC-SHA256(webhook_secret, body))
// (verified against a live site in poc/tests/test_webhook.py, checks I1-I3).
// Outbound: X-MyMark-Signature = "v1=" + hex(HMAC-SHA256(subscriber_secret, `${timestamp}.${body}`)),
// X-MyMark-Timestamp = unix seconds, so subscribers can reject stale replays.

import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import http from "node:http";
import https from "node:https";
import { closeSync, existsSync, mkdirSync, openSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";

export function verifyFrappeSignature(rawBody: Buffer, header: string | undefined, secret: string): boolean {
  if (!header || header.length > 200) return false;
  const expected = createHmac("sha256", secret).update(rawBody).digest();
  let given: Buffer;
  try {
    given = Buffer.from(header, "base64");
  } catch {
    return false;
  }
  return given.length === expected.length && timingSafeEqual(given, expected);
}

export function signOutbound(secret: string, timestamp: number, body: string): string {
  return "v1=" + createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex");
}

/** What the provisioning script configures ERPNext to send (webhook_json template). */
export const InboundEventSchema = z.strictObject({
  event: z.enum(["customer.created", "customer.updated", "sales_order.submitted", "sales_order.cancelled", "sales_invoice.submitted"]),
  doctype: z.string().max(140),
  name: z.string().min(1).max(140),
  modified: z.string().max(40),
  mymark_ref: z.string().max(140).optional().nullable(),
});

export interface MyMarkEvent {
  id: string;
  tenantId: string;
  type: string;
  occurredAt: string;
  data: { erpDoctype: string; erpName: string; mymarkRef: string | null };
}

export interface Subscriber {
  url: string;
  secret: string;
  tenants: string[];
}

export interface OutboxOptions {
  /** SQLite file holding events and the delivery outbox (created mode 600). */
  path: string;
  /** How often due deliveries are retried. */
  pollMs: number;
  /** First retry delay; doubles per attempt up to maxBackoffMs. */
  retryBaseMs: number;
  maxBackoffMs: number;
  /** After this many failed attempts a delivery is marked dead (kept for inspection, not retried). */
  maxAttempts: number;
  /** Events (and their dedupe fingerprints) older than this are pruned once no delivery is pending. */
  retentionDays: number;
}

export type DeliveryCallback = (ev: MyMarkEvent, sub: string, ok: boolean, detail: string) => void;

interface EventRow {
  id: string;
  tenant_id: string;
  type: string;
  occurred_at: string;
  data: string;
}

const toEvent = (r: EventRow): MyMarkEvent => ({ id: r.id, tenantId: r.tenant_id, type: r.type, occurredAt: r.occurred_at, data: JSON.parse(r.data) });

/**
 * Durable event store + delivery outbox (gap G6).
 * Every accepted event is written to SQLite, together with one outbox row per subscriber, in one transaction
 * BEFORE any delivery is attempted. Deliveries are retried from the file with exponential backoff, so events
 * survive an offline subscriber and an adapter restart. Delivery is at-least-once: subscribers de-duplicate on
 * X-MyMark-Event-Id, which stays the same across retries. Single adapter process per file (see G1).
 */
export class EventHub {
  private readonly db: DatabaseSync;
  private readonly subscribers: Subscriber[];
  private readonly onDelivery: DeliveryCallback;
  private readonly opts: OutboxOptions;
  private readonly pending = new Set<Promise<void>>();
  private readonly inFlight = new Set<number>();
  private timer: NodeJS.Timeout | undefined;
  private closed = false;
  private lastPrune = 0;

  constructor(subscribers: Subscriber[], onDelivery: DeliveryCallback, opts: OutboxOptions) {
    this.subscribers = subscribers;
    this.onDelivery = onDelivery;
    this.opts = opts;
    mkdirSync(path.dirname(opts.path), { recursive: true, mode: 0o700 });
    if (!existsSync(opts.path)) closeSync(openSync(opts.path, "a", 0o600));
    this.db = new DatabaseSync(opts.path);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      PRAGMA busy_timeout = 5000;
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
    `);
    // Deliveries left pending by a previous run (crash, restart, subscriber down) are picked up by the poll loop.
    this.timer = setInterval(() => this.poll(), opts.pollMs);
    this.timer.unref();
    queueMicrotask(() => this.poll());
  }

  /** Accept a verified inbound event. Returns null when it is a duplicate delivery (also across restarts). */
  accept(tenantId: string, rawBody: Buffer, parsed: z.infer<typeof InboundEventSchema>): MyMarkEvent | null {
    const fp = tenantId + ":" + createHash("sha256").update(rawBody).digest("hex");
    const ev: MyMarkEvent = {
      id: randomUUID(),
      tenantId,
      type: `erp.${parsed.event}`,
      occurredAt: new Date().toISOString(),
      data: { erpDoctype: parsed.doctype, erpName: parsed.name, mymarkRef: parsed.mymark_ref || null },
    };
    const now = Date.now();
    const subs = this.subscribers.filter((s) => s.tenants.includes(tenantId));
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const ins = this.db
        .prepare("INSERT INTO events (id, tenant_id, type, occurred_at, data, fingerprint, created_ms) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT (fingerprint) DO NOTHING")
        .run(ev.id, ev.tenantId, ev.type, ev.occurredAt, JSON.stringify(ev.data), fp, now);
      if (ins.changes === 0) {
        this.db.exec("ROLLBACK");
        return null;
      }
      const ob = this.db.prepare("INSERT INTO outbox (event_id, subscriber_url, status, next_attempt_ms, updated_ms) VALUES (?, ?, 'pending', ?, ?)");
      for (const s of subs) ob.run(ev.id, s.url, now, now);
      this.db.exec("COMMIT");
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
    this.poll(); // first attempt right away; the event is already safe on disk
    return ev;
  }

  /** Pull API: events for ONE tenant only, oldest first; at most 500. */
  list(tenantId: string, afterId?: string): MyMarkEvent[] {
    const after = afterId ? (this.db.prepare("SELECT seq FROM events WHERE id = ? AND tenant_id = ?").get(afterId, tenantId) as { seq: number } | undefined) : undefined;
    const rows = after
      ? this.db.prepare("SELECT id, tenant_id, type, occurred_at, data FROM events WHERE tenant_id = ? AND seq > ? ORDER BY seq LIMIT 500").all(tenantId, after.seq)
      : this.db.prepare("SELECT * FROM (SELECT seq, id, tenant_id, type, occurred_at, data FROM events WHERE tenant_id = ? ORDER BY seq DESC LIMIT 500) ORDER BY seq").all(tenantId);
    return (rows as unknown as EventRow[]).map(toEvent);
  }

  /** Delivery counts by status (operations and tests). */
  stats(): Record<"pending" | "delivered" | "dead", number> {
    const out = { pending: 0, delivered: 0, dead: 0 };
    for (const r of this.db.prepare("SELECT status, COUNT(*) AS n FROM outbox GROUP BY status").all() as { status: keyof typeof out; n: number }[]) out[r.status] = r.n;
    return out;
  }

  /** Wait for in-flight deliveries (used by tests and graceful shutdown). */
  async drain(): Promise<void> {
    while (this.pending.size) await Promise.allSettled([...this.pending]);
  }

  /** Stop retrying, wait for in-flight attempts and close the file. Pending rows stay for the next start. */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.timer);
    await this.drain();
    this.db.close();
  }

  private poll(): void {
    if (this.closed) return;
    const now = Date.now();
    const due = this.db
      .prepare("SELECT o.rowid AS rid, o.subscriber_url AS url, o.attempts AS attempts, e.id, e.tenant_id, e.type, e.occurred_at, e.data FROM outbox o JOIN events e ON e.id = o.event_id WHERE o.status = 'pending' AND o.next_attempt_ms <= ? ORDER BY o.rowid LIMIT 100")
      .all(now) as unknown as (EventRow & { rid: number; url: string; attempts: number })[];
    for (const r of due) {
      if (this.inFlight.has(r.rid)) continue;
      const sub = this.subscribers.find((s) => s.url === r.url);
      if (!sub) continue; // subscriber removed from config: leave the row as it is
      this.inFlight.add(r.rid);
      const p = this.attempt(r.rid, r.attempts, toEvent(r), sub).finally(() => this.inFlight.delete(r.rid));
      this.pending.add(p);
      p.finally(() => this.pending.delete(p));
    }
    if (now - this.lastPrune > 3600_000) this.prune(now);
  }

  private prune(now: number): void {
    this.lastPrune = now;
    const cutoff = now - this.opts.retentionDays * 86400_000;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const old = "SELECT id FROM events WHERE created_ms < ? AND NOT EXISTS (SELECT 1 FROM outbox o WHERE o.event_id = events.id AND o.status = 'pending')";
      this.db.prepare(`DELETE FROM outbox WHERE event_id IN (${old})`).run(cutoff);
      this.db.prepare(`DELETE FROM events WHERE id IN (${old})`).run(cutoff);
      this.db.exec("COMMIT");
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }

  private async attempt(rid: number, prevAttempts: number, ev: MyMarkEvent, sub: Subscriber): Promise<void> {
    const body = JSON.stringify(ev);
    const ts = Math.floor(Date.now() / 1000);
    const attempts = prevAttempts + 1;
    let status = 0;
    let detail: string;
    try {
      status = await post(sub.url, body, { "X-MyMark-Timestamp": String(ts), "X-MyMark-Signature": signOutbound(sub.secret, ts, body), "X-MyMark-Event-Id": ev.id });
      detail = `HTTP ${status}`;
    } catch (e) {
      detail = (e as Error).message;
    }
    const now = Date.now();
    const ok = status >= 200 && status < 300;
    const rejected = status >= 400 && status < 500 && status !== 429; // subscriber refused it; retrying will not help
    const upd = this.db.prepare("UPDATE outbox SET status = ?, attempts = ?, next_attempt_ms = ?, last_error = ?, updated_ms = ? WHERE rowid = ?");
    if (ok) {
      upd.run("delivered", attempts, now, null, now, rid);
      this.onDelivery(ev, sub.url, true, `${detail} (attempt ${attempts})`);
    } else if (rejected || attempts >= this.opts.maxAttempts) {
      upd.run("dead", attempts, now, detail, now, rid);
      this.onDelivery(ev, sub.url, false, `${detail} (attempt ${attempts}, gave up${rejected ? ": rejected by subscriber" : ""})`);
    } else {
      const delay = Math.min(this.opts.retryBaseMs * 2 ** (attempts - 1), this.opts.maxBackoffMs);
      upd.run("pending", attempts, now + delay, detail, now, rid);
      this.onDelivery(ev, sub.url, false, `${detail} (attempt ${attempts}, retry in ${delay} ms)`);
    }
  }
}

function post(url: string, body: string, headers: Record<string, string>): Promise<number> {
  const u = new URL(url);
  const lib = u.protocol === "https:" ? https : http;
  return new Promise((resolve, reject) => {
    const req = lib.request(
      u,
      { method: "POST", timeout: 5000, headers: { "Content-Type": "application/json", "Content-Length": String(Buffer.byteLength(body)), ...headers } },
      (res) => {
        res.resume();
        res.on("end", () => resolve(res.statusCode ?? 0));
      },
    );
    req.on("timeout", () => req.destroy(new Error("subscriber timeout")));
    req.on("error", reject);
    req.end(body);
  });
}
