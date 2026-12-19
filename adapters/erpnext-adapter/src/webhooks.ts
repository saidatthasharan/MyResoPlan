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

/** Bounded set of recently seen delivery fingerprints (ERPNext retries and duplicate fires). */
class SeenSet {
  private readonly items = new Map<string, number>();
  private readonly max: number;
  private readonly ttlMs: number;
  constructor(max = 50000, ttlMs = 24 * 3600 * 1000) {
    this.max = max;
    this.ttlMs = ttlMs;
  }
  /** True if the key was new (and is now recorded). */
  add(key: string): boolean {
    const now = Date.now();
    const at = this.items.get(key);
    if (at !== undefined && now - at < this.ttlMs) return false;
    if (this.items.size >= this.max) {
      const first = this.items.keys().next().value;
      if (first !== undefined) this.items.delete(first);
    }
    this.items.set(key, now);
    return true;
  }
}

export interface Subscriber {
  url: string;
  secret: string;
  tenants: string[];
}

export class EventHub {
  private readonly seen = new SeenSet();
  private readonly recent = new Map<string, MyMarkEvent[]>();
  private readonly subscribers: Subscriber[];
  private readonly onDelivery: (ev: MyMarkEvent, sub: string, ok: boolean, detail: string) => void;
  private readonly pending = new Set<Promise<void>>();

  constructor(subscribers: Subscriber[], onDelivery: (ev: MyMarkEvent, sub: string, ok: boolean, detail: string) => void) {
    this.subscribers = subscribers;
    this.onDelivery = onDelivery;
  }

  /** Accept a verified inbound event. Returns null when it is a duplicate delivery. */
  accept(tenantId: string, rawBody: Buffer, parsed: z.infer<typeof InboundEventSchema>): MyMarkEvent | null {
    const fp = tenantId + ":" + createHash("sha256").update(rawBody).digest("hex");
    if (!this.seen.add(fp)) return null;
    const ev: MyMarkEvent = {
      id: randomUUID(),
      tenantId,
      type: `erp.${parsed.event}`,
      occurredAt: new Date().toISOString(),
      data: { erpDoctype: parsed.doctype, erpName: parsed.name, mymarkRef: parsed.mymark_ref || null },
    };
    const list = this.recent.get(tenantId) ?? [];
    list.push(ev);
    if (list.length > 500) list.shift();
    this.recent.set(tenantId, list);
    for (const s of this.subscribers) if (s.tenants.includes(tenantId)) this.track(this.deliver(ev, s));
    return ev;
  }

  /** Pull API: events for ONE tenant only. */
  list(tenantId: string, afterId?: string): MyMarkEvent[] {
    const list = this.recent.get(tenantId) ?? [];
    if (!afterId) return [...list];
    const i = list.findIndex((e) => e.id === afterId);
    return i === -1 ? [...list] : list.slice(i + 1);
  }

  private track(p: Promise<void>) {
    this.pending.add(p);
    p.finally(() => this.pending.delete(p));
  }

  /** Wait for in-flight deliveries (used by tests and graceful shutdown). */
  async drain(): Promise<void> {
    await Promise.allSettled([...this.pending]);
  }

  private async deliver(ev: MyMarkEvent, sub: Subscriber): Promise<void> {
    const body = JSON.stringify(ev);
    const delays = [0, 500, 2000];
    let last = "";
    for (const d of delays) {
      if (d) await new Promise((r) => setTimeout(r, d));
      const ts = Math.floor(Date.now() / 1000);
      try {
        const status = await post(sub.url, body, { "X-MyMark-Timestamp": String(ts), "X-MyMark-Signature": signOutbound(sub.secret, ts, body), "X-MyMark-Event-Id": ev.id });
        if (status >= 200 && status < 300) {
          this.onDelivery(ev, sub.url, true, `HTTP ${status}`);
          return;
        }
        last = `HTTP ${status}`;
        if (status >= 400 && status < 500 && status !== 429) break; // subscriber rejected it; retrying will not help
      } catch (e) {
        last = (e as Error).message;
      }
    }
    this.onDelivery(ev, sub.url, false, last);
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
