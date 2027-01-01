// HTTP layer: request ids, security headers, body limits, authentication, scopes, rate limiting,
// validation, error normalization and audit logging around the domain operations.

import http from "node:http";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { AdapterError, errorBody } from "./errors.ts";
import { AuthError, verifyServiceToken, type VerifiedToken } from "./auth.ts";
import { hostname } from "node:os";
import { openStore, type AdapterStore } from "./store.ts";
import { AuditLog, fallbackPathFor, StoreAuditLog, type AuditSink } from "./audit.ts";
import { ErpClient } from "./erp.ts";
import { Domain, ListQuery, CustomerCreate, PurchaseOrderCreate, SalesOrderCreate, ProcurementDocumentListQuery, ErpName, IdempotencyKey } from "./domain.ts";
import { ReportRunner, publicRun } from "./reports.ts";
import { EventHub, InboundEventSchema, verifyFrappeSignature } from "./webhooks.ts";
import { resolveErpCredentials, resolveSecret, type AdapterConfig } from "./config.ts";

const MAX_JSON_BYTES = 64 * 1024;
const MAX_WEBHOOK_BYTES = 256 * 1024;

interface Ctx {
  requestId: string;
  req: http.IncomingMessage;
  url: URL;
  params: Record<string, string>;
  auth?: VerifiedToken;
  body?: unknown;
  status?: number;
  target?: string;
  headers: Record<string, string>;
}

interface Route {
  method: string;
  pattern: RegExp;
  keys: string[];
  action: string;
  scope?: string; // undefined = no service token (health, webhooks)
  handler: (ctx: Ctx) => Promise<unknown>;
}

function route(method: string, path: string, action: string, scope: string | undefined, handler: Route["handler"]): Route {
  const keys: string[] = [];
  const pattern = new RegExp(
    "^" +
      path.replace(/:([a-zA-Z]+)/g, (_m, k: string) => {
        keys.push(k);
        return "([^/]+)";
      }) +
      "$",
  );
  return { method, pattern, keys, action, scope, handler };
}

function readBody(req: http.IncomingMessage, limit: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers["content-length"] ?? 0);
    if (declared > limit) return reject(new AdapterError(413, "PAYLOAD_TOO_LARGE", `Request body exceeds ${limit} bytes`));
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > limit) {
        reject(new AdapterError(413, "PAYLOAD_TOO_LARGE", `Request body exceeds ${limit} bytes`));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", () => reject(new AdapterError(400, "BAD_REQUEST", "Could not read the request body")));
  });
}

function parse<T extends z.ZodType>(schema: T, value: unknown, what: string): z.infer<T> {
  const r = schema.safeParse(value);
  if (!r.success) throw new AdapterError(400, "INVALID_INPUT", `Invalid ${what}`, { details: z.flattenError(r.error as z.ZodError<Record<string, unknown>>) });
  return r.data;
}

export interface AdapterApp {
  server: http.Server;
  events: EventHub;
  reports: ReportRunner;
  store: AdapterStore;
  audit: AuditSink;
  instanceId: string;
  close(): Promise<void>;
}

/** Opens the store named in the config (used by the server and by the operator tool). */
export function openAdapterStore(cfg: AdapterConfig, instanceId: string): Promise<AdapterStore> {
  return openStore(
    cfg.store.kind === "sqlite"
      ? { kind: "sqlite", path: cfg.store.path }
      : { kind: "postgres", url: resolveSecret(cfg.secretsDir, cfg.store.urlRef), caFile: cfg.store.caFile, poolMax: cfg.store.poolMax, applicationName: `mymark-erp-adapter ${instanceId}`.slice(0, 63) },
  );
}

export async function createAdapter(cfg: AdapterConfig): Promise<AdapterApp> {
  const instanceId = cfg.instanceId ?? `${hostname()}-${process.pid}`;
  const store = await openAdapterStore(cfg, instanceId);
  const audit: AuditSink = cfg.audit.sink === "store" ? new StoreAuditLog(store, instanceId, fallbackPathFor(cfg.auditLogPath)) : new AuditLog(cfg.auditLogPath);
  const reports = new ReportRunner(store);

  // Secrets are resolved once at start-up from the secrets directory; values live only in memory.
  const clientKeys = new Map(Object.entries(cfg.clients).map(([id, c]) => [id, { secrets: c.secretRefs.map((r) => resolveSecret(cfg.secretsDir, r)), scopes: c.scopes, tenants: c.tenants }]));
  const erps = new Map<string, ErpClient>();
  const webhookSecrets = new Map<string, string>();
  for (const [id, t] of Object.entries(cfg.tenants)) {
    erps.set(id, new ErpClient(t, resolveErpCredentials(cfg.secretsDir, t.credentialsRef)));
    webhookSecrets.set(id, resolveSecret(cfg.secretsDir, t.webhookSecretRef));
  }
  const events = new EventHub(
    store,
    cfg.subscribers.map((s) => ({ url: s.url, tenants: s.tenants, secret: resolveSecret(cfg.secretsDir, s.secretRef) })),
    (ev, sub, ok, detail) =>
      audit.write({ requestId: ev.id, tenantId: ev.tenantId, action: "event.deliver", target: `${ev.type} -> ${new URL(sub).host}`, outcome: ok ? "ok" : "error", status: ok ? 200 : 502, detail }),
    { ...cfg.outbox, instanceId },
  );

  // Tenant resolution: the ONLY input is the verified token's tenant_id.
  const tenantOf = (ctx: Ctx) => {
    const t = ctx.auth!.tenantId;
    const erp = erps.get(t);
    const tc = cfg.tenants[t];
    if (!erp || !tc) throw new AdapterError(403, "UNKNOWN_TENANT", "Tenant is not registered with this adapter");
    return { erp, domain: new Domain(erp, tc.company), company: tc.company };
  };
  const idemKey = (ctx: Ctx) => {
    const v = ctx.req.headers["idempotency-key"];
    if (typeof v !== "string") throw new AdapterError(400, "IDEMPOTENCY_KEY_REQUIRED", "Create requests need an Idempotency-Key header");
    return parse(IdempotencyKey, v, "Idempotency-Key");
  };
  const query = (ctx: Ctx) => Object.fromEntries(ctx.url.searchParams.entries());
  const param = (ctx: Ctx, k: string) => {
    let v: string;
    try {
      v = decodeURIComponent(ctx.params[k] ?? "");
    } catch {
      throw new AdapterError(400, "INVALID_INPUT", `Invalid ${k}`);
    }
    ctx.target = v;
    return parse(ErpName, v, k);
  };

  const routes: Route[] = [
    route("GET", "/health", "health", undefined, async () => ({ status: "ok" })),
    route("GET", "/erp/v1/customers", "customer.list", "customers:read", async (c) => tenantOf(c).domain.listCustomers(parse(ListQuery, query(c), "query"))),
    route("GET", "/erp/v1/customers/:id", "customer.get", "customers:read", async (c) => tenantOf(c).domain.getCustomer(param(c, "id"))),
    route("POST", "/erp/v1/customers", "customer.create", "customers:write", async (c) => {
      const key = idemKey(c);
      const r = await tenantOf(c).domain.createCustomer(key, parse(CustomerCreate, c.body, "customer"));
      c.status = r.replayed ? 200 : 201;
      c.target = String(r.customer.id);
      if (r.replayed) c.headers["Idempotent-Replayed"] = "true";
      return r.customer;
    }),
    route("GET", "/erp/v1/customers/:id/invoices", "invoice.list", "invoices:read", async (c) => tenantOf(c).domain.customerInvoices(param(c, "id"), parse(ListQuery, query(c), "query"))),
    route("GET", "/erp/v1/customers/:id/ar-summary", "invoice.ar_summary", "invoices:read", async (c) => tenantOf(c).domain.customerArSummary(param(c, "id"))),
    route("GET", "/erp/v1/items", "item.list", "items:read", async (c) => tenantOf(c).domain.listItems(parse(ListQuery, query(c), "query"))),
    route("GET", "/erp/v1/suppliers", "supplier.list", "suppliers:read", async (c) => tenantOf(c).domain.listSuppliers(parse(ListQuery, query(c), "query"))),
    route("GET", "/erp/v1/suppliers/:id", "supplier.get", "suppliers:read", async (c) => tenantOf(c).domain.getSupplier(param(c, "id"))),
    route("POST", "/erp/v1/purchase-orders", "purchase_order.draft_create", "purchase-orders:write", async (c) => {
      const key = idemKey(c);
      const r = await tenantOf(c).domain.createDraftPurchaseOrder(key, parse(PurchaseOrderCreate, c.body, "purchase order"));
      c.status = r.replayed ? 200 : 201;
      c.target = String(r.purchaseOrder.id);
      if (r.replayed) c.headers["Idempotent-Replayed"] = "true";
      return r.purchaseOrder;
    }),
    route("GET", "/erp/v1/purchase-orders/:id", "purchase_order.get", "purchase-orders:read", async (c) => tenantOf(c).domain.getPurchaseOrder(param(c, "id"))),
    route("GET", "/erp/v1/purchase-receipts", "purchase_receipt.list", "purchase-receipts:read", async (c) => tenantOf(c).domain.listPurchaseReceipts(parse(ProcurementDocumentListQuery, query(c), "query"))),
    route("GET", "/erp/v1/purchase-receipts/:id", "purchase_receipt.get", "purchase-receipts:read", async (c) => tenantOf(c).domain.getPurchaseReceipt(param(c, "id"))),
    route("GET", "/erp/v1/purchase-invoices", "purchase_invoice.list", "purchase-invoices:read", async (c) => tenantOf(c).domain.listPurchaseInvoices(parse(ProcurementDocumentListQuery, query(c), "query"))),
    route("GET", "/erp/v1/purchase-invoices/:id", "purchase_invoice.get", "purchase-invoices:read", async (c) => tenantOf(c).domain.getPurchaseInvoice(param(c, "id"))),
    route("POST", "/erp/v1/sales-orders", "sales_order.create", "sales-orders:write", async (c) => {
      const key = idemKey(c);
      const r = await tenantOf(c).domain.createSalesOrder(key, parse(SalesOrderCreate, c.body, "sales order"));
      c.status = r.replayed ? 200 : 201;
      c.target = String(r.salesOrder.id);
      if (r.replayed) c.headers["Idempotent-Replayed"] = "true";
      return r.salesOrder;
    }),
    route("GET", "/erp/v1/sales-orders/:id", "sales_order.get", "sales-orders:read", async (c) => tenantOf(c).domain.getSalesOrder(param(c, "id"))),
    route("POST", "/erp/v1/reports/:report/runs", "report.start", "reports:run", async (c) => {
      const t = tenantOf(c);
      const name = parse(z.string().regex(/^[a-z-]{1,60}$/), c.params.report, "report");
      const run = await reports.start(t.erp, c.auth!.tenantId, c.auth!.clientId, t.company, name, (c.body as { filters?: unknown } | undefined)?.filters);
      c.status = 202;
      c.target = run.runId;
      c.headers.Location = `/erp/v1/reports/runs/${run.runId}`;
      return publicRun(run);
    }),
    route("GET", "/erp/v1/reports/runs/:runId", "report.poll", "reports:run", async (c) => {
      c.target = c.params.runId;
      return publicRun(await reports.poll(tenantOf(c).erp, c.auth!.tenantId, c.params.runId ?? ""));
    }),
    route("GET", "/erp/v1/events", "event.list", "events:read", async (c) => {
      const after = c.url.searchParams.get("after") ?? undefined;
      return { data: await events.list(c.auth!.tenantId, after) };
    }),
    route("POST", "/erp/v1/webhooks/:tenant", "webhook.receive", undefined, async (c) => {
      const tenant = c.params.tenant ?? "";
      const secret = webhookSecrets.get(tenant);
      const raw = c.body as Buffer;
      // Unknown tenant and bad signature look identical to the caller.
      if (!secret || !verifyFrappeSignature(raw, c.req.headers["x-frappe-webhook-signature"] as string | undefined, secret))
        throw new AdapterError(401, "BAD_SIGNATURE", "Webhook signature verification failed");
      let json: unknown;
      try {
        json = JSON.parse(raw.toString("utf8"));
      } catch {
        throw new AdapterError(400, "INVALID_INPUT", "Webhook body is not JSON");
      }
      const ev = parse(InboundEventSchema, json, "webhook payload");
      c.target = `${ev.doctype}/${ev.name}`;
      const accepted = await events.accept(tenant, raw, ev);
      c.status = accepted ? 202 : 200;
      return { accepted: Boolean(accepted), duplicate: !accepted, eventId: accepted?.id };
    }),
  ];

  const server = http.createServer(async (req, res) => {
    const started = Date.now();
    const ctx: Ctx = { requestId: randomUUID(), req, url: new URL(req.url ?? "/", "http://adapter.invalid"), params: {}, headers: {} };
    res.setHeader("X-Request-Id", ctx.requestId);
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Content-Security-Policy", "default-src 'none'; frame-ancestors 'none'");
    res.setHeader("Referrer-Policy", "no-referrer");
    let action = "unknown";
    try {
      const candidates = routes.filter((r) => r.pattern.test(ctx.url.pathname));
      if (!candidates.length) throw new AdapterError(404, "NOT_FOUND", "No such endpoint");
      const r = candidates.find((x) => x.method === req.method);
      if (!r) throw new AdapterError(405, "METHOD_NOT_ALLOWED", "Method not allowed");
      action = r.action;
      const m = r.pattern.exec(ctx.url.pathname)!;
      r.keys.forEach((k, i) => (ctx.params[k] = m[i + 1] ?? ""));

      if (r.scope) {
        try {
          ctx.auth = verifyServiceToken(req.headers.authorization, (kid) => clientKeys.get(kid), { audience: cfg.audience, maxTtlSec: cfg.maxTokenTtlSec });
        } catch (e) {
          if (e instanceof AuthError) throw new AdapterError(e.status, e.status === 401 ? "UNAUTHENTICATED" : "FORBIDDEN", e.status === 401 ? "Authentication failed" : "Not permitted", { details: { reason: e.reason } });
          throw e;
        }
        if (!ctx.auth.scopes.has(r.scope)) throw new AdapterError(403, "INSUFFICIENT_SCOPE", `This endpoint needs scope ${r.scope}`);
        const rl = await store.rateTake(`${ctx.auth.tenantId}:${ctx.auth.clientId}`, cfg.rateLimit.capacity, cfg.rateLimit.refillPerSec);
        res.setHeader("RateLimit-Remaining", String(rl.remaining));
        if (!rl.allowed) throw new AdapterError(429, "RATE_LIMITED", "Too many requests", { retryAfterSec: rl.retryAfterSec });
      }
      if (req.method === "POST") {
        const isWebhook = r.action === "webhook.receive";
        const ctype = String(req.headers["content-type"] ?? "");
        if (!ctype.toLowerCase().startsWith("application/json")) throw new AdapterError(415, "UNSUPPORTED_MEDIA_TYPE", "Content-Type must be application/json");
        const raw = await readBody(req, isWebhook ? MAX_WEBHOOK_BYTES : MAX_JSON_BYTES);
        if (isWebhook) ctx.body = raw;
        else {
          try {
            ctx.body = raw.length ? JSON.parse(raw.toString("utf8")) : {};
          } catch {
            throw new AdapterError(400, "INVALID_JSON", "Request body is not valid JSON");
          }
        }
      }
      const out = await r.handler(ctx);
      const status = ctx.status ?? 200;
      for (const [k, v] of Object.entries(ctx.headers)) res.setHeader(k, v);
      res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify(out));
      if (action !== "health")
        audit.write({ requestId: ctx.requestId, clientId: ctx.auth?.clientId, subject: ctx.auth?.subject, tenantId: ctx.auth?.tenantId ?? (action === "webhook.receive" ? ctx.params.tenant : undefined), action, target: ctx.target, outcome: "ok", status, latencyMs: Date.now() - started });
    } catch (e) {
      const err =
        e instanceof AdapterError ? e : new AdapterError(500, "INTERNAL", "Internal adapter error");
      if (!(e instanceof AdapterError)) console.error(`[${ctx.requestId}]`, e); // operator log only, never the response
      if (err.retryAfterSec) res.setHeader("Retry-After", String(err.retryAfterSec));
      if (!res.headersSent) {
        res.writeHead(err.status, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify(errorBody(err, ctx.requestId)));
      }
      const outcome = err.status === 401 || err.status === 403 || err.status === 429 ? "denied" : err.status < 500 ? "rejected" : "error";
      audit.write({
        requestId: ctx.requestId,
        clientId: ctx.auth?.clientId,
        subject: ctx.auth?.subject,
        tenantId: ctx.auth?.tenantId ?? (action === "webhook.receive" ? ctx.params.tenant?.slice(0, 63) : undefined),
        action,
        target: ctx.target?.slice(0, 200),
        outcome,
        status: err.status,
        code: err.code,
        latencyMs: Date.now() - started,
        detail: (err.details as { reason?: string } | undefined)?.reason,
      });
    }
  });
  server.headersTimeout = 15000;
  server.requestTimeout = 60000;

  return {
    server,
    events,
    reports,
    store,
    audit,
    instanceId,
    async close() {
      await new Promise<void>((r) => server.close(() => r()));
      await reports.drain();
      await events.close();
      await audit.flush();
      await store.close();
      for (const e of erps.values()) e.close();
    },
  };
}
