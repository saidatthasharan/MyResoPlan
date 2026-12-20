// G1 live: two adapter copies (A on 8791, B on 8792) share one Postgres store and the live ERPNext tenants.
// Requests are sent straight to each copy (no load balancer in the POC).

import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createHmac, timingSafeEqual } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { ConfigSchema, type AdapterConfig } from "../../src/config.ts";
import { createAdapter, type AdapterApp } from "../../src/server.ts";
import { signServiceToken } from "../../src/auth.ts";
import { verifyStoreChains } from "../../src/audit.ts";
import { ALL_SCOPES, SECRETS, readAudit, tenantConfig, testStoreConfig, waitFor, sleep } from "./harness.ts";
import { PG_URL, dropTestSchemas } from "../helpers/stores.ts";

const skip = PG_URL ? false : "no Postgres test database";
const key = (f: string) => readFileSync(path.join(SECRETS, f), "utf8").trim();
const RUN = Date.now().toString(36);

let cfgA: AdapterConfig;
let cfgB: AdapterConfig;
let A: AdapterApp | undefined;
let B: AdapterApp | undefined;
let subServer: http.Server;
const sub = { status: 204, got: [] as { id: string; status: number; sigOk: boolean }[] };

function call(port: number, method: string, p: string, opts: { token?: string; raw?: string; headers?: Record<string, string> } = {}): Promise<{ status: number; json: any }> {
  return new Promise((resolve, reject) => {
    const req = http.request(`http://127.0.0.1:${port}${p}`, { method, headers: { ...(opts.token ? { Authorization: `Bearer ${opts.token}` } : {}), ...(opts.raw ? { "Content-Type": "application/json" } : {}), ...opts.headers } }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let json: unknown;
        try {
          json = JSON.parse(text);
        } catch {
          json = undefined;
        }
        resolve({ status: res.statusCode ?? 0, json });
      });
    });
    req.on("error", reject);
    req.end(opts.raw);
  });
}
const tok = (client: string, keyFile: string, tenant: string, scope = ALL_SCOPES.join(" ")) => signServiceToken(key(keyFile), client, { aud: "mymark-erp-adapter", tenant_id: tenant, scope, sub: "it-multi" }, 120);
const mycure = (tenant: string) => tok("mycure", "client-mycure.key", tenant);
const webhook = (name: string) => {
  const raw = JSON.stringify({ event: "customer.updated", doctype: "Customer", name: `${name} ${RUN}`, modified: "2026-12-20 00:00:00", mymark_ref: "" });
  return { raw, headers: { "X-Frappe-Webhook-Signature": createHmac("sha256", key("tenant-a-webhook-secret")).update(raw).digest("base64") } };
};
const deliveredOk = (id: string) => sub.got.filter((g) => g.id === id && g.status === 204).length;

before(async () => {
  if (skip) return;
  const subKey = key("subscriber-test.key");
  subServer = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      const expected = Buffer.from("v1=" + createHmac("sha256", subKey).update(`${req.headers["x-mymark-timestamp"]}.${body}`).digest("hex"));
      const got = Buffer.from(String(req.headers["x-mymark-signature"] ?? ""));
      sub.got.push({ id: String(req.headers["x-mymark-event-id"]), status: sub.status, sigOk: got.length === expected.length && timingSafeEqual(got, expected) });
      res.writeHead(sub.status).end();
    });
  });
  await new Promise<void>((r) => subServer.listen(0, "127.0.0.1", r));
  const subUrl = `http://127.0.0.1:${(subServer.address() as AddressInfo).port}/events`;
  const dir = mkdtempSync(path.join(tmpdir(), "adapter-multi-"));
  const store = await testStoreConfig("postgres", dir); // ONE database location shared by both copies
  const base = (port: number, name: string) =>
    ConfigSchema.parse({
      listen: { host: "127.0.0.1", port },
      secretsDir: SECRETS,
      auditLogPath: path.join(dir, `audit-${name}.jsonl`), // only the fallback file is used: audit goes to the store
      audit: { sink: "store" }, // G8: both copies write to one central audit table, one chain each
      store,
      instanceId: `copy-${name}`,
      outbox: { pollMs: 200, retryBaseMs: 200, maxBackoffMs: 1000, maxAttempts: 50 },
      rateLimit: { capacity: 30, refillPerSec: 0.5 },
      tenants: { "tenant-a": tenantConfig("a"), "tenant-b": tenantConfig("b") },
      clients: {
        mycure: { secretRefs: ["file:client-mycure.key"], scopes: ALL_SCOPES, tenants: ["tenant-a", "tenant-b"] },
        "test-probe": { secretRefs: ["file:client-test-probe.key"], scopes: ["customers:read"], tenants: ["tenant-a"] },
      },
      subscribers: [{ url: subUrl, secretRef: "file:subscriber-test.key", tenants: ["tenant-a"] }],
    });
  cfgA = base(8791, "A");
  cfgB = base(8792, "B");
  A = await createAdapter(cfgA);
  B = await createAdapter(cfgB);
  await new Promise<void>((r) => A!.server.listen(8791, "127.0.0.1", r));
  await new Promise<void>((r) => B!.server.listen(8792, "127.0.0.1", r));
});

after(async () => {
  await A?.close();
  await B?.close();
  if (subServer) await new Promise<void>((r) => subServer.close(() => r()));
  await dropTestSchemas();
});

test("M1 report runs: started on copy A, followed on copy B; tenant-b gets 404 on both copies", { skip }, async () => {
  const today = new Date().toISOString().slice(0, 10);
  for (const [report, filters] of [["stock-balance", { fromDate: "2026-01-01", toDate: today }], ["accounts-receivable-summary", { reportDate: today }]] as const) {
    const start = await call(8791, "POST", `/erp/v1/reports/${report}/runs`, { token: mycure("tenant-a"), raw: JSON.stringify({ filters }) });
    assert.equal(start.status, 202, JSON.stringify(start.json));
    const id = start.json.runId as string;
    const done = await waitFor(async () => {
      const p = await call(8792, "GET", `/erp/v1/reports/runs/${id}`, { token: mycure("tenant-a") });
      assert.equal(p.status, 200, `copy B knows run ${id}`);
      return p.json.status === "completed" || p.json.status === "failed" ? p : undefined;
    }, 120000, 2000);
    assert.equal(done?.json.status, "completed", `${report}: ${JSON.stringify(done?.json)}`);
    assert.ok(done!.json.result.rows.length > 0, `${report} has rows`);
    for (const port of [8791, 8792]) assert.equal((await call(port, "GET", `/erp/v1/reports/runs/${id}`, { token: mycure("tenant-b") })).status, 404, `tenant-b on ${port}`);
  }
});

test("M2 webhook dedupe is shared: the same signed ERPNext delivery sent to A then B is one event, visible on both", { skip }, async () => {
  const w = webhook("Dedupe");
  const first = await call(8791, "POST", "/erp/v1/webhooks/tenant-a", w);
  assert.equal(first.status, 202);
  const second = await call(8792, "POST", "/erp/v1/webhooks/tenant-a", w);
  assert.equal(second.status, 200);
  assert.equal(second.json.duplicate, true);
  for (const port of [8791, 8792]) {
    const feed = await call(port, "GET", "/erp/v1/events", { token: mycure("tenant-a") });
    assert.equal(feed.json.data.filter((e: any) => e.id === first.json.eventId).length, 1, `feed on ${port}`);
  }
  assert.ok(await waitFor(() => deliveredOk(first.json.eventId) === 1 || undefined, 10000, 100));
});

test("M3 with both copies polling, every event is delivered exactly once", { skip }, async () => {
  const ids: string[] = [];
  for (let i = 0; i < 12; i++) ids.push((await call(i % 2 ? 8792 : 8791, "POST", "/erp/v1/webhooks/tenant-a", webhook(`Once ${i}`))).json.eventId);
  assert.ok(await waitFor(() => ids.every((id) => deliveredOk(id) >= 1) || undefined, 15000, 200));
  await sleep(1500); // several poll cycles on both copies
  assert.deepEqual(ids.map(deliveredOk), ids.map(() => 1), "no event delivered twice");
  assert.ok(sub.got.every((g) => g.sigOk), "every delivery carried a valid signature");
});

test("M4 rate limit is shared: one tenant+client bucket across both copies", { skip }, async () => {
  const t = tok("test-probe", "client-test-probe.key", "tenant-a", "customers:read");
  const started = Date.now();
  const seen: Record<number, number[]> = { 8791: [], 8792: [] };
  for (let i = 0; i < 44; i++) {
    const port = i % 2 ? 8792 : 8791;
    seen[port]!.push((await call(port, "GET", "/erp/v1/customers?limit=1", { token: t })).status);
  }
  const elapsedSec = (Date.now() - started) / 1000;
  const allowed = [...seen[8791]!, ...seen[8792]!].filter((s) => s === 200).length;
  // Separate buckets would allow about 2 x 30 = 60, i.e. all 44. One shared bucket allows 30 plus the refill.
  assert.ok(allowed >= 30 && allowed <= 30 + Math.ceil(elapsedSec * 0.5) + 1, `allowed ${allowed} in ${elapsedSec.toFixed(1)} s`);
  assert.ok(seen[8791]!.includes(429) && seen[8792]!.includes(429), "both copies refuse once the shared bucket is empty");
});

test("M7 a replayed dead delivery is sent exactly once while both copies are running", { skip }, async () => {
  sub.status = 400;
  const id = (await call(8792, "POST", "/erp/v1/webhooks/tenant-a", webhook("Replay"))).json.eventId as string;
  assert.ok(await waitFor(async () => ((await B!.store.outboxListDead({ eventIds: [id] }, 5)).length === 1) || undefined, 10000, 200), "dead");
  sub.status = 204;
  const replayed = await A!.store.outboxReplay({ eventIds: [id] }, { operator: "it-multi", reason: "two-copy replay test", command: "replay" }, false, Date.now());
  assert.equal(replayed.length, 1);
  assert.ok(await waitFor(() => deliveredOk(id) === 1 || undefined, 10000, 100));
  await sleep(1500); // several poll cycles on both copies
  assert.equal(deliveredOk(id), 1, "not sent twice");
});

test("M5 copy A stops with undelivered events (subscriber down); copy B delivers them when the subscriber is back", { skip }, async () => {
  sub.status = 503;
  const ids: string[] = [];
  for (let i = 0; i < 3; i++) ids.push((await call(8791, "POST", "/erp/v1/webhooks/tenant-a", webhook(`Backlog ${i}`))).json.eventId);
  assert.ok(await waitFor(() => ids.every((id) => sub.got.some((g) => g.id === id && g.status === 503)) || undefined, 10000, 100), "attempted and refused");
  await A!.close(); // copy A is gone for good
  A = undefined;
  sub.status = 204;
  assert.ok(await waitFor(() => ids.every((id) => deliveredOk(id) === 1) || undefined, 15000, 200), "copy B delivered copy A's backlog");
  assert.equal((await B!.events.stats()).pending, 0);
  const auditB = (await readAudit(B!, cfgB.auditLogPath)).entries;
  assert.ok(ids.every((id) => auditB.some((e) => e.action === "event.deliver" && e.requestId === id && e.outcome === "ok")), "copy B audited the deliveries");
});

test("M6 each copy's audit chain is intact (read through copy B, after copy A has stopped)", { skip }, async () => {
  await B!.audit.flush();
  for (const chain of ["copy-A", "copy-B"]) {
    const [c] = await verifyStoreChains(B!.store, chain);
    assert.equal(c?.ok, true, `${chain}: ${c?.problem}`);
    assert.ok((c?.records ?? 0) > 0, `${chain} has records`);
  }
});

test("M8 central audit: one operator check over the shared table reports both copies' chains intact", { skip }, async () => {
  await B!.audit.flush();
  const cfgFile = path.join(path.dirname(cfgB.auditLogPath), "adapter-b.json");
  writeFileSync(cfgFile, JSON.stringify(cfgB), { mode: 0o600 }); // secret refs only; the URL stays in the env var
  const out = execFileSync(process.execPath, ["--disable-warning=ExperimentalWarning", "scripts/audit.ts", "verify", "--json"], { cwd: path.resolve(import.meta.dirname, "../.."), env: { ...process.env, ADAPTER_CONFIG: cfgFile }, encoding: "utf8" });
  const r = JSON.parse(out) as { ok: boolean; chains: { chain: string; ok: boolean; records: number }[] };
  assert.equal(r.ok, true);
  assert.deepEqual(r.chains.map((c) => [c.chain, c.ok]), [["copy-A", true], ["copy-B", true]]);
  assert.ok(!out.includes("postgres://"), "no database URL in the output");
});
