// Minimal ERPNext REST client: one instance per tenant site, authenticated with that tenant's own
// least-privilege API key. Uses node:http(s) directly so the Host header / TLS SNI can name the site
// while the TCP connection goes to connectAddress (site-per-tenant behind one nginx).

import http from "node:http";
import https from "node:https";
import { readFileSync } from "node:fs";
import { AdapterError, fromErp } from "./errors.ts";
import type { ErpCredentials, TenantConfig } from "./config.ts";

const MAX_RESPONSE_BYTES = 20 * 1024 * 1024;

export type Filter = [string, string, unknown];

export class ErpClient {
  private readonly url: URL;
  private readonly agent: http.Agent;
  private readonly authHeader: string;
  private readonly connectAddress?: string;
  private readonly timeoutMs: number;
  private readonly ca?: Buffer;

  constructor(tenant: TenantConfig, creds: ErpCredentials) {
    this.url = new URL(tenant.baseUrl);
    this.connectAddress = tenant.connectAddress;
    this.timeoutMs = tenant.timeoutMs;
    this.ca = tenant.caFile ? readFileSync(tenant.caFile) : undefined;
    this.authHeader = `token ${creds.apiKey}:${creds.apiSecret}`;
    this.agent =
      this.url.protocol === "https:"
        ? new https.Agent({ keepAlive: true, maxSockets: 16, ca: this.ca })
        : new http.Agent({ keepAlive: true, maxSockets: 16 });
  }

  request(method: "GET" | "POST" | "PUT", apiPath: string, opts: { query?: Record<string, string>; body?: unknown } = {}): Promise<unknown> {
    const qs = opts.query ? "?" + new URLSearchParams(opts.query).toString() : "";
    const payload = opts.body === undefined ? undefined : Buffer.from(JSON.stringify(opts.body));
    const isHttps = this.url.protocol === "https:";
    const reqOpts: https.RequestOptions = {
      method,
      host: this.connectAddress ?? this.url.hostname,
      port: this.url.port || (isHttps ? 443 : 80),
      path: apiPath + qs,
      agent: this.agent,
      servername: isHttps ? this.url.hostname : undefined,
      headers: {
        Host: this.url.host,
        Authorization: this.authHeader,
        Accept: "application/json",
        ...(payload ? { "Content-Type": "application/json", "Content-Length": String(payload.length) } : {}),
      },
      timeout: this.timeoutMs,
    };
    const lib = isHttps ? https : http;
    return new Promise((resolve, reject) => {
      const req = lib.request(reqOpts, (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on("data", (c: Buffer) => {
          size += c.length;
          if (size > MAX_RESPONSE_BYTES) {
            req.destroy();
            reject(new AdapterError(502, "UPSTREAM_TOO_LARGE", "The ERP response exceeded the adapter's size limit"));
            return;
          }
          chunks.push(c);
        });
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let body: unknown = undefined;
          try {
            body = text ? JSON.parse(text) : undefined;
          } catch {
            body = undefined;
          }
          const status = res.statusCode ?? 502;
          if (status >= 200 && status < 300) {
            if (body === undefined) return reject(new AdapterError(502, "UPSTREAM_ERROR", "The ERP returned a non-JSON response"));
            return resolve(body);
          }
          reject(fromErp(status, body));
        });
        res.on("error", () => reject(new AdapterError(502, "UPSTREAM_ERROR", "The ERP connection failed mid-response")));
      });
      req.on("timeout", () => {
        req.destroy();
        reject(new AdapterError(504, "UPSTREAM_TIMEOUT", "The ERP did not answer in time"));
      });
      req.on("error", (e: NodeJS.ErrnoException) => {
        if (e instanceof AdapterError) return reject(e);
        if (e.code === "ECONNREFUSED" || e.code === "ENOTFOUND" || e.code === "EHOSTUNREACH" || e.code === "ECONNRESET")
          return reject(new AdapterError(503, "UPSTREAM_UNAVAILABLE", "The ERP for this tenant is unreachable"));
        if (typeof e.code === "string" && (e.code.startsWith("ERR_TLS") || e.code.includes("CERT")))
          return reject(new AdapterError(502, "UPSTREAM_TLS", "The ERP's TLS certificate could not be verified"));
        reject(new AdapterError(502, "UPSTREAM_ERROR", "The ERP request failed"));
      });
      if (payload) req.write(payload);
      req.end();
    });
  }

  async getList(doctype: string, o: { fields: string[]; filters?: Filter[]; limit?: number; start?: number; orderBy?: string }) {
    const query: Record<string, string> = {
      fields: JSON.stringify(o.fields),
      limit_page_length: String(o.limit ?? 20),
      limit_start: String(o.start ?? 0),
    };
    if (o.filters?.length) query.filters = JSON.stringify(o.filters);
    if (o.orderBy) query.order_by = o.orderBy;
    const res = (await this.request("GET", `/api/resource/${encodeURIComponent(doctype)}`, { query })) as { data: Record<string, unknown>[] };
    return res.data;
  }

  async getDoc(doctype: string, name: string) {
    const res = (await this.request("GET", `/api/resource/${encodeURIComponent(doctype)}/${encodeURIComponent(name)}`)) as {
      data: Record<string, unknown>;
    };
    return res.data;
  }

  async insert(doctype: string, doc: Record<string, unknown>) {
    const res = (await this.request("POST", `/api/resource/${encodeURIComponent(doctype)}`, { body: doc })) as { data: Record<string, unknown> };
    return res.data;
  }

  async call(method: string, args: Record<string, unknown>) {
    const res = (await this.request("POST", `/api/method/${method}`, { body: args })) as { message: unknown };
    return res.message;
  }

  close() {
    this.agent.destroy();
  }
}
