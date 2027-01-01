// Live integration tests: real adapter -> nginx (TLS) -> ERPNext tenant-a / tenant-b.
// Requires the POC stack running and scripts/provision_tenant.py run for both tenants.

import { before, after, test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { startHarness, waitFor, SECRETS, type Harness } from "./harness.ts";

let h: Harness;
const RUN = Date.now().toString(36);
const A = () => h.token("mycure", "tenant-a");
const B = () => h.token("mycure", "tenant-b");
const created: { customerA?: string; soA?: string; runA?: string; keyA: string } = { keyA: `it-${RUN}-cust-a` };

before(async () => {
  h = await startHarness();
  console.log(`# live suite store: ${h.storeKind}`);
});
after(async () => {
  await h?.stop();
});

const noLeak = (text: string) => {
  assert.ok(!/Traceback|frappe\/|\.py"|exc_type|_server_messages|api_secret/i.test(text), `response leaks internals: ${text.slice(0, 200)}`);
};

test("T01 health is public and minimal; security headers set", async () => {
  const r = await h.call("GET", "/health");
  assert.equal(r.status, 200);
  assert.deepEqual(r.json, { status: "ok" });
  assert.equal(r.headers["x-content-type-options"], "nosniff");
  assert.equal(r.headers["cache-control"], "no-store");
  assert.ok(r.headers["x-request-id"]);
  assert.equal(r.headers["x-powered-by"], undefined);
});

test("T02 authentication: no token, bad token, expired token -> 401 with normalized body", async () => {
  const none = await h.call("GET", "/erp/v1/customers");
  assert.equal(none.status, 401);
  assert.equal(none.json.error.code, "UNAUTHENTICATED");
  assert.ok(none.json.error.requestId);
  const bad = await h.call("GET", "/erp/v1/customers", { token: A().slice(0, -3) + "AAA" });
  assert.equal(bad.status, 401);
  const now = Math.floor(Date.now() / 1000);
  const { signServiceToken } = await import("../../src/auth.ts");
  const expired = signServiceToken(readFileSync(path.join(SECRETS, "client-mycure.key"), "utf8").trim(), "mycure", { aud: "mymark-erp-adapter", tenant_id: "tenant-a", scope: "customers:read", iat: now - 400, exp: now - 200 });
  const ex = await h.call("GET", "/erp/v1/customers", { token: expired });
  assert.equal(ex.status, 401);
  assert.equal(ex.json.error.details.reason, "token expired");
});

test("T03 authorization: tenant not granted to client and missing scope -> 403", async () => {
  const otherTenant = await h.call("GET", "/erp/v1/customers", { token: h.token("test-readonly-a", "tenant-b", "customers:read") });
  assert.equal(otherTenant.status, 403);
  const noScope = await h.call("POST", "/erp/v1/customers", { token: h.token("test-readonly-a", "tenant-a", "customers:read"), body: { name: "x" }, headers: { "Idempotency-Key": `it-${RUN}-noscope` } });
  assert.equal(noScope.status, 403);
  assert.equal(noScope.json.error.code, "INSUFFICIENT_SCOPE");
  const unknownScope = await h.call("GET", "/erp/v1/customers", { token: h.token("test-readonly-a", "tenant-a", "customers:read sales-orders:write") });
  assert.equal(unknownScope.status, 403, "a token may not claim scopes the client was not granted");
});

test("T04 input validation: bad JSON, unknown fields, bad types, missing Idempotency-Key, wrong content type", async () => {
  const badJson = await h.call("POST", "/erp/v1/customers", { token: A(), raw: "{not json", headers: { "Idempotency-Key": `it-${RUN}-bad` } });
  assert.equal(badJson.status, 400);
  assert.equal(badJson.json.error.code, "INVALID_JSON");
  const extra = await h.call("POST", "/erp/v1/customers", { token: A(), body: { name: "X", company: "Tenant B Retail Ltd" }, headers: { "Idempotency-Key": `it-${RUN}-extra` } });
  assert.equal(extra.status, 400);
  assert.equal(extra.json.error.code, "INVALID_INPUT");
  const noKey = await h.call("POST", "/erp/v1/customers", { token: A(), body: { name: "X" } });
  assert.equal(noKey.status, 400);
  assert.equal(noKey.json.error.code, "IDEMPOTENCY_KEY_REQUIRED");
  const wildcard = await h.call("GET", "/erp/v1/customers?search=%25", { token: A() });
  assert.equal(wildcard.status, 400);
  const ctype = await h.call("POST", "/erp/v1/customers", { token: A(), raw: "name=x", headers: { "Content-Type": "application/x-www-form-urlencoded", "Idempotency-Key": `it-${RUN}-ct` } });
  assert.equal(ctype.status, 415);
  const big = await h.call("POST", "/erp/v1/customers", { token: A(), raw: JSON.stringify({ name: "x".repeat(70000) }), headers: { "Idempotency-Key": `it-${RUN}-big` } });
  assert.equal(big.status, 413);
});

test("T05 create customer in tenant-a is idempotent (201, replay 200, conflicting replay 409)", async () => {
  const body = { name: `IT Adapter Customer ${RUN}`, type: "Company" };
  const first = await h.call("POST", "/erp/v1/customers", { token: A(), body, headers: { "Idempotency-Key": created.keyA } });
  assert.equal(first.status, 201, first.text);
  assert.equal(first.json.mymarkRef, created.keyA);
  created.customerA = first.json.id;
  const replay = await h.call("POST", "/erp/v1/customers", { token: A(), body, headers: { "Idempotency-Key": created.keyA } });
  assert.equal(replay.status, 200);
  assert.equal(replay.headers["idempotent-replayed"], "true");
  assert.equal(replay.json.id, created.customerA);
  const conflict = await h.call("POST", "/erp/v1/customers", { token: A(), body: { name: "Someone Else" }, headers: { "Idempotency-Key": created.keyA } });
  assert.equal(conflict.status, 409);
  assert.equal(conflict.json.error.code, "IDEMPOTENCY_CONFLICT");
  const got = await h.call("GET", `/erp/v1/customers/${encodeURIComponent(created.customerA!)}`, { token: A() });
  assert.equal(got.status, 200);
  assert.equal(got.json.name, body.name);
});

test("T06 tenant isolation: tenant-a's customer is invisible to tenant-b (get, search, same key)", async () => {
  const get = await h.call("GET", `/erp/v1/customers/${encodeURIComponent(created.customerA!)}`, { token: B() });
  assert.equal(get.status, 404);
  assert.equal(get.json.error.code, "NOT_FOUND");
  const search = await h.call("GET", `/erp/v1/customers?search=${encodeURIComponent("IT Adapter Customer " + RUN)}`, { token: B() });
  assert.equal(search.status, 200);
  assert.equal(search.json.data.length, 0);
  const searchA = await h.call("GET", `/erp/v1/customers?search=${encodeURIComponent("IT Adapter Customer " + RUN)}`, { token: A() });
  assert.equal(searchA.json.data.length, 1);
  // Same Idempotency-Key in tenant-b creates tenant-b's own record (keys are per tenant site).
  const bCust = await h.call("POST", "/erp/v1/customers", { token: B(), body: { name: `IT Adapter Customer B ${RUN}` }, headers: { "Idempotency-Key": created.keyA } });
  assert.equal(bCust.status, 201, bCust.text);
  assert.notEqual(bCust.json.name, `IT Adapter Customer ${RUN}`);
});

test("T07 items list and sales order create (draft, then submitted) with idempotency", async () => {
  const items = await h.call("GET", "/erp/v1/items?search=POC%20Desk%20Board&limit=5", { token: A() });
  assert.equal(items.status, 200, items.text);
  const item = items.json.data.find((i: any) => i.isStockItem);
  assert.ok(item, "a stock item named POC Desk Board exists on tenant-a");
  const key = `it-${RUN}-so-a`;
  const body = { customerId: created.customerA, deliveryDate: "2027-03-31", submit: true, lines: [{ itemCode: item.itemCode, qty: 2, rate: 125, warehouse: "Stores - TAM" }] };
  const so = await h.call("POST", "/erp/v1/sales-orders", { token: A(), body, headers: { "Idempotency-Key": key } });
  assert.equal(so.status, 201, so.text);
  assert.equal(so.json.docStatus, "submitted");
  assert.equal(so.json.grandTotal, 250);
  assert.equal(so.json.customerId, created.customerA);
  created.soA = so.json.id;
  const replay = await h.call("POST", "/erp/v1/sales-orders", { token: A(), body, headers: { "Idempotency-Key": key } });
  assert.equal(replay.status, 200);
  assert.equal(replay.json.id, created.soA);
  const fromB = await h.call("GET", `/erp/v1/sales-orders/${encodeURIComponent(created.soA!)}`, { token: B() });
  assert.equal(fromB.status, 404, "tenant-b cannot read tenant-a's sales order");
});

test("T08 ERP validation errors are normalized (422/404) without tracebacks", async () => {
  const r = await h.call("POST", "/erp/v1/sales-orders", { token: A(), body: { customerId: `No Such Customer ${RUN}`, deliveryDate: "2027-03-31", lines: [{ itemCode: "NO-SUCH-ITEM", qty: 1 }] }, headers: { "Idempotency-Key": `it-${RUN}-so-bad` } });
  assert.equal(r.status, 422, r.text);
  assert.equal(r.json.error.code, "ERP_VALIDATION");
  assert.ok(r.json.error.message.length > 0);
  noLeak(r.text);
  const nf = await h.call("GET", `/erp/v1/customers/${encodeURIComponent("Nobody " + RUN)}`, { token: A() });
  assert.equal(nf.status, 404);
  noLeak(nf.text);
});

test("T09 invoices and AR summary for an invoiced customer; tenant-b cannot see them", async () => {
  const inv = await h.call("GET", `/erp/v1/customers/${encodeURIComponent("POC Customer A1")}/invoices?limit=50`, { token: A() });
  assert.equal(inv.status, 200, inv.text);
  assert.ok(inv.json.data.length > 0);
  const ar = await h.call("GET", `/erp/v1/customers/${encodeURIComponent("POC Customer A1")}/ar-summary`, { token: A() });
  assert.equal(ar.status, 200);
  const sum = inv.json.data.reduce((s: number, i: any) => s + i.outstanding, 0);
  assert.equal(ar.json.outstanding, Math.round(sum * 100) / 100, "AR summary equals the sum of open invoice balances");
  const b = await h.call("GET", `/erp/v1/customers/${encodeURIComponent("POC Customer A1")}/ar-summary`, { token: B() });
  assert.equal(b.status, 404);
});

test("T09b purchase receipt and supplier invoice read APIs require their dedicated scopes", async () => {
  const receipts = await h.call("GET", "/erp/v1/purchase-receipts?limit=10", { token: A() });
  assert.equal(receipts.status, 200, receipts.text);
  assert.ok(Array.isArray(receipts.json.data));
  const invoices = await h.call("GET", "/erp/v1/purchase-invoices?limit=10", { token: A() });
  assert.equal(invoices.status, 200, invoices.text);
  assert.ok(Array.isArray(invoices.json.data));

  const noReceiptScope = await h.call("GET", "/erp/v1/purchase-receipts", {
    token: h.token("test-readonly-a", "tenant-a", "items:read"),
  });
  assert.equal(noReceiptScope.status, 403);
  assert.equal(noReceiptScope.json.error.code, "INSUFFICIENT_SCOPE");
  const noInvoiceScope = await h.call("GET", "/erp/v1/purchase-invoices", {
    token: h.token("test-readonly-a", "tenant-a", "items:read"),
  });
  assert.equal(noInvoiceScope.status, 403);
  assert.equal(noInvoiceScope.json.error.code, "INSUFFICIENT_SCOPE");

  const invalidSupplier = await h.call("GET", "/erp/v1/purchase-invoices?supplierId=%25", { token: A() });
  assert.equal(invalidSupplier.status, 400);
});

test("T10 async report: Stock Balance runs as an ERPNext prepared report (202, poll, completed)", async () => {
  const today = new Date().toISOString().slice(0, 10);
  const start = await h.call("POST", "/erp/v1/reports/stock-balance/runs", { token: A(), body: { filters: { fromDate: "2026-01-01", toDate: today } } });
  assert.equal(start.status, 202, start.text);
  assert.match(start.headers.location as string, /^\/erp\/v1\/reports\/runs\/[0-9a-f]{32}$/);
  created.runA = start.json.runId;
  const done = await waitFor(async () => {
    const p = await h.call("GET", `/erp/v1/reports/runs/${created.runA}`, { token: A() });
    return p.json.status === "completed" || p.json.status === "failed" ? p : undefined;
  }, 120000, 2000);
  assert.ok(done, "report finished within 120 s");
  assert.equal(done!.json.status, "completed", done!.text);
  assert.ok(Array.isArray(done!.json.result.rows));
  assert.ok(done!.json.result.rows.length > 0, "tenant-a has stock");
  assert.ok(done!.json.result.rows.every((r: any) => typeof r.warehouse !== "string" || r.warehouse.endsWith(" - TAM")), "only tenant-a warehouses");
  const fromB = await h.call("GET", `/erp/v1/reports/runs/${created.runA}`, { token: B() });
  assert.equal(fromB.status, 404, "tenant-b cannot read tenant-a's report run");
  const unknown = await h.call("POST", "/erp/v1/reports/general-ledger/runs", { token: A(), body: {} });
  assert.equal(unknown.status, 404);
  const badFilter = await h.call("POST", "/erp/v1/reports/stock-balance/runs", { token: A(), body: { filters: { fromDate: "yesterday", toDate: today, company: "Tenant B Retail Ltd" } } });
  assert.equal(badFilter.status, 400);
});

test("T11 async report: Accounts Receivable Summary (non-prepared, same contract)", async () => {
  const today = new Date().toISOString().slice(0, 10);
  const start = await h.call("POST", "/erp/v1/reports/accounts-receivable-summary/runs", { token: A(), body: { filters: { reportDate: today } } });
  assert.equal(start.status, 202, start.text);
  const done = await waitFor(async () => {
    const p = await h.call("GET", `/erp/v1/reports/runs/${start.json.runId}`, { token: A() });
    return p.json.status === "completed" || p.json.status === "failed" ? p : undefined;
  }, 60000, 1000);
  assert.ok(done);
  assert.equal(done!.json.status, "completed", done!.text);
  const a1 = done!.json.result.rows.find((r: any) => r.customerId === "POC Customer A1");
  assert.ok(a1, "POC Customer A1 appears in the AR summary");
});

test("T12 webhooks: ERPNext's signed event for the new customer reaches the adapter and the signed subscriber", async () => {
  const ev = await waitFor(async () => {
    const r = await h.call("GET", "/erp/v1/events", { token: A() });
    return r.json.data.find((e: any) => e.data.erpName === created.customerA && e.type === "erp.customer.created");
  }, 90000, 2000);
  assert.ok(ev, "customer.created event received from ERPNext within 90 s");
  assert.equal(ev.data.mymarkRef, created.keyA);
  const soEv = await waitFor(async () => {
    const r = await h.call("GET", "/erp/v1/events", { token: A() });
    return r.json.data.find((e: any) => e.data.erpName === created.soA && e.type === "erp.sales_order.submitted");
  }, 90000, 2000);
  assert.ok(soEv, "sales_order.submitted event received");
  // Tenant isolation of events: tenant-b's feed never contains tenant-a's records.
  const bFeed = await h.call("GET", "/erp/v1/events", { token: B() });
  assert.ok(!bFeed.json.data.some((e: any) => e.data.erpName === created.customerA || e.tenantId !== "tenant-b"));
  await h.app.events.drain();
  const delivered = h.received.find((r) => JSON.parse(r.body).id === ev.id);
  assert.ok(delivered, "subscriber received the event");
  assert.equal(delivered!.validSignature, true, "subscriber verified the adapter's HMAC signature");
});

test("T13 webhooks: forged, wrong-tenant and replayed deliveries are rejected or de-duplicated", async () => {
  const body = JSON.stringify({ event: "customer.updated", doctype: "Customer", name: `Forged ${RUN}`, modified: "2026-12-19 00:00:00", mymark_ref: "" });
  const forged = await h.call("POST", "/erp/v1/webhooks/tenant-a", { raw: body, headers: { "X-Frappe-Webhook-Signature": createHmac("sha256", "wrong").update(body).digest("base64") } });
  assert.equal(forged.status, 401);
  const unsigned = await h.call("POST", "/erp/v1/webhooks/tenant-a", { raw: body });
  assert.equal(unsigned.status, 401);
  const secretA = readFileSync(path.join(SECRETS, "tenant-a-webhook-secret"), "utf8").trim();
  const sig = createHmac("sha256", secretA).update(body).digest("base64");
  const wrongTenant = await h.call("POST", "/erp/v1/webhooks/tenant-b", { raw: body, headers: { "X-Frappe-Webhook-Signature": sig } });
  assert.equal(wrongTenant.status, 401, "tenant-a's signature is not valid for tenant-b");
  const unknown = await h.call("POST", "/erp/v1/webhooks/tenant-zzz", { raw: body, headers: { "X-Frappe-Webhook-Signature": sig } });
  assert.equal(unknown.status, 401);
  const ok = await h.call("POST", "/erp/v1/webhooks/tenant-a", { raw: body, headers: { "X-Frappe-Webhook-Signature": sig } });
  assert.equal(ok.status, 202);
  const dup = await h.call("POST", "/erp/v1/webhooks/tenant-a", { raw: body, headers: { "X-Frappe-Webhook-Signature": sig } });
  assert.equal(dup.status, 200);
  assert.equal(dup.json.duplicate, true);
  const badShape = JSON.stringify({ event: "drop.tables", doctype: "x", name: "y", modified: "z" });
  const shape = await h.call("POST", "/erp/v1/webhooks/tenant-a", { raw: badShape, headers: { "X-Frappe-Webhook-Signature": createHmac("sha256", secretA).update(badShape).digest("base64") } });
  assert.equal(shape.status, 400);
});

test("T14 rate limiting: per tenant+client bucket returns 429 with Retry-After", async () => {
  const tok = h.token("test-probe", "tenant-a", "customers:read");
  const statuses: number[] = [];
  let retryAfter: string | undefined;
  for (let i = 0; i < 50; i++) {
    const r = await h.call("GET", "/erp/v1/customers?limit=1", { token: tok });
    statuses.push(r.status);
    if (r.status === 429) retryAfter = r.headers["retry-after"] as string;
  }
  const limited = statuses.filter((s) => s === 429).length;
  assert.ok(statuses.filter((s) => s === 200).length >= 40, "the first 40 pass");
  assert.ok(limited >= 5, `expected some 429s, got ${limited}`);
  assert.ok(Number(retryAfter) >= 1);
  const other = await h.call("GET", "/erp/v1/customers?limit=1", { token: A() });
  assert.equal(other.status, 200, "another client's bucket is unaffected");
});

test("T15 upstream failures are normalized: unreachable ERP -> 503, untrusted TLS -> 502", async () => {
  const down = await h.call("GET", "/erp/v1/customers", { token: h.token("mycure", "tenant-down") });
  assert.equal(down.status, 503);
  assert.equal(down.json.error.code, "UPSTREAM_UNAVAILABLE");
  const tls = await h.call("GET", "/erp/v1/customers", { token: h.token("mycure", "tenant-badtls") });
  assert.equal(tls.status, 502);
  assert.equal(tls.json.error.code, "UPSTREAM_TLS");
  noLeak(down.text + tls.text);
});

test("T16 audit log: every request recorded, chain intact, no tokens or secrets in it", async () => {
  await h.app.events.drain();
  const view = await h.audit();
  const { text, entries } = view;
  const chain = { ok: view.ok, lines: view.records, sink: h.app.audit.kind, store: h.storeKind };
  assert.equal(chain.ok, true);
  assert.ok(chain.lines > 50);
  assert.ok(entries.some((e) => e.action === "customer.create" && e.outcome === "ok" && e.tenantId === "tenant-a" && e.clientId === "mycure" && e.subject === "it-user-1"));
  assert.ok(entries.some((e) => e.outcome === "denied" && e.status === 429));
  assert.ok(entries.some((e) => e.action === "webhook.receive" && e.code === "BAD_SIGNATURE"));
  assert.ok(entries.some((e) => e.action === "event.deliver" && e.outcome === "ok"));
  assert.ok(!/eyJ[A-Za-z0-9_-]{10,}\./.test(text), "no JWTs in the audit log");
  for (const f of ["tenant-a-erp-api.json", "tenant-b-erp-api.json"]) {
    const c = JSON.parse(readFileSync(path.join(SECRETS, f), "utf8"));
    assert.ok(!text.includes(c.api_secret) && !text.includes(c.api_key), "no ERP credentials in the audit log");
  }
  for (const f of ["client-mycure.key", "tenant-a-webhook-secret"]) assert.ok(!text.includes(readFileSync(path.join(SECRETS, f), "utf8").trim()));
  if (process.env.ADAPTER_EVIDENCE_DIR) {
    const { writeFileSync } = await import("node:fs");
    const summary = { run: RUN, sink: chain.sink, store: chain.store, lines: chain.lines, chainIntact: chain.ok, byOutcome: entries.reduce((m: Record<string, number>, e) => ((m[e.outcome] = (m[e.outcome] ?? 0) + 1), m), {}), actions: [...new Set(entries.map((e) => e.action))].sort(), records: { customerA: created.customerA, salesOrderA: created.soA } };
    writeFileSync(path.join(process.env.ADAPTER_EVIDENCE_DIR, "adapter-audit-summary.json"), JSON.stringify(summary, null, 1) + "\n");
  }
});

test("T17 key rotation: old and new keys work during overlap; a retired key is refused", async () => {
  const p = "/erp/v1/customers?limit=1";
  assert.equal((await h.call("GET", p, { token: h.token("test-rotation:old", "tenant-a", "customers:read") })).status, 200);
  assert.equal((await h.call("GET", p, { token: h.token("test-rotation", "tenant-a", "customers:read") })).status, 200);
  const retired = await h.call("GET", p, { token: h.token("test-rotation:retired", "tenant-a", "customers:read") });
  assert.equal(retired.status, 401);
  assert.equal(retired.json.error.details.reason, "bad token signature");
});

test("T18 durable outbox: event accepted while the subscriber is down survives an adapter restart and is delivered", async () => {
  const body = JSON.stringify({ event: "customer.updated", doctype: "Customer", name: `Outbox ${RUN}`, modified: "2026-12-20 00:00:00", mymark_ref: "" });
  const sig = createHmac("sha256", readFileSync(path.join(SECRETS, "tenant-a-webhook-secret"), "utf8").trim()).update(body).digest("base64");
  h.subscriberStatus = 503; // MyCuRe receiver down
  const r = await h.call("POST", "/erp/v1/webhooks/tenant-a", { raw: body, headers: { "X-Frappe-Webhook-Signature": sig } });
  assert.equal(r.status, 202);
  const id = r.json.eventId as string;
  const attemptsFor = () => h.received.filter((x) => JSON.parse(x.body).id === id).length;
  assert.ok(await waitFor(() => attemptsFor() >= 2 || undefined, 10000, 100), "delivery was attempted and retried while the subscriber returned 503");
  const beforeRestart = attemptsFor();

  await h.restart(); // in-memory state is gone; only the outbox file remains
  assert.equal((await h.app.events.stats()).pending >= 1, true, "the pending delivery is in the file after restart");
  assert.equal((await h.call("POST", "/erp/v1/webhooks/tenant-a", { raw: body, headers: { "X-Frappe-Webhook-Signature": sig } })).json.duplicate, true, "dedupe survives restart");
  h.subscriberStatus = 204; // receiver back

  const ok = await waitFor(async () => (await h.audit()).entries.find((e) => e.action === "event.deliver" && e.requestId === id && e.outcome === "ok"), 15000, 200);
  assert.ok(ok, "delivered after restart once the subscriber was back");
  assert.ok(attemptsFor() > beforeRestart);
  const last = h.received.filter((x) => JSON.parse(x.body).id === id).at(-1)!;
  assert.equal(last.validSignature, true);
  assert.equal((await h.app.events.stats()).pending, 0, "nothing left pending");
  const feed = await h.call("GET", "/erp/v1/events", { token: A() });
  assert.ok(feed.json.data.some((e: any) => e.id === id), "pull API still lists the event after restart");
  assert.equal((await h.audit()).ok, true, "audit chain intact across the restart");
});

test("T19 dead event replay: refused by the subscriber, replayed with the operator tool, delivered once with the same ID", async () => {
  const body = JSON.stringify({ event: "customer.updated", doctype: "Customer", name: `Replay ${RUN}`, modified: "2026-12-20 00:00:00", mymark_ref: "" });
  const sig = createHmac("sha256", readFileSync(path.join(SECRETS, "tenant-a-webhook-secret"), "utf8").trim()).update(body).digest("base64");
  const audit = async () => (await h.audit()).entries;
  h.subscriberStatus = 400; // MyCuRe refuses the event (a bug on its side)
  const r = await h.call("POST", "/erp/v1/webhooks/tenant-a", { raw: body, headers: { "X-Frappe-Webhook-Signature": sig } });
  assert.equal(r.status, 202);
  const id = r.json.eventId as string;
  assert.ok(await waitFor(async () => (await audit()).find((e) => e.action === "event.deliver" && e.requestId === id && /gave up: rejected by subscriber/.test(e.detail ?? "")), 10000, 200), "delivery went dead");
  h.subscriberStatus = 204; // MyCuRe fixed

  const tool = (...args: string[]) =>
    execFileSync(process.execPath, ["--disable-warning=ExperimentalWarning", "scripts/outbox.ts", ...args], { cwd: path.resolve(import.meta.dirname, "../.."), env: { ...process.env, ADAPTER_CONFIG: h.configPath }, encoding: "utf8" });
  const listed = JSON.parse(tool("list-dead", "--event", id, "--json"));
  assert.equal(listed.count, 1);
  assert.equal(listed.rows[0].lastError, "HTTP 400");
  assert.match(tool("replay", "--event", id, "--operator", "it-operator", "--reason", "MyCuRe fix deployed"), /^DRY RUN: 1 delivery would be replayed/m);
  assert.match(tool("replay", "--event", id, "--operator", "it-operator", "--reason", "MyCuRe fix deployed", "--yes"), /^1 delivery replayed; a running adapter copy will send them now\./m);

  assert.ok(await waitFor(async () => (await audit()).find((e) => e.action === "event.deliver" && e.requestId === id && e.outcome === "ok"), 10000, 200), "delivered after the replay");
  await h.app.events.drain();
  const hits = h.received.filter((x) => JSON.parse(x.body).id === id);
  assert.equal(hits.length, 2, "one refused attempt, one successful delivery after the replay");
  assert.equal(hits[1]!.validSignature, true);
  assert.equal(JSON.parse(tool("list-dead", "--event", id, "--json")).count, 0);
  const acts = JSON.parse(tool("actions", "--json"));
  assert.ok(acts.rows.some((a: any) => a.operator === "it-operator" && a.command === "replay" && a.rows === 1 && a.filter.eventIds[0] === id), "the replay is recorded with operator and reason");
});
