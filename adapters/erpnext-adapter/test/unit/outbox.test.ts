// G6 durable outbox: real HTTP subscriber that can be taken offline, real SQLite file reopened to simulate restarts.
// No ERPNext needed; the live path (ERPNext -> adapter -> subscriber) is covered by integration T12 and T18.

import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtempSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createHmac } from "node:crypto";
import type { AddressInfo } from "node:net";
import { EventHub, type OutboxOptions } from "../../src/webhooks.ts";

const SECRET = "unit-test-subscriber-secret";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function until(fn: () => boolean, timeoutMs = 5000): Promise<boolean> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (fn()) return true;
    await sleep(25);
  }
  return fn();
}

/** Subscriber whose port stays fixed while it is stopped and started again. */
async function subscriber(reply = 204) {
  const got: { id: string; body: string; sigOk: boolean }[] = [];
  let server: http.Server | undefined;
  let port = 0;
  const start = async () => {
    server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const body = Buffer.concat(chunks).toString("utf8");
        const ts = String(req.headers["x-mymark-timestamp"]);
        const sigOk = req.headers["x-mymark-signature"] === "v1=" + createHmac("sha256", SECRET).update(`${ts}.${body}`).digest("hex");
        got.push({ id: String(req.headers["x-mymark-event-id"]), body, sigOk });
        res.writeHead(reply).end();
      });
    });
    await new Promise<void>((r) => server!.listen(port, "127.0.0.1", r));
    port = (server.address() as AddressInfo).port;
  };
  const stop = () => new Promise<void>((r) => (server ? server.close(() => r()) : r()));
  await start();
  return { got, start, stop, url: () => `http://127.0.0.1:${port}/events` };
}

const opts = (dir: string, extra: Partial<OutboxOptions> = {}): OutboxOptions => ({ path: path.join(dir, "outbox.sqlite"), pollMs: 50, retryBaseMs: 50, maxBackoffMs: 200, maxAttempts: 50, retentionDays: 7, ...extra });
const inbound = (name: string) => ({ event: "customer.created" as const, doctype: "Customer", name, modified: "2026-12-20 10:00:00", mymark_ref: null });
const body = (name: string) => Buffer.from(JSON.stringify(inbound(name)));

test("O1 subscriber offline: event is stored, retried, and delivered once the subscriber is back", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "outbox-"));
  const sub = await subscriber();
  await sub.stop(); // receiver down before the event arrives
  const log: string[] = [];
  const hub = new EventHub([{ url: sub.url(), secret: SECRET, tenants: ["tenant-a"] }], (_e, _s, ok, d) => log.push(`${ok}:${d}`), opts(dir));
  const ev = hub.accept("tenant-a", body("CUST-O1"), inbound("CUST-O1"));
  assert.ok(ev);
  assert.ok(await until(() => log.filter((l) => l.startsWith("false")).length >= 2), "failed attempts are recorded while the receiver is down");
  assert.equal(hub.stats().pending, 1);
  assert.equal(sub.got.length, 0);
  await sub.start();
  assert.ok(await until(() => hub.stats().delivered === 1), "delivered after the receiver came back");
  assert.equal(sub.got.length, 1);
  assert.equal(sub.got[0]!.id, ev!.id);
  assert.equal(sub.got[0]!.sigOk, true);
  assert.match(log.at(-1)!, /^true:HTTP 204 \(attempt \d+\)$/);
  await hub.close();
  await sub.stop();
});

test("O2 adapter restart: pending deliveries in the file are sent by the next process; dedupe survives the restart", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "outbox-"));
  const sub = await subscriber();
  await sub.stop();
  const cfgSub = () => [{ url: sub.url(), secret: SECRET, tenants: ["tenant-a"] }];
  const hub1 = new EventHub(cfgSub(), () => {}, opts(dir, { retryBaseMs: 60000, maxBackoffMs: 60000 }));
  const ev = hub1.accept("tenant-a", body("CUST-O2"), inbound("CUST-O2"));
  assert.ok(ev);
  assert.ok(await until(() => hub1.stats().pending === 1 && hub1["inFlight"].size === 0));
  await hub1.close(); // "adapter stops" with the delivery still pending
  assert.equal((statSync(path.join(dir, "outbox.sqlite")).mode & 0o777).toString(8), "600", "outbox file is private");

  await sub.start();
  const hub2 = new EventHub(cfgSub(), () => {}, opts(dir, { retryBaseMs: 60000, maxBackoffMs: 60000 }));
  // The row is not due yet (60 s backoff). Make it due as an operator would after a long outage, and check the
  // new process picks it up from the file.
  hub2["db"].exec("UPDATE outbox SET next_attempt_ms = 0");
  assert.ok(await until(() => hub2.stats().delivered === 1), "the restarted hub delivered the stored event");
  assert.equal(sub.got.length, 1);
  assert.equal(sub.got[0]!.id, ev!.id, "same event id after restart, so the subscriber can de-duplicate");
  assert.equal(hub2.accept("tenant-a", body("CUST-O2"), inbound("CUST-O2")), null, "the same ERPNext delivery is still a duplicate after restart");
  assert.deepEqual(hub2.list("tenant-a").map((e) => e.id), [ev!.id], "pull API reads from the file after restart");
  await hub2.close();
  await sub.stop();
});

test("O3 restart with a due row: delivered without any operator action", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "outbox-"));
  const sub = await subscriber();
  await sub.stop();
  const s = () => [{ url: sub.url(), secret: SECRET, tenants: ["tenant-a"] }];
  const hub1 = new EventHub(s(), () => {}, opts(dir));
  hub1.accept("tenant-a", body("CUST-O3"), inbound("CUST-O3"));
  assert.ok(await until(() => hub1.stats().pending === 1));
  await hub1.close();
  await sub.start();
  const hub2 = new EventHub(s(), () => {}, opts(dir));
  assert.ok(await until(() => hub2.stats().delivered === 1));
  assert.equal(sub.got.length, 1);
  await hub2.close();
  await sub.stop();
});

test("O4 a 4xx rejection is marked dead at once; repeated failures stop at maxAttempts", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "outbox-"));
  const rejecting = await subscriber(400);
  const down = await subscriber();
  await down.stop();
  const log: string[] = [];
  const hub = new EventHub(
    [
      { url: rejecting.url(), secret: SECRET, tenants: ["tenant-a"] },
      { url: down.url(), secret: SECRET, tenants: ["tenant-a"] },
    ],
    (_e, s, ok, d) => log.push(`${s}|${ok}|${d}`),
    opts(dir, { maxAttempts: 3 }),
  );
  hub.accept("tenant-a", body("CUST-O4"), inbound("CUST-O4"));
  assert.ok(await until(() => hub.stats().dead === 2));
  assert.equal(rejecting.got.length, 1, "a rejected delivery is not retried");
  assert.ok(log.some((l) => l.startsWith(rejecting.url()) && l.includes("HTTP 400 (attempt 1, gave up: rejected by subscriber)")));
  assert.ok(log.some((l) => l.startsWith(down.url()) && l.includes("(attempt 3, gave up)")));
  assert.equal(log.filter((l) => l.startsWith(down.url())).length, 3);
  await hub.close();
  await rejecting.stop();
});

test("O5 tenant scoping: events go only to subscribers of that tenant and list() never mixes tenants", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "outbox-"));
  const subA = await subscriber();
  const hub = new EventHub([{ url: subA.url(), secret: SECRET, tenants: ["tenant-a"] }], () => {}, opts(dir));
  const a1 = hub.accept("tenant-a", body("CUST-A1"), inbound("CUST-A1"))!;
  const b1 = hub.accept("tenant-b", body("CUST-A1"), inbound("CUST-A1"))!; // same body, other tenant: not a duplicate
  const a2 = hub.accept("tenant-a", body("CUST-A2"), inbound("CUST-A2"))!;
  assert.ok(b1);
  assert.ok(await until(() => hub.stats().delivered === 2));
  await hub.drain();
  assert.deepEqual(subA.got.map((g) => g.id).sort(), [a1.id, a2.id].sort());
  assert.deepEqual(hub.list("tenant-a").map((e) => e.id), [a1.id, a2.id]);
  assert.deepEqual(hub.list("tenant-a", a1.id).map((e) => e.id), [a2.id]);
  assert.deepEqual(hub.list("tenant-b").map((e) => e.id), [b1.id]);
  assert.deepEqual(hub.list("tenant-b", a1.id).map((e) => e.id), [b1.id], "another tenant's cursor does not narrow the list");
  await hub.close();
  await subA.stop();
});
