// Operator tool (scripts/outbox.ts), run as a real child process against both store backends.

import { after, test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { openStore, type AdapterStore, type StoreConfig } from "../../src/store.ts";
import { BACKENDS, PG_URL, dropTestSchemas } from "../helpers/stores.ts";

after(dropTestSchemas);

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const SECRETS = process.env.MYMARK_ADAPTER_SECRETS ?? "/root/.mymark-poc/adapter";
const URL_A = "http://127.0.0.1:1/a";
const allOutput: string[] = [];

function run(args: string[], env: Record<string, string>): Promise<{ code: number; out: string; err: string }> {
  return new Promise((resolve) => {
    execFile(process.execPath, ["--disable-warning=ExperimentalWarning", "scripts/outbox.ts", ...args], { cwd: ROOT, env: { PATH: process.env.PATH ?? "", ...env } }, (e, out, err) => {
      allOutput.push(out, err);
      resolve({ code: e ? ((e as { code?: number }).code ?? 1) : 0, out, err });
    });
  });
}

/** Writes a valid adapter config for this store. A Postgres URL goes through an env secret ref, as in production. */
function writeConfig(dir: string, loc: StoreConfig): { file: string; env: Record<string, string> } {
  const env: Record<string, string> = {};
  let store: unknown;
  if (loc.kind === "sqlite") store = { kind: "sqlite", path: loc.path };
  else {
    env.MYMARK_CLI_TEST_PG_URL = loc.url;
    store = { kind: "postgres", urlRef: "env:MYMARK_CLI_TEST_PG_URL", poolMax: 2 };
  }
  const tenant = (t: string) => ({ baseUrl: `https://${t}.localhost`, company: t, credentialsRef: `file:${t}-erp-api.json`, webhookSecretRef: `file:${t}-webhook-secret` });
  const cfg = {
    listen: {},
    secretsDir: SECRETS,
    auditLogPath: path.join(dir, "audit.jsonl"),
    store,
    rateLimit: {},
    tenants: { "tenant-a": tenant("tenant-a"), "tenant-b": tenant("tenant-b") },
    clients: {},
    subscribers: [{ url: URL_A, secretRef: "file:subscriber-test.key", tenants: ["tenant-a", "tenant-b"] }],
  };
  const file = path.join(dir, "adapter.json");
  writeFileSync(file, JSON.stringify(cfg));
  return { file, env: { ...env, ADAPTER_CONFIG: file } };
}

async function seed(s: AdapterStore) {
  const ids: string[] = [];
  for (const [tenant, name] of [["tenant-a", "C1"], ["tenant-a", "C2"], ["tenant-a", "C3"], ["tenant-b", "C4"]] as const) {
    const id = randomUUID();
    ids.push(id);
    await s.eventInsert({ id, tenantId: tenant, type: "erp.customer.updated", occurredAt: new Date().toISOString(), data: { erpDoctype: "Customer", erpName: name, mymarkRef: null } }, `fp-${id}`, [URL_A], 1000);
  }
  for (const d of await s.outboxClaim("seed", 1000, 60000, [URL_A], 10)) await s.outboxFinish(d.rid, "seed", "dead", 12, Date.parse("2026-12-19T10:00:00Z"), "connect ECONNREFUSED 127.0.0.1:3901", 2000);
  return ids;
}

for (const b of BACKENDS) {
  test(`[${b.name}] C1 operator tool: list, refusals, dry run, replay, actions record`, { skip: b.skip }, async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "cli-"));
    const loc = await b.location();
    const s = await openStore(loc);
    const ids = await seed(s);
    const { env } = writeConfig(dir, loc);

    const list = await run(["list-dead", "--json"], env);
    assert.equal(list.code, 0, list.err);
    assert.equal(JSON.parse(list.out).count, 4);
    const human = await run(["list-dead", "--tenant", "tenant-b"], env);
    assert.match(human.out, new RegExp(`^${ids[3]}  tenant-b  erp.customer.updated  Customer/C4  -> 127.0.0.1:1  attempts=12 replays=0  died=.*last_error=connect ECONNREFUSED 127.0.0.1:3901$`, "m"));
    assert.match(human.out, /^1 dead delivery$/m);

    const refusals: [string[], RegExp][] = [
      [["replay", "--operator", "ops", "--reason", "test"], /needs at least one filter/],
      [["replay", "--tenant", "tenant-zzz", "--operator", "ops", "--reason", "test"], /unknown tenant "tenant-zzz"/],
      [["replay", "--tenant", "tenant-a", "--reason", "test"], /--operator is required/],
      [["replay", "--tenant", "tenant-a", "--operator", "ops"], /--reason is required/],
      [["replay", "--tenant", "tenant-a", "--operator", "ops", "--reason", "test", "--since", "yesterday"], /--since must be an ISO date/],
      [["replay", "--event", "not-an-id", "--operator", "ops", "--reason", "test"], /is not an event ID/],
      [["replay", "--subscriber", "http://evil.example/", "--operator", "ops", "--reason", "test"], /configured subscriber URLs/],
      [["purge-dead", "--tenant", "tenant-a", "--operator", "ops", "--reason", "test"], /purge-dead needs --before/],
      [["delete-everything"], /^usage: outbox/],
      [["replay", "--tenant", "tenant-a", "--unknown-flag"], /Unknown option/],
    ];
    for (const [args, re] of refusals) {
      const r = await run(args, env);
      assert.notEqual(r.code, 0, `refused: ${args.join(" ")}`);
      assert.match(r.err, re, args.join(" "));
    }
    assert.deepEqual(await s.outboxStats(), { pending: 0, delivered: 0, dead: 4 }, "no refused command changed anything");

    const dry = await run(["replay", "--tenant", "tenant-a", "--operator", "ops-1", "--reason", "MyCuRe outage 2026-12-19"], env);
    assert.equal(dry.code, 0, dry.err);
    assert.match(dry.out, /^DRY RUN: 3 deliveries would be replayed\. Add --yes to do it\.$/m);
    assert.deepEqual(await s.outboxStats(), { pending: 0, delivered: 0, dead: 4 }, "dry run changed nothing");

    const real = await run(["replay", "--tenant", "tenant-a", "--operator", "ops-1", "--reason", "MyCuRe outage 2026-12-19", "--yes", "--json"], env);
    assert.equal(real.code, 0, real.err);
    const r = JSON.parse(real.out);
    assert.equal(r.dryRun, false);
    assert.deepEqual(r.rows.map((x: { eventId: string }) => x.eventId).sort(), ids.slice(0, 3).sort());
    assert.deepEqual(await s.outboxStats(), { pending: 3, delivered: 0, dead: 1 });

    const acts = JSON.parse((await run(["actions", "--json"], env)).out);
    assert.equal(acts.count, 1);
    assert.deepEqual({ ...acts.rows[0], at: "" }, { at: "", operator: "ops-1", reason: "MyCuRe outage 2026-12-19", command: "replay", filter: { tenants: ["tenant-a"] }, rows: 3 });

    const purge = await run(["purge-dead", "--tenant", "tenant-b", "--before", "2026-12-20", "--operator", "ops-1", "--reason", "re-sent by hand", "--yes"], env);
    assert.equal(purge.code, 0, purge.err);
    assert.match(purge.out, /^1 delivery purged\. Recorded in outbox_actions\.$/m);
    assert.equal((await s.outboxStats()).dead, 0);
    await s.close();
  });
}

test("[postgres] C2 the tool never prints the database URL or password, also when the connection fails", { skip: PG_URL ? false : "no Postgres test database" }, async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "cli-"));
  const password = decodeURIComponent(new URL(PG_URL!).password);
  const bad = new URL(PG_URL!);
  bad.port = "1"; // nothing listens there
  const { env } = writeConfig(dir, { kind: "postgres", url: bad.toString(), poolMax: 1 });
  const r = await run(["list-dead"], env);
  assert.equal(r.code, 1);
  assert.match(r.err, /^error: /);
  const everything = allOutput.join("\n");
  assert.ok(password.length >= 12);
  assert.ok(!everything.includes(password), "no password in any output of any run");
  assert.ok(!everything.includes(PG_URL!), "no database URL in any output");
});
