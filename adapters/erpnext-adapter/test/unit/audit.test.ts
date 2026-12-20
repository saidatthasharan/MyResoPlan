// Central audit (G8): the store sink on SQLite and Postgres, the file sink, and the operator tool's checks.

import { after, test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import pg from "pg";
import { AuditLog, StoreAuditLog, verifyAuditChain, verifyStoreChains, type AuditEntry } from "../../src/audit.ts";
import { openStore, type StoreConfig } from "../../src/store.ts";
import { MIGRATIONS } from "../../src/store-postgres.ts";
import { BACKENDS, dropTestSchemas } from "../helpers/stores.ts";

after(dropTestSchemas);

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const entry = (i: number, tenantId = "tenant-a"): AuditEntry => ({ requestId: `req-${i}`, clientId: "mycure-poc", subject: "svc", tenantId, action: "customers.list", outcome: "ok", status: 200, latencyMs: i % 50 });

/** Raw SQL against a store location, bypassing the adapter (as an attacker with database access would). */
async function raw(loc: StoreConfig, sql: string): Promise<void> {
  if (loc.kind === "sqlite") {
    const db = new DatabaseSync(loc.path);
    try {
      db.exec(sql);
    } finally {
      db.close();
    }
  } else {
    const c = new pg.Client({ connectionString: loc.url });
    await c.connect();
    try {
      await c.query(sql);
    } finally {
      await c.end();
    }
  }
}

function cli(args: string[]): Promise<{ code: number; out: string }> {
  return new Promise((resolve) => {
    execFile(process.execPath, ["--disable-warning=ExperimentalWarning", "scripts/audit.ts", ...args], { cwd: ROOT, env: { PATH: process.env.PATH ?? "" } }, (e, out, err) => {
      resolve({ code: e ? ((e as { code?: number }).code ?? 1) : 0, out: out + err });
    });
  });
}

for (const b of BACKENDS) {
  const t = (name: string, fn: () => Promise<void>) => test(`[${b.name}] ${name}`, { skip: b.skip }, fn);

  t("AU1 1,000 records through the store sink form one intact chain", async () => {
    const loc = await b.location();
    const s = await openStore(loc);
    const sink = new StoreAuditLog(s, "copy-1", path.join(mkdtempSync(path.join(tmpdir(), "audit-")), "a.jsonl.fallback"));
    for (let i = 1; i <= 1000; i++) sink.write(entry(i));
    await sink.flush();
    const [c] = await verifyStoreChains(s);
    assert.equal(c?.ok, true, c?.problem);
    assert.equal(c?.records, 1000);
    assert.equal(c?.headSeq, 1000);
    const [first] = await s.auditRead("copy-1", 0, 1);
    const rec = JSON.parse(first!.record) as Record<string, unknown>;
    assert.equal(rec.chain, "copy-1");
    assert.equal(rec.seq, 1);
    assert.equal(rec.prev, "0".repeat(64));
    await s.close();
  });

  t("AU2/AU3 an edited, deleted or truncated record is found (database protection bypassed for the test)", async () => {
    const loc = await b.location();
    const s = await openStore(loc);
    for (let i = 1; i <= 20; i++) await s.auditAppend("copy-1", new Date().toISOString(), entry(i));
    await s.close();
    // To simulate an attacker who has removed the protection, drop the triggers first.
    const unprotect =
      loc.kind === "sqlite"
        ? "DROP TRIGGER audit_log_no_update; DROP TRIGGER audit_log_no_delete;"
        : "ALTER TABLE audit_log DISABLE TRIGGER USER; GRANT UPDATE, DELETE ON audit_log TO CURRENT_USER;";
    await raw(loc, unprotect);
    await raw(loc, "UPDATE audit_log SET record = replace(record, '\"status\":200', '\"status\":403') WHERE chain = 'copy-1' AND seq = 7");
    let s2 = await openStore(loc);
    let [c] = await verifyStoreChains(s2);
    assert.equal(c?.ok, false);
    assert.equal(c?.brokenAt, 7, "edit found at record 7");
    assert.match(c?.problem ?? "", /changed/);
    await s2.close();

    const loc2 = await b.location();
    const s3 = await openStore(loc2);
    for (let i = 1; i <= 20; i++) await s3.auditAppend("copy-1", new Date().toISOString(), entry(i));
    await s3.close();
    await raw(loc2, unprotect);
    await raw(loc2, "DELETE FROM audit_log WHERE chain = 'copy-1' AND seq = 12");
    s2 = await openStore(loc2);
    [c] = await verifyStoreChains(s2);
    assert.equal(c?.ok, false);
    assert.equal(c?.brokenAt, 12, "deletion found at record 12");
    await s2.close();

    // Deleting the last records is found through the head row.
    await raw(loc2, "DELETE FROM audit_log WHERE chain = 'copy-1' AND seq >= 11");
    s2 = await openStore(loc2);
    [c] = await verifyStoreChains(s2);
    assert.equal(c?.ok, false);
    assert.match(c?.problem ?? "", /missing/);
    await s2.close();
  });

  t("AU4 the database refuses UPDATE and DELETE on audit_log (and TRUNCATE on Postgres)", async () => {
    const loc = await b.location();
    const s = await openStore(loc);
    await s.auditAppend("copy-1", new Date().toISOString(), entry(1));
    await s.close();
    const refused = /append-only|permission denied/;
    await assert.rejects(raw(loc, "UPDATE audit_log SET action = 'x'"), refused);
    await assert.rejects(raw(loc, "DELETE FROM audit_log"), refused);
    if (loc.kind === "postgres") await assert.rejects(raw(loc, "TRUNCATE audit_log"), refused);
    const s2 = await openStore(loc);
    const [c] = await verifyStoreChains(s2);
    assert.equal(c?.ok, true);
    assert.equal(c?.records, 1, "the record is still there");
    await s2.close();
  });

  t("AU5 two copies writing to one chain at once still give one linear, intact chain; separate chains stay separate", async () => {
    const loc = await b.location();
    const s1 = await openStore(loc);
    const s2 = await openStore(loc);
    await Promise.all(Array.from({ length: 200 }, (_, i) => (i % 2 ? s2 : s1).auditAppend("shared", new Date().toISOString(), entry(i))));
    await Promise.all(Array.from({ length: 50 }, (_, i) => (i % 2 ? s2.auditAppend("copy-b", new Date().toISOString(), entry(i)) : s1.auditAppend("copy-a", new Date().toISOString(), entry(i)))));
    const checks = await verifyStoreChains(s1);
    assert.deepEqual(
      checks.map((c) => [c.chain, c.ok, c.records]),
      [
        ["copy-a", true, 25],
        ["copy-b", true, 25],
        ["shared", true, 200],
      ],
    );
    assert.equal((await verifyStoreChains(s2, "shared"))[0]?.ok, true, "a single chain can be checked");
    await s1.close();
    await s2.close();
  });

  t("AU7 store unavailable: the record goes to the fallback file, the caller is not failed", async () => {
    const loc = await b.location();
    const s = await openStore(loc);
    const dir = mkdtempSync(path.join(tmpdir(), "audit-"));
    const fallback = path.join(dir, "audit.jsonl.fallback");
    const sink = new StoreAuditLog(s, "copy-1", fallback);
    sink.write(entry(1));
    await sink.flush();
    await s.close(); // the store goes away
    const errors: string[] = [];
    const orig = console.error;
    console.error = (m: string) => errors.push(m);
    try {
      assert.doesNotThrow(() => sink.write(entry(2)));
      sink.write(entry(3));
      await sink.flush();
    } finally {
      console.error = orig;
    }
    assert.ok(existsSync(fallback));
    const lines = readFileSync(fallback, "utf8").trim().split("\n");
    assert.deepEqual(lines.map((l) => (JSON.parse(l) as { requestId: string }).requestId), ["req-2", "req-3"]);
    assert.equal(verifyAuditChain(fallback).ok, true, "the fallback file is itself a chain");
    assert.equal(errors.length, 2);
    assert.ok(errors.every((m) => /store write failed/.test(m) && !/postgres:\/\//.test(m)), "no database URL in the error log");
  });

  t("AU8 no tokens or secrets are stored: only the audit fields", async () => {
    const loc = await b.location();
    const s = await openStore(loc);
    const sink = new StoreAuditLog(s, "copy-1", path.join(mkdtempSync(path.join(tmpdir(), "audit-")), "f"));
    sink.write({ ...entry(1), outcome: "denied", status: 401, code: "INVALID_TOKEN", detail: "signature" });
    await sink.flush();
    const [r] = await s.auditRead("copy-1", 0, 10);
    const keys = Object.keys(JSON.parse(r!.record) as object).sort();
    assert.deepEqual(keys, ["action", "chain", "clientId", "code", "detail", "latencyMs", "outcome", "prev", "requestId", "seq", "status", "subject", "tenantId", "ts"]);
    assert.ok(!/eyJ[A-Za-z0-9_-]{10,}\./.test(r!.record), "no JWT");
    await s.close();
  });
}

const pgBackend = BACKENDS.find((x) => x.name === "postgres")!;

test("[postgres] AU6 a schema-2 database (G1 + replay) upgrades to schema 3; outbox and runs are kept", { skip: pgBackend.skip }, async () => {
  const loc = await pgBackend.location();
  if (loc.kind !== "postgres") throw new Error("unreachable");
  const c = new pg.Client({ connectionString: loc.url });
  await c.connect();
  await c.query("CREATE TABLE adapter_schema (version INTEGER NOT NULL); INSERT INTO adapter_schema VALUES (2);");
  await c.query(MIGRATIONS[0] as string);
  await c.query(MIGRATIONS[1] as string);
  await c.query("INSERT INTO events VALUES (1, 'ev-s2', 'tenant-a', 'erp.customer.created', '2026-12-20T00:00:00Z', '{\"erpDoctype\":\"Customer\",\"erpName\":\"X\",\"mymarkRef\":null}', 'fp-s2', 1)");
  await c.query("INSERT INTO outbox (event_id, subscriber_url, status, next_attempt_ms, updated_ms) VALUES ('ev-s2', 'http://127.0.0.1:1/a', 'pending', 1, 1)");
  await c.query("INSERT INTO report_runs VALUES ('r1', 'tenant-a', '{\"runId\":\"r1\"}', 1, 1)");
  const s = await openStore(loc);
  assert.deepEqual((await c.query("SELECT version FROM adapter_schema")).rows, [{ version: 3 }]);
  await c.end();
  assert.equal((await s.outboxStats()).pending, 1);
  assert.equal((await s.runGet("r1"))?.run.runId, "r1");
  await s.auditAppend("copy-1", new Date().toISOString(), entry(1));
  assert.equal((await verifyStoreChains(s))[0]?.ok, true);
  await s.close();
});

test("[sqlite] AU6 a schema-3 file upgrades to schema 4; outbox rows are kept", async () => {
  const loc = await BACKENDS[0]!.location();
  if (loc.kind !== "sqlite") throw new Error("unreachable");
  const s = await openStore(loc);
  await s.eventInsert({ id: "ev-1", tenantId: "tenant-a", type: "erp.customer.created", occurredAt: "2026-12-20T00:00:00Z", data: { erpDoctype: "Customer", erpName: "X", mymarkRef: null } }, "fp-1", ["http://127.0.0.1:1/a"], 1);
  await s.close();
  await raw(loc, "DROP TRIGGER audit_log_no_update; DROP TRIGGER audit_log_no_delete; DROP TABLE audit_log; DROP TABLE audit_heads; PRAGMA user_version = 3;");
  const s2 = await openStore(loc);
  const db = new DatabaseSync(loc.path, { readOnly: true });
  assert.equal((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, 4);
  db.close();
  assert.equal((await s2.outboxStats()).pending, 1);
  await s2.auditAppend("copy-1", new Date().toISOString(), entry(1));
  assert.equal((await verifyStoreChains(s2))[0]?.ok, true);
  await s2.close();
});

test("AU9 the file sink writes exactly the original format", async () => {
  const file = path.join(mkdtempSync(path.join(tmpdir(), "audit-")), "audit.jsonl");
  const log = new AuditLog(file);
  log.write(entry(1));
  log.write(entry(2));
  const lines = readFileSync(file, "utf8").trim().split("\n");
  let prev = "0".repeat(64);
  for (const l of lines) {
    const { hash, ...record } = JSON.parse(l) as Record<string, unknown> & { hash: string };
    assert.equal(Object.keys(JSON.parse(l) as object).at(-1), "hash", "hash is the last field");
    assert.equal(record.prev, prev);
    assert.equal(hash, createHash("sha256").update(prev + JSON.stringify(record)).digest("hex"), "same hash rule as before G8");
    prev = hash;
  }
  const reopened = new AuditLog(file); // continues the chain after a restart
  reopened.write(entry(3));
  assert.deepEqual(verifyAuditChain(file), { ok: true, lines: 3, brokenAt: 0 });
});

test("AU10 operator tool: verify exits 0 on an intact file and 1 after an edit; heads prints the last hash", async () => {
  const file = path.join(mkdtempSync(path.join(tmpdir(), "audit-")), "audit.jsonl");
  const log = new AuditLog(file);
  for (let i = 1; i <= 5; i++) log.write(entry(i));
  const ok = await cli(["verify", "--file", file]);
  assert.equal(ok.code, 0, ok.out);
  assert.match(ok.out, /5 records, intact/);
  assert.match(ok.out, /^1 chains intact$/m);
  const heads = await cli(["heads", "--file", file, "--json"]);
  const last = (JSON.parse(readFileSync(file, "utf8").trim().split("\n").at(-1)!) as { hash: string }).hash;
  assert.equal((JSON.parse(heads.out) as { heads: { hash: string }[] }).heads[0]?.hash, last);
  const text = readFileSync(file, "utf8").replace('"requestId":"req-3"', '"requestId":"req-X"');
  (await import("node:fs")).writeFileSync(file, text);
  const bad = await cli(["verify", "--file", file]);
  assert.equal(bad.code, 1, bad.out);
  assert.match(bad.out, /BROKEN at 3/);
  assert.equal((await cli(["verify"])).code, 2, "no config and no --file is a usage error");
});
