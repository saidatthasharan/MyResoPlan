// Configuration: tenant registry (tenant -> ERPNext site), calling clients, event subscribers.
// The config file holds only REFERENCES to secrets ("file:<name>" inside the secrets directory,
// or "env:<VAR>"). Secret values are never stored in the config file or the repository.

import { readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { z } from "zod";

const ref = z.string().regex(/^(file:[A-Za-z0-9._-]+|env:[A-Z][A-Z0-9_]*)$/, "secret refs are file:<name> or env:<VAR>");

const TenantSchema = z.strictObject({
  /** ERPNext site URL, e.g. https://tenant-a.localhost. The host is sent as Host header and TLS SNI. */
  baseUrl: z.url({ protocol: /^https?$/ }),
  /** Optional address to connect to instead of resolving the base URL host (e.g. 127.0.0.1 behind nginx). */
  connectAddress: z.string().min(1).optional(),
  /** Optional CA certificate file to trust for this site's TLS certificate. */
  caFile: z.string().min(1).optional(),
  /** The ERPNext Company this tenant's data belongs to; injected server-side, never taken from callers. */
  company: z.string().min(1),
  /** JSON {"api_key","api_secret"} of the tenant's least-privilege ERPNext API user. */
  credentialsRef: ref,
  /** Shared secret ERPNext uses to sign webhooks for this tenant. */
  webhookSecretRef: ref,
  timeoutMs: z.number().int().min(1000).max(120000).default(15000),
});

const ClientSchema = z.strictObject({
  /**
   * HS256 key(s) that verify this client's service tokens. Up to 3 may be active at once, so a key is
   * rotated without downtime: add the new ref, move the client to it, then remove the old ref.
   * Use a separate client id (and key) per environment, e.g. "mycure-staging" and "mycure-prod".
   */
  secretRefs: z.array(ref).min(1).max(3),
  scopes: z.array(z.string().regex(/^[a-z-]+:(read|write|run)$/)).min(1),
  /** Tenants this client may act for. A request still names exactly one tenant, in the verified token. */
  tenants: z.array(z.string()).min(1),
});

const SubscriberSchema = z.strictObject({
  url: z.url({ protocol: /^https?$/ }),
  secretRef: ref,
  tenants: z.array(z.string()).min(1),
});

export const ConfigSchema = z.strictObject({
  listen: z.strictObject({ host: z.string().default("127.0.0.1"), port: z.number().int().min(0).max(65535).default(8790) }),
  audience: z.string().min(1).default("mymark-erp-adapter"),
  maxTokenTtlSec: z.number().int().min(30).max(3600).default(300),
  secretsDir: z.string().min(1),
  /** The audit file (file sink), or the base name of the fallback file "<auditLogPath>.fallback" (store sink). */
  auditLogPath: z.string().min(1),
  /**
   * Audit sink (G8). file: one JSON-lines file per copy (default, unchanged behaviour). store: rows in the store's
   * append-only audit_log table; on Postgres all copies write to one central table, one chain per instanceId.
   */
  audit: z.strictObject({ sink: z.enum(["file", "store"]).default("file") }).prefault({}),
  /**
   * Shared state (G1): report runs, events, outbox, dedupe and, for postgres, rate limits.
   * sqlite: one adapter copy per file. postgres: any number of copies; the database belongs to the adapter alone.
   */
  store: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("sqlite"), path: z.string().min(1) }),
    z.strictObject({
      kind: z.literal("postgres"),
      /** Secret ref to a postgres:// URL that includes the password. */
      urlRef: ref,
      /** CA certificate for TLS to the database; when set, the server certificate is verified. */
      caFile: z.string().min(1).optional(),
      poolMax: z.number().int().min(1).max(100).default(10),
    }),
  ]),
  /** Names this copy in outbox leases and logs. Default: hostname-pid. */
  instanceId: z.string().regex(/^[A-Za-z0-9._:-]{1,100}$/).optional(),
  outbox: z
    .strictObject({
      pollMs: z.number().int().min(50).max(60000).default(1000),
      retryBaseMs: z.number().int().min(10).max(600000).default(1000),
      maxBackoffMs: z.number().int().min(10).max(3600000).default(300000),
      maxAttempts: z.number().int().min(1).max(100).default(12),
      retentionDays: z.number().int().min(1).max(365).default(7),
    })
    .prefault({}),
  rateLimit: z.strictObject({ capacity: z.number().int().min(1).default(60), refillPerSec: z.number().positive().default(1) }),
  tenants: z.record(z.string().regex(/^[a-z0-9-]{1,63}$/), TenantSchema),
  clients: z.record(z.string().regex(/^[a-z0-9-]{1,63}$/), ClientSchema),
  subscribers: z.array(SubscriberSchema).default([]),
});

export type AdapterConfig = z.infer<typeof ConfigSchema>;
export type TenantConfig = z.infer<typeof TenantSchema>;
export type ClientConfig = z.infer<typeof ClientSchema>;

export function loadConfig(file: string): AdapterConfig {
  const cfg = ConfigSchema.parse(JSON.parse(readFileSync(file, "utf8")));
  for (const [id, c] of Object.entries(cfg.clients))
    for (const t of c.tenants) if (!cfg.tenants[t]) throw new Error(`client ${id} lists unknown tenant ${t}`);
  for (const s of cfg.subscribers)
    for (const t of s.tenants) if (!cfg.tenants[t]) throw new Error(`subscriber ${s.url} lists unknown tenant ${t}`);
  return cfg;
}

/** Resolve a secret reference. File refs must stay inside secretsDir (no path traversal, no symlink escape). */
export function resolveSecret(secretsDir: string, secretRef: string): string {
  if (secretRef.startsWith("env:")) {
    const v = process.env[secretRef.slice(4)];
    if (!v) throw new Error(`secret ${secretRef} is not set`);
    return v.trim();
  }
  const name = secretRef.slice(5);
  const root = realpathSync(secretsDir);
  const full = realpathSync(path.join(root, name));
  if (path.dirname(full) !== root) throw new Error(`secret ${secretRef} resolves outside the secrets directory`);
  return readFileSync(full, "utf8").trim();
}

export interface ErpCredentials {
  apiKey: string;
  apiSecret: string;
}

export function resolveErpCredentials(secretsDir: string, secretRef: string): ErpCredentials {
  const parsed = z
    .object({ api_key: z.string().min(5), api_secret: z.string().min(5) })
    .parse(JSON.parse(resolveSecret(secretsDir, secretRef)));
  return { apiKey: parsed.api_key, apiSecret: parsed.api_secret };
}
