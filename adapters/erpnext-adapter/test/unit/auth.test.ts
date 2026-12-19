import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { signServiceToken, verifyServiceToken, AuthError } from "../../src/auth.ts";

const SECRET = "unit-test-secret-not-real-0123456789";
const keys = { c1: { secrets: [SECRET], scopes: ["customers:read", "customers:write"], tenants: ["tenant-a"] } };
const lookup = (k: string) => (keys as Record<string, (typeof keys)["c1"]>)[k];
const opts = { audience: "mymark-erp-adapter", maxTtlSec: 300 };
const good = (over: Record<string, unknown> = {}) =>
  signServiceToken(SECRET, "c1", { aud: "mymark-erp-adapter", tenant_id: "tenant-a", scope: "customers:read", ...over } as never);

function reason(fn: () => unknown): string {
  try {
    fn();
  } catch (e) {
    if (e instanceof AuthError) return `${e.status} ${e.reason}`;
    throw e;
  }
  return "accepted";
}

test("valid token is accepted and yields tenant + scopes from the token", () => {
  const v = verifyServiceToken(`Bearer ${good()}`, lookup, opts);
  assert.equal(v.tenantId, "tenant-a");
  assert.equal(v.clientId, "c1");
  assert.ok(v.scopes.has("customers:read"));
});

test("missing / malformed tokens are refused", () => {
  assert.match(reason(() => verifyServiceToken(undefined, lookup, opts)), /^401 missing/);
  assert.match(reason(() => verifyServiceToken("Bearer abc", lookup, opts)), /^401 malformed/);
  assert.match(reason(() => verifyServiceToken("Basic xyz", lookup, opts)), /^401 missing/);
});

test("alg=none and other algorithms are refused", () => {
  const [, p] = good().split(".");
  const none = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT", kid: "c1" })).toString("base64url");
  assert.match(reason(() => verifyServiceToken(`Bearer ${none}.${p}.`, lookup, opts)), /^401 (unsupported|malformed)/);
  const rs = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT", kid: "c1" })).toString("base64url");
  const sig = createHmac("sha256", SECRET).update(`${rs}.${p}`).digest("base64url");
  assert.match(reason(() => verifyServiceToken(`Bearer ${rs}.${p}.${sig}`, lookup, opts)), /^401 unsupported/);
});

test("tampered payload (tenant switch) breaks the signature", () => {
  const [h, , s] = good().split(".");
  const forged = Buffer.from(JSON.stringify({ iss: "c1", aud: "mymark-erp-adapter", tenant_id: "tenant-b", scope: "customers:read", iat: 1, exp: 9e9, jti: "x" })).toString("base64url");
  assert.match(reason(() => verifyServiceToken(`Bearer ${h}.${forged}.${s}`, lookup, opts)), /^401 bad token signature/);
});

test("wrong secret, unknown client, wrong audience are refused", () => {
  const other = signServiceToken("another-secret-value-000000000000", "c1", { aud: "mymark-erp-adapter", tenant_id: "tenant-a", scope: "customers:read" });
  assert.match(reason(() => verifyServiceToken(`Bearer ${other}`, lookup, opts)), /^401 bad token signature/);
  const unk = signServiceToken(SECRET, "nobody", { aud: "mymark-erp-adapter", tenant_id: "tenant-a", scope: "customers:read" });
  assert.match(reason(() => verifyServiceToken(`Bearer ${unk}`, lookup, opts)), /^401 unknown client/);
  assert.match(reason(() => verifyServiceToken(`Bearer ${good({ aud: "other" })}`, lookup, opts)), /^401 wrong audience/);
});

test("expired, future-dated and over-long tokens are refused", () => {
  const now = Math.floor(Date.now() / 1000);
  assert.match(reason(() => verifyServiceToken(`Bearer ${good({ iat: now - 400, exp: now - 100 })}`, lookup, opts)), /^401 token expired/);
  assert.match(reason(() => verifyServiceToken(`Bearer ${good({ iat: now + 600, exp: now + 700 })}`, lookup, opts)), /^401 token issued in the future/);
  assert.match(reason(() => verifyServiceToken(`Bearer ${good({ iat: now, exp: now + 3600 })}`, lookup, opts)), /^401 token lifetime/);
});

test("tenant and scope outside the client's grant are refused (403)", () => {
  assert.match(reason(() => verifyServiceToken(`Bearer ${good({ tenant_id: "tenant-b" })}`, lookup, opts)), /^403 client is not allowed/);
  assert.match(reason(() => verifyServiceToken(`Bearer ${good({ scope: "reports:run" })}`, lookup, opts)), /^403 scope reports:run/);
});

test("key rotation: every active key verifies; a removed key is refused", () => {
  const OLD = "old-rotation-key-000000000000000000";
  const NEW = "new-rotation-key-000000000000000000";
  const claims = { aud: "mymark-erp-adapter", tenant_id: "tenant-a", scope: "customers:read" };
  const overlap = (k: string) => (k === "c1" ? { secrets: [OLD, NEW], scopes: ["customers:read"], tenants: ["tenant-a"] } : undefined);
  const after = (k: string) => (k === "c1" ? { secrets: [NEW], scopes: ["customers:read"], tenants: ["tenant-a"] } : undefined);
  assert.equal(verifyServiceToken(`Bearer ${signServiceToken(OLD, "c1", claims)}`, overlap, opts).clientId, "c1");
  assert.equal(verifyServiceToken(`Bearer ${signServiceToken(NEW, "c1", claims)}`, overlap, opts).clientId, "c1");
  assert.match(reason(() => verifyServiceToken(`Bearer ${signServiceToken(OLD, "c1", claims)}`, after, opts)), /^401 bad token signature/);
});
