// Inbound ERPNext webhooks -> verified, de-duplicated MyMark events -> signed delivery to subscribers.
//
// ERPNext signs the raw body: X-Frappe-Webhook-Signature = base64(HMAC-SHA256(webhook_secret, body))
// (verified against a live site in poc/tests/test_webhook.py, checks I1-I3).
// Outbound: X-MyMark-Signature = "v1=" + hex(HMAC-SHA256(subscriber_secret, `${timestamp}.${body}`)),
// X-MyMark-Timestamp = unix seconds, so subscribers can reject stale replays.

import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import http from "node:http";
import https from "node:https";
import { z } from "zod";
import type { AdapterStore, DueDelivery } from "./store.ts";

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
  event: z.enum(["supplier.created", "supplier.updated", "purchase_order.submitted", "purchase_order.cancelled", "customer.created", "customer.updated", "sales_order.submitted", "sales_order.cancelled", "sales_invoice.submitted"]),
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
  /** How often due deliveries are retried. */
  pollMs: number;
  /** First retry delay; doubles per attempt up to maxBackoffMs. */
  retryBaseMs: number;
  maxBackoffMs: number;
  /** After this many failed attempts a delivery is marked dead (kept for inspection, not retried). */
  maxAttempts: number;
  /** Events (and their dedupe fingerprints) older than this are pruned once no delivery is pending. */
  retentionDays: number;
  /** Identifies this adapter copy in outbox leases. */
  instanceId: string;
}

export type DeliveryCallback = (ev: MyMarkEvent, sub: string, ok: boolean, detail: string) => void;

/** A claimed delivery stays leased this long; longer than the 5 s HTTP timeout, so it cannot expire mid-attempt. */
const LEASE_MS = 60_000;

/**
 * Durable event store + delivery outbox (gaps G6 and G1).
 * Every accepted event is written to the store, together with one outbox row per subscriber, in one transaction
 * BEFORE any delivery is attempted. Deliveries are retried from the store with exponential backoff, so events
 * survive an offline subscriber and an adapter restart. With the Postgres store several adapter copies share the
 * outbox: each due row is leased by one copy at a time, and the dedupe fingerprint is shared, so an ERPNext retry
 * landing on another copy is still recognised. Delivery is at-least-once: subscribers de-duplicate on
 * X-MyMark-Event-Id, which stays the same across retries and copies.
 */
export class EventHub {
  private readonly store: AdapterStore;
  private readonly subscribers: Subscriber[];
  private readonly onDelivery: DeliveryCallback;
  private readonly opts: OutboxOptions;
  private readonly pending = new Set<Promise<void>>();
  private timer: NodeJS.Timeout | undefined;
  private closed = false;
  private polling = false;
  private pollAgain = false;
  private lastPrune = 0;

  constructor(store: AdapterStore, subscribers: Subscriber[], onDelivery: DeliveryCallback, opts: OutboxOptions) {
    this.store = store;
    this.subscribers = subscribers;
    this.onDelivery = onDelivery;
    this.opts = opts;
    // Deliveries left pending by a previous run (crash, restart, subscriber down), or by another copy, are
    // picked up by the poll loop.
    this.timer = setInterval(() => this.poll(), opts.pollMs);
    this.timer.unref();
    queueMicrotask(() => this.poll());
  }

  /** Accept a verified inbound event. Returns null when it is a duplicate delivery (also across restarts and copies). */
  async accept(tenantId: string, rawBody: Buffer, parsed: z.infer<typeof InboundEventSchema>): Promise<MyMarkEvent | null> {
    const fp = tenantId + ":" + createHash("sha256").update(rawBody).digest("hex");
    const ev: MyMarkEvent = {
      id: randomUUID(),
      tenantId,
      type: `erp.${parsed.event}`,
      occurredAt: new Date().toISOString(),
      data: { erpDoctype: parsed.doctype, erpName: parsed.name, mymarkRef: parsed.mymark_ref || null },
    };
    const urls = this.subscribers.filter((s) => s.tenants.includes(tenantId)).map((s) => s.url);
    if (!(await this.store.eventInsert(ev, fp, urls, Date.now()))) return null;
    this.poll(); // first attempt right away; the event is already safe in the store
    return ev;
  }

  /** Pull API: events for ONE tenant only, oldest first; at most 500. */
  list(tenantId: string, afterId?: string): Promise<MyMarkEvent[]> {
    return this.store.eventList(tenantId, afterId);
  }

  /** Delivery counts by status (operations and tests). */
  stats(): Promise<Record<"pending" | "delivered" | "dead", number>> {
    return this.store.outboxStats();
  }

  /** Operator action after a long outage: retry every pending delivery now instead of waiting for its backoff. */
  async retryPendingNow(): Promise<number> {
    const n = await this.store.retryPendingNow(Date.now());
    this.poll();
    return n;
  }

  /** Wait for in-flight work (used by tests and graceful shutdown). */
  async drain(): Promise<void> {
    while (this.pending.size) await Promise.allSettled([...this.pending]);
  }

  /** Stop retrying and wait for in-flight attempts. Pending rows stay in the store for the next start or another copy. */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.timer);
    await this.drain();
  }

  private track(p: Promise<void>) {
    this.pending.add(p);
    p.finally(() => this.pending.delete(p));
  }

  private poll(): void {
    if (this.closed) return;
    if (this.polling) {
      this.pollAgain = true;
      return;
    }
    this.polling = true;
    this.track(
      this.pollOnce()
        .catch(() => {}) // store briefly unavailable: the next tick retries
        .finally(() => {
          this.polling = false;
          if (this.pollAgain) {
            this.pollAgain = false;
            this.poll();
          }
        }),
    );
  }

  private async pollOnce(): Promise<void> {
    const now = Date.now();
    const due = await this.store.outboxClaim(this.opts.instanceId, now, LEASE_MS, this.subscribers.map((s) => s.url), 100);
    for (const d of due) {
      const sub = this.subscribers.find((s) => s.url === d.url) as Subscriber;
      this.track(this.attempt(d, sub).catch(() => {}));
    }
    if (now - this.lastPrune > 3600_000) {
      this.lastPrune = now;
      await this.store.prune(now - this.opts.retentionDays * 86400_000, now - 86400_000, now);
    }
  }

  private async attempt(d: DueDelivery, sub: Subscriber): Promise<void> {
    const ev = d.event;
    const body = JSON.stringify(ev);
    const ts = Math.floor(Date.now() / 1000);
    const attempts = d.attempts + 1;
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
    const me = this.opts.instanceId;
    if (ok) {
      await this.store.outboxFinish(d.rid, me, "delivered", attempts, now, null, now);
      this.onDelivery(ev, sub.url, true, `${detail} (attempt ${attempts})`);
    } else if (rejected || attempts >= this.opts.maxAttempts) {
      await this.store.outboxFinish(d.rid, me, "dead", attempts, now, detail, now);
      this.onDelivery(ev, sub.url, false, `${detail} (attempt ${attempts}, gave up${rejected ? ": rejected by subscriber" : ""})`);
    } else {
      const delay = Math.min(this.opts.retryBaseMs * 2 ** (attempts - 1), this.opts.maxBackoffMs);
      await this.store.outboxFinish(d.rid, me, "pending", attempts, now + delay, detail, now);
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
