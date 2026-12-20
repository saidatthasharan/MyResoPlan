// G6/G1 durable outbox: real HTTP subscriber that can be taken offline; the store (SQLite file or Postgres schema)
// is reopened to simulate restarts and opened twice to simulate two adapter copies.
// No ERPNext needed; the live path (ERPNext -> adapter -> subscriber) is covered by integration T12 and T18.

import { after, test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { statSync } from "node:fs";
import { createHmac } from "node:crypto";
import type { AddressInfo } from "node:net";
import { EventHub, type OutboxOptions } from "../../src/webhooks.ts";
import { openStore, type AdapterStore, type StoreConfig } from "../../src/store.ts";
import { BACKENDS, dropTestSchemas } from "../helpers/stores.ts";

after(dropTestSchemas);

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
  let status = reply;
  const start = async () => {
    server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const body = Buffer.concat(chunks).toString("utf8");
        const ts = String(req.headers["x-mymark-timestamp"]);
        const sigOk = req.headers["x-mymark-signature"] === "v1=" + createHmac("sha256", SECRET).update(`${ts}.${body}`).digest("hex");
        got.push({ id: String(req.headers["x-mymark-event-id"]), body, sigOk });
        res.writeHead(status).end();
      });
    });
    await new Promise<void>((r) => server!.listen(port, "127.0.0.1", r));
    port = (server.address() as AddressInfo).port;
  };
  const stop = () => new Promise<void>((r) => (server ? server.close(() => r()) : r()));
  await start();
  return { got, start, stop, url: () => `http://127.0.0.1:${port}/events`, setReply: (n: number) => (status = n) };
}

const opts = (extra: Partial<OutboxOptions> = {}): OutboxOptions => ({ pollMs: 50, retryBaseMs: 50, maxBackoffMs: 200, maxAttempts: 50, retentionDays: 7, instanceId: "copy-1", ...extra });
const inbound = (name: string) => ({ event: "customer.created" as const, doctype: "Customer", name, modified: "2026-12-20 10:00:00", mymark_ref: null });
const body = (name: string) => Buffer.from(JSON.stringify(inbound(name)));

for (const b of BACKENDS) {
  const t = (name: string, fn: () => Promise<void>) => test(`[${b.name}] ${name}`, { skip: b.skip }, fn);
  const open: AdapterStore[] = [];
  const store = async (loc: StoreConfig) => {
    const s = await openStore(loc);
    open.push(s);
    return s;
  };
  const closeAll = async (...hubs: EventHub[]) => {
    for (const h of hubs) await h.close();
    for (const s of open.splice(0)) await s.close();
  };

  t("O1 subscriber offline: event is stored, retried, and delivered once the subscriber is back", async () => {
    const loc = await b.location();
    const sub = await subscriber();
    await sub.stop(); // receiver down before the event arrives
    const log: string[] = [];
    const hub = new EventHub(await store(loc), [{ url: sub.url(), secret: SECRET, tenants: ["tenant-a"] }], (_e, _s, ok, d) => log.push(`${ok}:${d}`), opts());
    const ev = await hub.accept("tenant-a", body("CUST-O1"), inbound("CUST-O1"));
    assert.ok(ev);
    assert.ok(await until(() => log.filter((l) => l.startsWith("false")).length >= 2), "failed attempts are recorded while the receiver is down");
    assert.equal((await hub.stats()).pending, 1);
    assert.equal(sub.got.length, 0);
    await sub.start();
    assert.ok(await until(() => log.some((l) => l.startsWith("true"))), "delivered after the receiver came back");
    await hub.drain();
    assert.equal((await hub.stats()).delivered, 1);
    assert.equal(sub.got.length, 1);
    assert.equal(sub.got[0]!.id, ev!.id);
    assert.equal(sub.got[0]!.sigOk, true);
    assert.match(log.at(-1)!, /^true:HTTP 204 \(attempt \d+\)$/);
    await closeAll(hub);
    await sub.stop();
  });

  t("O2 adapter restart: a pending delivery is sent by the next process; dedupe and the feed survive the restart", async () => {
    const loc = await b.location();
    const sub = await subscriber();
    await sub.stop();
    const subs = () => [{ url: sub.url(), secret: SECRET, tenants: ["tenant-a"] }];
    const slow = opts({ retryBaseMs: 60000, maxBackoffMs: 60000 });
    const log1: boolean[] = [];
    const hub1 = new EventHub(await store(loc), subs(), (_e, _s, ok) => log1.push(ok), slow);
    const ev = await hub1.accept("tenant-a", body("CUST-O2"), inbound("CUST-O2"));
    assert.ok(ev);
    assert.ok(await until(() => log1.length === 1), "one failed attempt");
    await closeAll(hub1); // "adapter stops" with the delivery still pending (next try in 60 s)
    if (loc.kind === "sqlite") assert.equal((statSync(loc.path).mode & 0o777).toString(8), "600", "the SQLite file is private");

    await sub.start();
    const hub2 = new EventHub(await store(loc), subs(), () => {}, { ...slow, instanceId: "copy-2" });
    assert.equal(await hub2.retryPendingNow(), 1, "operator retry after a long outage");
    assert.ok(await until(() => sub.got.length === 1), "the restarted hub delivered the stored event");
    await hub2.drain();
    assert.equal(sub.got[0]!.id, ev!.id, "same event id after restart, so the subscriber can de-duplicate");
    assert.equal(await hub2.accept("tenant-a", body("CUST-O2"), inbound("CUST-O2")), null, "the same ERPNext delivery is still a duplicate after restart");
    assert.deepEqual((await hub2.list("tenant-a")).map((e) => e.id), [ev!.id], "pull feed reads from the store after restart");
    await closeAll(hub2);
    await sub.stop();
  });

  t("O3 restart with a due row: delivered without any operator action", async () => {
    const loc = await b.location();
    const sub = await subscriber();
    await sub.stop();
    const subs = () => [{ url: sub.url(), secret: SECRET, tenants: ["tenant-a"] }];
    const hub1 = new EventHub(await store(loc), subs(), () => {}, opts());
    await hub1.accept("tenant-a", body("CUST-O3"), inbound("CUST-O3"));
    await sleep(150); // first attempt fails while the receiver is down
    await closeAll(hub1);
    await sub.start();
    const hub2 = new EventHub(await store(loc), subs(), () => {}, opts({ instanceId: "copy-2" }));
    assert.ok(await until(() => sub.got.length === 1));
    await hub2.drain();
    assert.equal((await hub2.stats()).delivered, 1);
    await closeAll(hub2);
    await sub.stop();
  });

  t("O4 a 4xx rejection is marked dead at once; repeated failures stop at maxAttempts", async () => {
    const loc = await b.location();
    const rejecting = await subscriber(400);
    const down = await subscriber();
    await down.stop();
    const log: string[] = [];
    const hub = new EventHub(
      await store(loc),
      [
        { url: rejecting.url(), secret: SECRET, tenants: ["tenant-a"] },
        { url: down.url(), secret: SECRET, tenants: ["tenant-a"] },
      ],
      (_e, s, ok, d) => log.push(`${s}|${ok}|${d}`),
      opts({ maxAttempts: 3 }),
    );
    await hub.accept("tenant-a", body("CUST-O4"), inbound("CUST-O4"));
    assert.ok(await until(() => log.filter((l) => l.includes("gave up")).length === 2));
    await hub.drain();
    assert.equal((await hub.stats()).dead, 2);
    assert.equal(rejecting.got.length, 1, "a rejected delivery is not retried");
    assert.ok(log.some((l) => l.startsWith(rejecting.url()) && l.includes("HTTP 400 (attempt 1, gave up: rejected by subscriber)")));
    assert.ok(log.some((l) => l.startsWith(down.url()) && l.includes("(attempt 3, gave up)")));
    assert.equal(log.filter((l) => l.startsWith(down.url())).length, 3);
    await closeAll(hub);
    await rejecting.stop();
  });

  t("O7 dead event replay: refused by the subscriber, replayed by an operator, delivered once with the same event ID", async () => {
    const loc = await b.location();
    const sub = await subscriber(400); // MyCuRe bug: it refuses the event
    const log: string[] = [];
    const s = await store(loc);
    const hub = new EventHub(s, [{ url: sub.url(), secret: SECRET, tenants: ["tenant-a"] }], (_e, _s, ok, d) => log.push(`${ok}:${d}`), opts());
    const ev = (await hub.accept("tenant-a", body("CUST-O7"), inbound("CUST-O7")))!;
    assert.ok(await until(() => log.some((l) => l.includes("gave up"))));
    await hub.drain();
    assert.equal((await hub.stats()).dead, 1);
    await sleep(200);
    assert.equal(sub.got.length, 1, "a dead delivery is not retried on its own");
    sub.setReply(204); // MyCuRe fixed
    const replayed = await s.outboxReplay({ eventIds: [ev.id] }, { operator: "ops-test", reason: "MyCuRe fix deployed", command: "replay" }, false, Date.now());
    assert.equal(replayed.length, 1);
    assert.ok(await until(() => sub.got.length === 2), "the running hub sends the replayed delivery");
    await hub.drain();
    await sleep(200);
    assert.equal(sub.got.length, 2, "delivered once after the replay");
    assert.equal(sub.got[1]!.id, ev.id, "same event ID, so MyCuRe can de-duplicate");
    assert.equal(sub.got[1]!.sigOk, true);
    assert.deepEqual(await hub.stats(), { pending: 0, delivered: 1, dead: 0 });
    assert.match(log.at(-1)!, /^true:HTTP 204 \(attempt 1\)$/, "attempt count restarted at 1");
    await closeAll(hub);
    await sub.stop();
  });

  t("O5 tenant scoping: events go only to subscribers of that tenant and list() never mixes tenants", async () => {
    const loc = await b.location();
    const subA = await subscriber();
    const hub = new EventHub(await store(loc), [{ url: subA.url(), secret: SECRET, tenants: ["tenant-a"] }], () => {}, opts());
    const a1 = (await hub.accept("tenant-a", body("CUST-A1"), inbound("CUST-A1")))!;
    const b1 = (await hub.accept("tenant-b", body("CUST-A1"), inbound("CUST-A1")))!; // same body, other tenant: not a duplicate
    const a2 = (await hub.accept("tenant-a", body("CUST-A2"), inbound("CUST-A2")))!;
    assert.ok(b1);
    assert.ok(await until(() => subA.got.length === 2));
    await hub.drain();
    assert.deepEqual(subA.got.map((g) => g.id).sort(), [a1.id, a2.id].sort());
    assert.deepEqual((await hub.list("tenant-a")).map((e) => e.id), [a1.id, a2.id]);
    assert.deepEqual((await hub.list("tenant-a", a1.id)).map((e) => e.id), [a2.id]);
    assert.deepEqual((await hub.list("tenant-b")).map((e) => e.id), [b1.id]);
    assert.deepEqual((await hub.list("tenant-b", a1.id)).map((e) => e.id), [b1.id], "another tenant's cursor does not narrow the list");
    await closeAll(hub);
    await subA.stop();
  });
}

const pgBackend = BACKENDS.find((x) => x.name === "postgres")!;

test("[postgres] O6 two copies share one outbox: each event delivered once; a stopped copy's backlog is sent by the other", { skip: pgBackend.skip }, async () => {
  const loc = await pgBackend.location();
  const sub = await subscriber();
  const subs = () => [{ url: sub.url(), secret: SECRET, tenants: ["tenant-a"] }];
  const sA = await openStore(loc);
  const sB = await openStore(loc);
  const hubA = new EventHub(sA, subs(), () => {}, opts({ instanceId: "copy-A" }));
  const hubB = new EventHub(sB, subs(), () => {}, opts({ instanceId: "copy-B" }));
  // 30 events arriving on alternating copies, plus each one re-sent to the OTHER copy (an ERPNext retry).
  const ids: string[] = [];
  for (let i = 0; i < 30; i++) {
    const [first, other] = i % 2 ? [hubA, hubB] : [hubB, hubA];
    const e = await first.accept("tenant-a", body(`M${i}`), inbound(`M${i}`));
    ids.push(e!.id);
    assert.equal(await other.accept("tenant-a", body(`M${i}`), inbound(`M${i}`)), null, "a retry on the other copy is a duplicate");
  }
  assert.ok(await until(() => sub.got.length >= 30));
  await sleep(300); // give any double delivery time to show up
  await hubA.drain();
  await hubB.drain();
  assert.equal(sub.got.length, 30, "no event delivered twice while both copies were polling");
  assert.deepEqual(new Set(sub.got.map((g) => g.id)), new Set(ids));
  assert.ok(sub.got.every((g) => g.sigOk));

  // Copy A accepts events while the subscriber is down, then stops for good. Copy B delivers A's backlog.
  await sub.stop();
  const backlog: string[] = [];
  for (let i = 0; i < 5; i++) backlog.push((await hubA.accept("tenant-a", body(`K${i}`), inbound(`K${i}`)))!.id);
  await sleep(200);
  await hubA.close();
  await sA.close();
  await sub.start();
  assert.ok(await until(() => backlog.every((id) => sub.got.some((g) => g.id === id)), 8000), "copy B delivered everything copy A had accepted");
  await hubB.drain();
  assert.equal((await hubB.stats()).pending, 0);
  await hubB.close();
  await sB.close();
  await sub.stop();
});
