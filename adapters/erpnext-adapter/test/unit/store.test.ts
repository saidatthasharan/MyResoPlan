// G1 store contract: the same tests run against SQLite and Postgres. Opening one location twice simulates two
// adapter copies (two processes in production; two connections or file handles here).

import { after, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import pg from "pg";
import { openStore, type AdapterStore, type OutboxAction } from "../../src/store.ts";
import { MIGRATIONS } from "../../src/store-postgres.ts";
import type { MyMarkEvent } from "../../src/webhooks.ts";
import type { ReportRun } from "../../src/reports.ts";
import { BACKENDS, dropTestSchemas } from "../helpers/stores.ts";

after(dropTestSchemas);

const ev = (tenantId: string, name: string): MyMarkEvent => ({ id: randomUUID(), tenantId, type: "erp.customer.created", occurredAt: new Date().toISOString(), data: { erpDoctype: "Customer", erpName: name, mymarkRef: null } });
const run = (tenantId: string): ReportRun => ({ runId: randomUUID().replace(/-/g, ""), tenantId, clientId: "c", report: "accounts-receivable-summary", status: "running", createdAt: new Date().toISOString(), erpFilters: {} });
const URL_A = "http://127.0.0.1:1/a";
const URL_B = "http://127.0.0.1:1/b";

for (const b of BACKENDS) {
  const t = (name: string, fn: () => Promise<void>) => test(`[${b.name}] ${name}`, { skip: b.skip }, fn);

  t("S1 report runs: write, update, and read from a second copy and after reopening", async () => {
    const loc = await b.location();
    const s1 = await openStore(loc);
    const s2 = await openStore(loc);
    const r = run("tenant-a");
    await s1.runPut(r, 1000);
    assert.deepEqual((await s2.runGet(r.runId))?.run, r);
    await s2.runPut({ ...r, status: "completed", result: { columns: ["x"], rows: [{ x: 1 }], truncated: false } }, 2000);
    const got = await s1.runGet(r.runId);
    assert.equal(got?.run.status, "completed");
    assert.equal(got?.updatedMs, 2000);
    assert.equal(await s1.runGet("0".repeat(32)), undefined);
    await s1.close();
    await s2.close();
    const s3 = await openStore(loc);
    assert.equal((await s3.runGet(r.runId))?.run.status, "completed", "survives a restart");
    await s3.close();
  });

  t("S2 events: dedupe is shared between copies; the feed is per tenant with an after-cursor", async () => {
    const loc = await b.location();
    const s1 = await openStore(loc);
    const s2 = await openStore(loc);
    const a1 = ev("tenant-a", "A1");
    assert.equal(await s1.eventInsert(a1, "tenant-a:fp1", [URL_A], 1000), true);
    assert.equal(await s2.eventInsert(ev("tenant-a", "A1"), "tenant-a:fp1", [URL_A], 1001), false, "same fingerprint on the other copy is a duplicate");
    const a2 = ev("tenant-a", "A2");
    const b1 = ev("tenant-b", "B1");
    await s2.eventInsert(a2, "tenant-a:fp2", [URL_A], 1002);
    await s1.eventInsert(b1, "tenant-b:fp1", [], 1003);
    assert.deepEqual((await s1.eventList("tenant-a")).map((e) => e.id), [a1.id, a2.id]);
    assert.deepEqual((await s2.eventList("tenant-a", a1.id)).map((e) => e.id), [a2.id]);
    assert.deepEqual((await s1.eventList("tenant-b")).map((e) => e.id), [b1.id]);
    assert.deepEqual((await s1.eventList("tenant-b", a1.id)).map((e) => e.id), [b1.id], "another tenant's cursor does not narrow the feed");
    assert.deepEqual((await s1.eventList("tenant-a"))[0], a1, "event round-trips unchanged");
    assert.deepEqual(await s1.outboxStats(), { pending: 2, delivered: 0, dead: 0 });
    await s1.close();
    await s2.close();
  });

  t("S3 outbox leases: copies claiming together get disjoint rows; only the lease owner can finish; expired leases are re-claimed", async () => {
    const loc = await b.location();
    const s1 = await openStore(loc);
    const s2 = await openStore(loc);
    for (let i = 0; i < 20; i++) await s1.eventInsert(ev("tenant-a", `E${i}`), `tenant-a:lease${i}`, [URL_A, URL_B], 1000);
    const [c1, c2] = await Promise.all([s1.outboxClaim("copy-1", 2000, 60000, [URL_A, URL_B], 25), s2.outboxClaim("copy-2", 2000, 60000, [URL_A, URL_B], 25)]);
    const ids1 = c1.map((d) => d.rid);
    const ids2 = c2.map((d) => d.rid);
    assert.equal(ids1.length + ids2.length, 40, "all 40 deliveries claimed once");
    assert.equal(new Set([...ids1, ...ids2]).size, 40, "no delivery claimed by both copies");
    assert.deepEqual(await s1.outboxClaim("copy-1", 3000, 60000, [URL_A, URL_B], 100), [], "leased rows are not handed out again");
    const first = (c1[0] ?? c2[0])!;
    const owner = c1.length ? "copy-1" : "copy-2";
    await s1.outboxFinish(first.rid, "someone-else", "delivered", 1, 3000, null, 3000);
    assert.equal((await s1.outboxStats()).delivered, 0, "a non-owner cannot finish the row");
    await s2.outboxFinish(first.rid, owner, "delivered", 1, 3000, null, 3000);
    assert.equal((await s1.outboxStats()).delivered, 1);
    const reclaimed = await s2.outboxClaim("copy-2", 2000 + 60001, 60000, [URL_A, URL_B], 100);
    assert.equal(reclaimed.length, 39, "after the lease expires the remaining rows can be claimed by another copy");
    assert.deepEqual(await s1.outboxClaim("copy-1", 999999, 60000, ["http://not-configured/"], 100), [], "rows for other subscriber URLs are left alone");
    await s1.close();
    await s2.close();
  });

  t("S4 retryPendingNow and prune", async () => {
    const loc = await b.location();
    const s = await openStore(loc);
    const e1 = ev("tenant-a", "P1");
    await s.eventInsert(e1, "tenant-a:p1", [URL_A], 1000);
    const [d] = await s.outboxClaim("me", 1000, 60000, [URL_A], 10);
    await s.outboxFinish(d!.rid, "me", "pending", 1, 10_000_000, "down", 1000);
    assert.equal((await s.outboxClaim("me", 2000, 60000, [URL_A], 10)).length, 0, "not due yet");
    assert.equal(await s.retryPendingNow(2000), 1);
    const [d2] = await s.outboxClaim("me", 2000, 60000, [URL_A], 10);
    assert.equal(d2?.event.id, e1.id);
    await s.outboxFinish(d2!.rid, "me", "delivered", 2, 2000, null, 2000);
    const e2 = ev("tenant-a", "P2");
    await s.eventInsert(e2, "tenant-a:p2", [URL_A], 1000); // stays pending
    const r = run("tenant-a");
    await s.runPut(r, 1000);
    await s.prune(5000, 5000, 5000);
    assert.deepEqual((await s.eventList("tenant-a")).map((e) => e.id), [e2.id], "delivered old event pruned, pending one kept");
    assert.equal(await s.runGet(r.runId), undefined, "old report run pruned");
    assert.equal(await s.eventInsert(ev("tenant-a", "P1"), "tenant-a:p1", [URL_A], 6000), true, "fingerprint released with the pruned event");
    await s.close();
  });
}

/** Seeds deliveries and kills them: tenant-a x2 (URL_A), tenant-a x1 (URL_B), tenant-b x1 (URL_A); one stays pending. */
async function seedDead(s: AdapterStore) {
  const evs = [ev("tenant-a", "D1"), ev("tenant-a", "D2"), ev("tenant-b", "D3"), ev("tenant-a", "D4")];
  await s.eventInsert(evs[0]!, "fp-d1", [URL_A], 1000);
  await s.eventInsert(evs[1]!, "fp-d2", [URL_B], 1000);
  await s.eventInsert(evs[2]!, "fp-d3", [URL_A], 1000);
  await s.eventInsert(evs[3]!, "fp-d4", [URL_A], 1000);
  const due = await s.outboxClaim("me", 1000, 60000, [URL_A, URL_B], 10);
  for (const d of due) {
    if (d.event.id === evs[3]!.id) await s.outboxFinish(d.rid, "me", "dead", 12, 5000, "HTTP 400", 5000); // dies later
    else await s.outboxFinish(d.rid, "me", "dead", 12, 2000, "connect ECONNREFUSED", 2000);
  }
  const e5 = ev("tenant-a", "D5");
  await s.eventInsert(e5, "fp-d5", [URL_A], 1000); // stays pending
  return { evs, e5 };
}
const op = (command: OutboxAction["command"]): OutboxAction => ({ operator: "ops-test", reason: "unit test", command });

for (const b of BACKENDS) {
  const t = (name: string, fn: () => Promise<void>) => test(`[${b.name}] ${name}`, { skip: b.skip }, fn);

  t("S8 dead deliveries: list with filters; replay needs a filter; dry run changes nothing; tenant-scoped; recorded once", async () => {
    const s = await openStore(await b.location());
    const { evs } = await seedDead(s);
    assert.equal((await s.outboxListDead({}, 100)).length, 4);
    assert.deepEqual((await s.outboxListDead({ tenants: ["tenant-b"] }, 100)).map((r) => r.eventId), [evs[2]!.id]);
    assert.equal((await s.outboxListDead({ tenants: ["tenant-a"], subscriber: URL_B }, 100)).length, 1);
    assert.deepEqual((await s.outboxListDead({ sinceMs: 3000 }, 100)).map((r) => r.eventId), [evs[3]!.id]);
    assert.equal((await s.outboxListDead({ beforeMs: 3000 }, 100)).length, 3);
    assert.equal((await s.outboxListDead({}, 2)).length, 2, "limit");
    const one = (await s.outboxListDead({ eventIds: [evs[0]!.id] }, 100))[0]!;
    assert.deepEqual({ ...one, rid: 0 }, { rid: 0, eventId: evs[0]!.id, tenantId: "tenant-a", type: "erp.customer.created", erpDoctype: "Customer", erpName: "D1", subscriberUrl: URL_A, attempts: 12, replays: 0, lastError: "connect ECONNREFUSED", diedAt: new Date(2000).toISOString() });

    await assert.rejects(s.outboxReplay({}, op("replay"), false, 9000), /needs at least one filter/);
    await assert.rejects(s.outboxReplay({ tenants: ["tenant-a"] }, { ...op("replay"), operator: " " }, false, 9000), /operator and reason/);
    const dry = await s.outboxReplay({ tenants: ["tenant-a"] }, op("replay"), true, 9000);
    assert.equal(dry.length, 3);
    assert.equal((await s.outboxStats()).dead, 4, "dry run changed nothing");
    assert.deepEqual(await s.outboxActions(10), [], "dry run is not recorded");

    const done = await s.outboxReplay({ tenants: ["tenant-a"] }, op("replay"), false, 9000);
    assert.equal(done.length, 3);
    assert.deepEqual(await s.outboxStats(), { pending: 4, delivered: 0, dead: 1 }, "tenant-b's dead row untouched");
    const due = await s.outboxClaim("me", 9000, 60000, [URL_A, URL_B], 10);
    const replayed = due.filter((d) => d.event.tenantId === "tenant-a" && d.event.data.erpName !== "D5");
    assert.equal(replayed.length, 3, "replayed rows are due now");
    assert.ok(replayed.every((d) => d.attempts === 0), "attempt count reset");
    assert.equal((await s.outboxReplay({ tenants: ["tenant-a"] }, op("replay"), false, 9100)).length, 0, "replaying again changes nothing");
    const acts = await s.outboxActions(10);
    assert.equal(acts.length, 1, "only the real replay is recorded");
    assert.deepEqual({ ...acts[0]!, at: "" }, { at: "", operator: "ops-test", reason: "unit test", command: "replay", filter: { tenants: ["tenant-a"] }, rows: 3 });
    // A replayed row that dies again shows replays=1.
    const d1 = replayed.find((d) => d.event.id === evs[0]!.id)!;
    await s.outboxFinish(d1.rid, "me", "dead", 1, 9500, "HTTP 400", 9500);
    assert.equal((await s.outboxListDead({ eventIds: [evs[0]!.id] }, 10))[0]!.replays, 1);
    await s.close();
  });

  t("S9 dead rows are kept by the prune; purge-dead needs --before and removes only matching dead rows", async () => {
    const s = await openStore(await b.location());
    const { evs } = await seedDead(s);
    await s.prune(1_000_000, 0, 1_000_000); // far past the retention cutoff
    assert.equal((await s.outboxListDead({}, 100)).length, 4, "the prune no longer deletes dead deliveries");
    assert.equal(await s.outboxDeadCount(3000), 3, "start-up warning count");
    await assert.rejects(s.outboxPurgeDead({ tenants: ["tenant-a"] }, op("purge-dead"), false, 9000), /needs a --before/);
    assert.equal((await s.outboxPurgeDead({ tenants: ["tenant-a"], beforeMs: 3000 }, op("purge-dead"), true, 9000)).length, 2, "dry run count");
    assert.equal((await s.outboxListDead({}, 100)).length, 4, "dry run changed nothing");
    const gone = await s.outboxPurgeDead({ tenants: ["tenant-a"], beforeMs: 3000 }, op("purge-dead"), false, 9000);
    assert.deepEqual(gone.map((r) => r.eventId).sort(), [evs[0]!.id, evs[1]!.id].sort());
    assert.deepEqual((await s.outboxListDead({}, 100)).map((r) => r.eventId).sort(), [evs[2]!.id, evs[3]!.id].sort());
    assert.equal((await s.outboxStats()).pending, 1, "the pending delivery is untouched");
    assert.equal((await s.outboxActions(10))[0]!.command, "purge-dead");
    await s.close();
  });
}

const pgBackend = BACKENDS.find((x) => x.name === "postgres")!;

test("[postgres] S10 a G1 database (schema 1) upgrades to the latest schema; its data is kept", { skip: pgBackend.skip }, async () => {
  const loc = await pgBackend.location();
  if (loc.kind !== "postgres") throw new Error("unreachable");
  const c = new pg.Client({ connectionString: loc.url });
  await c.connect();
  await c.query("CREATE TABLE adapter_schema (version INTEGER NOT NULL); INSERT INTO adapter_schema VALUES (1);");
  await c.query(MIGRATIONS[0] as string);
  await c.query("INSERT INTO events VALUES (1, 'ev-g1', 'tenant-a', 'erp.customer.created', '2026-12-20T00:00:00Z', '{\"erpDoctype\":\"Customer\",\"erpName\":\"X\",\"mymarkRef\":null}', 'fp-g1', 1)");
  await c.query(`INSERT INTO outbox (event_id, subscriber_url, status, attempts, next_attempt_ms, last_error, updated_ms) VALUES ('ev-g1', '${URL_A}', 'dead', 12, 1, 'HTTP 503', 1)`);
  const s = await openStore(loc);
  assert.deepEqual((await c.query("SELECT version FROM adapter_schema")).rows, [{ version: MIGRATIONS.length }]);
  await c.end();
  const [d] = await s.outboxListDead({}, 10);
  assert.equal(d?.eventId, "ev-g1");
  assert.equal(d?.replays, 0);
  assert.equal((await s.outboxReplay({ eventIds: ["ev-g1"] }, op("replay"), false, 5)).length, 1);
  await s.close();
});

test("[postgres] S5 rate limit is shared and atomic across copies", { skip: pgBackend.skip }, async () => {
  const loc = await pgBackend.location();
  const s1 = await openStore(loc);
  const s2 = await openStore(loc);
  const seq: boolean[] = [];
  for (let i = 0; i < 6; i++) seq.push((await (i % 2 ? s2 : s1).rateTake("tenant-a:c1", 5, 0.001)).allowed);
  assert.deepEqual(seq, [true, true, true, true, true, false], "5 allowed across both copies, the 6th refused");
  const refused = await s1.rateTake("tenant-a:c1", 5, 0.001);
  assert.ok(refused.retryAfterSec >= 1);
  // 40 requests at once from both copies on a fresh bucket: exactly the capacity is granted.
  const burst = await Promise.all(Array.from({ length: 40 }, (_, i) => (i % 2 ? s2 : s1).rateTake("tenant-a:burst", 10, 0.001)));
  assert.equal(burst.filter((r) => r.allowed).length, 10);
  assert.equal((await s1.rateTake("tenant-b:c1", 5, 0.001)).allowed, true, "other buckets are independent");
  await s1.close();
  await s2.close();
});

test("[postgres] S6 copies starting together migrate the schema once", { skip: pgBackend.skip }, async () => {
  const loc = await pgBackend.location();
  const stores: AdapterStore[] = await Promise.all([openStore(loc), openStore(loc), openStore(loc)]);
  if (loc.kind !== "postgres") throw new Error("unreachable");
  const c = new pg.Client({ connectionString: loc.url });
  await c.connect();
  assert.deepEqual((await c.query("SELECT version FROM adapter_schema")).rows, [{ version: MIGRATIONS.length }]);
  await c.end();
  await Promise.all(stores.map((s) => s.close()));
});

test("[sqlite] S7 a G6 outbox file (schema v1) is upgraded in place (to v4); its pending delivery survives", async () => {
  const file = path.join(mkdtempSync(path.join(tmpdir(), "store-")), "outbox.sqlite");
  const old = new DatabaseSync(file);
  old.exec(`
    CREATE TABLE events (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, tenant_id TEXT NOT NULL, type TEXT NOT NULL,
      occurred_at TEXT NOT NULL, data TEXT NOT NULL, fingerprint TEXT NOT NULL UNIQUE, created_ms INTEGER NOT NULL);
    CREATE TABLE outbox (rowid INTEGER PRIMARY KEY AUTOINCREMENT, event_id TEXT NOT NULL REFERENCES events(id), subscriber_url TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('pending', 'delivered', 'dead')), attempts INTEGER NOT NULL DEFAULT 0, next_attempt_ms INTEGER NOT NULL,
      last_error TEXT, updated_ms INTEGER NOT NULL, UNIQUE (event_id, subscriber_url));
    INSERT INTO events VALUES (1, 'ev-g6', 'tenant-a', 'erp.customer.created', '2026-12-20T00:00:00Z', '{"erpDoctype":"Customer","erpName":"X","mymarkRef":null}', 'tenant-a:g6', 1);
    INSERT INTO outbox (event_id, subscriber_url, status, attempts, next_attempt_ms, last_error, updated_ms) VALUES ('ev-g6', '${URL_A}', 'pending', 9, 1, 'ECONNREFUSED', 1);
  `);
  old.close();
  const s = await openStore({ kind: "sqlite", path: file });
  const check = new DatabaseSync(file, { readOnly: true });
  assert.equal((check.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, 4);
  check.close();
  const [d] = await s.outboxClaim("me", 2, 60000, [URL_A], 10);
  assert.equal(d?.event.id, "ev-g6");
  assert.equal(d?.attempts, 9, "attempt count kept");
  await s.runPut(run("tenant-a"), 3); // the new report_runs table exists
  await s.close();
});
