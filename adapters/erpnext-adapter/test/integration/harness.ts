// Integration harness: starts the real adapter against the live tenant-a / tenant-b ERPNext sites
// (provisioned by scripts/provision_tenant.py) plus a local signed-event subscriber.
// Secrets come from MYMARK_ADAPTER_SECRETS (default /root/.mymark-poc/adapter), never from git.
// Test-only client keys are generated there on first run (mode 600).

import http from "node:http";
import { existsSync, mkdtempSync, writeFileSync, readFileSync } from "node:fs";
import { randomBytes, createHmac, timingSafeEqual } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { ConfigSchema, type AdapterConfig } from "../../src/config.ts";
import { freshPgUrl } from "../helpers/stores.ts";
import { createAdapter, type AdapterApp } from "../../src/server.ts";
import { verifyAuditChain, verifyStoreChains } from "../../src/audit.ts";
import { signServiceToken } from "../../src/auth.ts";

export const SECRETS = process.env.MYMARK_ADAPTER_SECRETS ?? "/root/.mymark-poc/adapter";
export const PORT = 8790; // the port the provisioned ERPNext webhooks call
export const ALL_SCOPES = ["customers:read", "customers:write", "items:read", "sales-orders:read", "sales-orders:write", "invoices:read", "purchase-receipts:read", "purchase-invoices:read", "reports:run", "events:read"];

function ensureKey(name: string): string {
  const f = path.join(SECRETS, name);
  if (!existsSync(f)) writeFileSync(f, randomBytes(32).toString("base64url"), { mode: 0o600 });
  return readFileSync(f, "utf8").trim();
}

export interface Received {
  headers: http.IncomingHttpHeaders;
  body: string;
  validSignature: boolean;
}

export interface Harness {
  app: AdapterApp;
  storeKind: "sqlite" | "postgres";
  /** The config as a file (secret refs only, no values), for running scripts/outbox.ts against this adapter. */
  configPath: string;
  /** HTTP status the test subscriber answers with (204 normally; set 503 to simulate MyCuRe being down). */
  subscriberStatus: number;
  /** Stop the adapter and start a new instance on the same config, audit log and outbox file. */
  restart(): Promise<void>;
  base: string;
  auditPath: string;
  /** The audit trail from the configured sink (file or store). */
  audit(): Promise<AuditView>;
  received: Received[];
  token(client: string, tenant: string, scope?: string, ttl?: number): string;
  call(method: string, p: string, opts?: { token?: string; body?: unknown; headers?: Record<string, string>; raw?: string }): Promise<{ status: number; headers: http.IncomingHttpHeaders; json: any; text: string }>;
  stop(): Promise<void>;
}

/** Which audit sink the live suites use: ADAPTER_TEST_AUDIT=store (default, G8) or file. */
export const TEST_AUDIT = (process.env.ADAPTER_TEST_AUDIT ?? "store") as "file" | "store";

export interface AuditView {
  ok: boolean;
  records: number;
  entries: any[];
  /** Every stored record as text, for "no secrets in the audit" checks. */
  text: string;
}

/** Reads the audit trail of one adapter copy from its configured sink (after waiting for writes in flight). */
export async function readAudit(app: AdapterApp, auditLogPath: string, chain = app.instanceId): Promise<AuditView> {
  await app.audit.flush();
  if (app.audit.kind === "file") {
    const text = existsSync(auditLogPath) ? readFileSync(auditLogPath, "utf8") : "";
    const v = verifyAuditChain(auditLogPath);
    return { ok: v.ok, records: v.lines, entries: text.trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)), text };
  }
  const [check] = await verifyStoreChains(app.store, chain);
  const records: string[] = [];
  for (let after = 0; ; ) {
    const rows = await app.store.auditRead(chain, after, 1000);
    if (!rows.length) break;
    records.push(...rows.map((r) => r.record));
    after = rows.at(-1)!.seq;
  }
  return { ok: Boolean(check?.ok), records: records.length, entries: records.map((r) => JSON.parse(r)), text: records.join("\n") };
}

/** Which store the live suite runs on: ADAPTER_TEST_STORE=sqlite (default) or postgres. */
export const TEST_STORE = (process.env.ADAPTER_TEST_STORE ?? "sqlite") as "sqlite" | "postgres";

/**
 * Store config for a fresh, empty location. For Postgres the URL (with password) is handed over through an env
 * secret ref, exactly as production would use `env:` or `file:` refs; it is never written to a config file.
 */
export async function testStoreConfig(kind: "sqlite" | "postgres", dir: string): Promise<AdapterConfig["store"]> {
  if (kind === "sqlite") return { kind: "sqlite", path: path.join(dir, "state.sqlite") };
  const envName = "MYMARK_IT_PG_URL_" + randomBytes(4).toString("hex").toUpperCase();
  process.env[envName] = await freshPgUrl();
  return { kind: "postgres", urlRef: `env:${envName}`, poolMax: 5 };
}

/** Live ERPNext tenant config (via nginx TLS on 127.0.0.1). */
export const tenantConfig = (t: "a" | "b") => ({
  baseUrl: `https://tenant-${t}.localhost`,
  connectAddress: "127.0.0.1",
  caFile: "/etc/mymark-poc/myresoplan-poc.crt",
  company: t === "a" ? "Tenant A Manufacturing Ltd" : "Tenant B Retail Ltd",
  credentialsRef: `file:tenant-${t}-erp-api.json`,
  webhookSecretRef: `file:tenant-${t}-webhook-secret`,
});

export async function startHarness(opts: { store?: "sqlite" | "postgres" } = {}): Promise<Harness> {
  const keys = {
    mycure: ensureKey("client-mycure.key"),
    probe: ensureKey("client-test-probe.key"),
    readonlyA: ensureKey("client-test-readonly-a.key"),
    rotNew: ensureKey("client-test-rotation-new.key"),
    rotOld: ensureKey("client-test-rotation-old.key"),
    rotRetired: ensureKey("client-test-rotation-retired.key"),
    subscriber: ensureKey("subscriber-test.key"),
  };
  const received: Received[] = [];
  const state = { subscriberStatus: 204 };
  const sub = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      const ts = String(req.headers["x-mymark-timestamp"] ?? "");
      const expected = Buffer.from("v1=" + createHmac("sha256", keys.subscriber).update(`${ts}.${body}`).digest("hex"));
      const got = Buffer.from(String(req.headers["x-mymark-signature"] ?? ""));
      received.push({ headers: req.headers, body, validSignature: got.length === expected.length && timingSafeEqual(got, expected) });
      res.writeHead(state.subscriberStatus).end();
    });
  });
  await new Promise<void>((r) => sub.listen(0, "127.0.0.1", r));
  const subPort = (sub.address() as AddressInfo).port;

  const dir = mkdtempSync(path.join(tmpdir(), "adapter-it-"));
  const auditPath = path.join(dir, "audit.jsonl");
  const tenant = tenantConfig;
  const cfg = ConfigSchema.parse({
    listen: { host: "127.0.0.1", port: PORT },
    secretsDir: SECRETS,
    auditLogPath: auditPath,
    audit: { sink: TEST_AUDIT },
    store: await testStoreConfig(opts.store ?? TEST_STORE, dir),
    outbox: { pollMs: 200, retryBaseMs: 200, maxBackoffMs: 1000, maxAttempts: 50 },
    rateLimit: { capacity: 40, refillPerSec: 1 },
    tenants: {
      "tenant-a": tenant("a"),
      "tenant-b": tenant("b"),
      // Negative-path tenants: nothing listens on port 1; the second omits the CA so TLS must fail.
      "tenant-down": { ...tenant("a"), baseUrl: "http://tenant-a.localhost:1", caFile: undefined },
      "tenant-badtls": { ...tenant("a"), caFile: undefined },
    },
    clients: {
      mycure: { secretRefs: ["file:client-mycure.key"], scopes: ALL_SCOPES, tenants: ["tenant-a", "tenant-b", "tenant-down", "tenant-badtls"] },
      "test-probe": { secretRefs: ["file:client-test-probe.key"], scopes: ["customers:read"], tenants: ["tenant-a"] },
      "test-readonly-a": { secretRefs: ["file:client-test-readonly-a.key"], scopes: ["customers:read", "items:read"], tenants: ["tenant-a"] },
      // Rotation overlap: old and new keys both active; the retired key is no longer listed.
      "test-rotation": { secretRefs: ["file:client-test-rotation-old.key", "file:client-test-rotation-new.key"], scopes: ["customers:read"], tenants: ["tenant-a"] },
    },
    subscribers: [{ url: `http://127.0.0.1:${subPort}/events`, secretRef: "file:subscriber-test.key", tenants: ["tenant-a"] }],
  });
  const configPath = path.join(dir, "adapter.json");
  writeFileSync(configPath, JSON.stringify(cfg), { mode: 0o600 });
  let app = await createAdapter(cfg);
  await new Promise<void>((r) => app.server.listen(PORT, "127.0.0.1", r));
  const base = `http://127.0.0.1:${PORT}`;
  const secretFor: Record<string, string> = { mycure: keys.mycure, "test-probe": keys.probe, "test-readonly-a": keys.readonlyA, "test-rotation": keys.rotNew, "test-rotation:old": keys.rotOld, "test-rotation:retired": keys.rotRetired };

  return {
    get app() {
      return app;
    },
    storeKind: cfg.store.kind,
    configPath,
    get subscriberStatus() {
      return state.subscriberStatus;
    },
    set subscriberStatus(v: number) {
      state.subscriberStatus = v;
    },
    async restart() {
      await app.close();
      app = await createAdapter(cfg);
      await new Promise<void>((r) => app.server.listen(PORT, "127.0.0.1", r));
    },
    base,
    auditPath,
    audit: () => readAudit(app, auditPath),
    received,
    token(client, tenantId, scope = ALL_SCOPES.join(" "), ttl = 120) {
      return signServiceToken(secretFor[client] as string, client.split(":")[0] as string, { aud: "mymark-erp-adapter", tenant_id: tenantId, scope, sub: "it-user-1" }, ttl);
    },
    call(method, p, opts = {}) {
      return new Promise((resolve, reject) => {
        const payload = opts.raw ?? (opts.body === undefined ? undefined : JSON.stringify(opts.body));
        const req = http.request(
          base + p,
          {
            method,
            headers: {
              ...(opts.token ? { Authorization: `Bearer ${opts.token}` } : {}),
              ...(payload !== undefined ? { "Content-Type": "application/json" } : {}),
              ...opts.headers,
            },
          },
          (res) => {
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
              resolve({ status: res.statusCode ?? 0, headers: res.headers, json, text });
            });
          },
        );
        req.on("error", reject);
        req.end(payload);
      });
    },
    async stop() {
      await app.close();
      await new Promise<void>((r) => sub.close(() => r()));
    },
  };
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function waitFor<T>(fn: () => Promise<T | undefined> | T | undefined, timeoutMs: number, everyMs = 1000): Promise<T | undefined> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const v = await fn();
    if (v !== undefined && v !== false) return v;
    await sleep(everyMs);
  }
  return undefined;
}
