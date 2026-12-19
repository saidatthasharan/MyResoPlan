import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync, symlinkSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createHmac } from "node:crypto";
import { RateLimiter } from "../../src/ratelimit.ts";
import { AuditLog, verifyAuditChain } from "../../src/audit.ts";
import { fromErp, frappeMessage } from "../../src/errors.ts";
import { verifyFrappeSignature, signOutbound } from "../../src/webhooks.ts";
import { resolveSecret } from "../../src/config.ts";
import { SalesOrderCreate, CustomerCreate, ListQuery, IdempotencyKey } from "../../src/domain.ts";

test("rate limiter: bucket empties, refills, keys are independent", () => {
  let t = 0;
  const rl = new RateLimiter(3, 1, { now: () => t });
  assert.equal(rl.take("a").allowed, true);
  assert.equal(rl.take("a").allowed, true);
  assert.equal(rl.take("a").allowed, true);
  const denied = rl.take("a");
  assert.equal(denied.allowed, false);
  assert.ok(denied.retryAfterSec >= 1);
  assert.equal(rl.take("b").allowed, true, "another tenant/client is not affected");
  t += 1000;
  assert.equal(rl.take("a").allowed, true, "one token refilled after 1 s");
});

test("rate limiter memory is bounded", () => {
  const rl = new RateLimiter(1, 1, { maxKeys: 2 });
  rl.take("x");
  rl.take("y");
  rl.take("z");
  assert.equal(rl.take("x").allowed, true, "oldest bucket was evicted, so x starts full again");
});

test("audit log: chain verifies, and editing or deleting a line is detected", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "audit-"));
  const f = path.join(dir, "a.jsonl");
  const log = new AuditLog(f);
  for (let i = 0; i < 4; i++) log.write({ requestId: `r${i}`, action: "customer.get", outcome: "ok", status: 200 });
  assert.deepEqual(verifyAuditChain(f), { ok: true, lines: 4, brokenAt: 0 });
  // reopen continues the chain
  new AuditLog(f).write({ requestId: "r4", action: "x", outcome: "ok", status: 200 });
  assert.equal(verifyAuditChain(f).ok, true);
  const lines = readFileSync(f, "utf8").trimEnd().split("\n");
  writeFileSync(f, lines.map((l, i) => (i === 2 ? l.replace('"status":200', '"status":201') : l)).join("\n") + "\n");
  assert.equal(verifyAuditChain(f).brokenAt, 3);
  writeFileSync(f, lines.filter((_, i) => i !== 1).join("\n") + "\n");
  assert.equal(verifyAuditChain(f).brokenAt, 2);
});

test("error normalization: ERPNext codes map to MyMark codes without tracebacks", () => {
  const body = { exc_type: "ValidationError", exc: "Traceback (most recent call last): secret path /home/frappe", _server_messages: JSON.stringify([JSON.stringify({ message: "<b>Delivery Date</b> is required" })]) };
  const e = fromErp(417, body);
  assert.equal(e.status, 422);
  assert.equal(e.code, "ERP_VALIDATION");
  assert.equal(e.message, "Delivery Date is required");
  assert.ok(!JSON.stringify(e).includes("Traceback"));
  assert.equal(fromErp(404, {}).code, "NOT_FOUND");
  assert.equal(fromErp(409, { exc_type: "DuplicateEntryError" }).status, 409);
  assert.equal(fromErp(403, { exc_type: "PermissionError" }).code, "ERP_PERMISSION_DENIED");
  assert.equal(fromErp(401, {}).code, "UPSTREAM_AUTH");
  assert.equal(fromErp(500, { exc: "Traceback..." }).code, "UPSTREAM_ERROR");
  assert.equal(fromErp(500, { exc: "Traceback..." }).message.includes("Traceback"), false);
  assert.equal(frappeMessage({ _server_messages: "not json" }), undefined);
});

test("webhook signature: ERPNext scheme verifies; tampering and wrong secret fail", () => {
  const body = Buffer.from('{"event":"customer.created","doctype":"Customer","name":"X","modified":"t"}');
  const sig = createHmac("sha256", "s3cret").update(body).digest("base64");
  assert.equal(verifyFrappeSignature(body, sig, "s3cret"), true);
  assert.equal(verifyFrappeSignature(Buffer.from(body.toString().replace("X", "Y")), sig, "s3cret"), false);
  assert.equal(verifyFrappeSignature(body, sig, "other"), false);
  assert.equal(verifyFrappeSignature(body, undefined, "s3cret"), false);
  assert.equal(verifyFrappeSignature(body, "short", "s3cret"), false);
  assert.match(signOutbound("k", 1700000000, "{}"), /^v1=[0-9a-f]{64}$/);
});

test("secret refs cannot escape the secrets directory", () => {
  const root = mkdtempSync(path.join(tmpdir(), "sec-"));
  const inside = path.join(root, "secrets");
  mkdirSync(inside);
  writeFileSync(path.join(inside, "ok.key"), "value\n");
  writeFileSync(path.join(root, "outside.key"), "leak");
  symlinkSync(path.join(root, "outside.key"), path.join(inside, "link.key"));
  assert.equal(resolveSecret(inside, "file:ok.key"), "value");
  assert.throws(() => resolveSecret(inside, "file:link.key"), /outside the secrets directory/);
});

test("input validation rejects unknown fields, bad dates, wildcards and bad keys", () => {
  assert.equal(CustomerCreate.safeParse({ name: "Acme" }).success, true);
  assert.equal(CustomerCreate.safeParse({ name: "Acme", company: "Other Co" }).success, false, "company cannot be supplied by callers");
  assert.equal(CustomerCreate.safeParse({ name: "<script>" }).success, false);
  assert.equal(SalesOrderCreate.safeParse({ customerId: "C", deliveryDate: "2027-02-30", lines: [{ itemCode: "I", qty: 1 }] }).success, false);
  assert.equal(SalesOrderCreate.safeParse({ customerId: "C", deliveryDate: "2027-02-01", lines: [] }).success, false);
  assert.equal(SalesOrderCreate.safeParse({ customerId: "C", deliveryDate: "2027-02-01", lines: [{ itemCode: "I", qty: -1 }] }).success, false);
  assert.equal(ListQuery.safeParse({ search: "100%" }).success, false);
  assert.equal(ListQuery.safeParse({ limit: "1000" }).success, false);
  assert.equal(IdempotencyKey.safeParse("short").success, false);
  assert.equal(IdempotencyKey.safeParse("crm-opp-1234-abcdef").success, true);
});
