# Phase 7 · Priority 2: MyMark ERPNext adapter

**Status: implemented and tested against the live POC sites.**
- Unit tests: 14/14 pass.
- Integration tests (live tenant-a and tenant-b, through nginx TLS): 16/16 pass, run twice.
- `npm audit`: 0 vulnerabilities.
- Type check: 0 errors.

Evidence: `poc/evidence/phase-7/adapter-test-runs.txt` and `poc/evidence/phase-7/adapter-audit-summary.json`.

Code: `adapters/erpnext-adapter/`. It implements the Phase 2 contract (`docs/phase-2/architecture.md` §3–4).

## 1. What it is

The adapter is a separate MyMark service. Other MyMark products (MyCuRe first) call it instead of calling ERPNext directly.

| Property | Value |
|---|---|
| Language / runtime | TypeScript on Node 22. Node runs the `.ts` files directly; nothing is built. |
| Runtime dependencies | One: `zod` 4.6.7, for input validation. HTTP, crypto and TLS come from Node's standard library. |
| Talks to ERPNext through | ERPNext's REST API only (`/api/resource`, `/api/method`). |
| ERPNext code inside | None. Nothing from Frappe or ERPNext is imported, copied or bundled. |
| Deployable separately | Yes: its own `package.json`, its own process (`ADAPTER_CONFIG=… node src/main.ts`) and its own config. |
| Licence | `UNLICENSED` (MyMark proprietary). It reaches ERPNext only over the network. |

## 2. How each requirement is met

| Requirement | How | Tested by |
|---|---|---|
| Tenant-to-site resolution | The config registry maps `tenant_id → {baseUrl, company, credentialsRef, webhookSecretRef}`. The tenant comes **only** from the verified token. The adapter connects to the site over TLS: the Host header and SNI name the site, and the CA file is pinned. The tenant's ERPNext Company is added on the server side; callers cannot choose it. | T05–T07, T09, T10, T12 |
| Per-tenant API credentials | Each site has its own least-privilege API user (`mymark.adapter@<tenant>.example.com`) and its own key. Keys are stored in the secrets directory (`/root/.mymark-poc/adapter/`, mode 600), never in git, and the config refers to them only by reference (`file:` / `env:`). A reference cannot escape the secrets directory, including through symlinks. | Unit "secret refs"; T15 |
| Secure authentication | Callers send short-lived HS256 service tokens (JWT), with one key per calling product. Rules: the algorithm is fixed (`none` and RS256 are refused), the signature is compared in constant time, the audience is checked, the lifetime may not exceed 5 minutes, and `jti` is required. The client may act only for tenants and scopes it was granted. | Unit auth tests (7); T02, T03 |
| Input validation | Every body, query and path value is checked against a strict schema: unknown fields are rejected, dates are checked, wildcards are blocked in search, and record IDs are length- and character-checked. Bodies are limited to 64 KB (256 KB for webhooks). POST must be `application/json`. Creates require an `Idempotency-Key`. | Unit validation; T04 |
| Rate limiting | A token bucket per (tenant, client): 60 requests, then 1 per second, configurable. Over the limit the adapter returns 429 with `Retry-After`. One client hitting its limit does not affect another. | Unit limiter; T14 |
| Error normalization | Every error has the form `{error:{code,message,requestId}}`. ERPNext errors are translated: 417→422 `ERP_VALIDATION` (with the plain business message), 404→`NOT_FOUND`, 409→`CONFLICT`, 403→`ERP_PERMISSION_DENIED`, 401→502 `UPSTREAM_AUTH`. A refused connection becomes 503 `UPSTREAM_UNAVAILABLE`; a timeout, 504; a bad TLS certificate, 502 `UPSTREAM_TLS`. Tracebacks, file paths and `exc` are never passed on. | Unit errors; T08, T15 |
| Audit logging | An append-only JSONL log, hash-chained so a deleted or edited line is detected. Each entry records: request ID, client, end user (`sub`), tenant, action, target record, outcome, HTTP status, error code and latency. It never contains tokens, keys or request bodies. | Unit audit; T16 |
| Webhook signature verification | `POST /erp/v1/webhooks/:tenant` checks ERPNext's `X-Frappe-Webhook-Signature`, which is base64 HMAC-SHA256 of the raw body, against that tenant's own secret, in constant time. A forged signature, an unsigned delivery or another tenant's signature gets 401, as does an unknown tenant. A replayed delivery is acknowledged but not processed twice. The payload shape is validated. | Unit signature; T12, T13 |
| Asynchronous report handling | `POST /erp/v1/reports/:report/runs` returns 202 with `Location`, and the caller polls `GET /erp/v1/reports/runs/:id`. Stock Balance uses ERPNext's own background "prepared report" (`make_prepared_report`, then the `Prepared Report` status, then the stored result). A lighter report runs in the background inside the adapter behind the same contract. Only allow-listed reports are offered, with allow-listed output columns. A run is visible only to the tenant that started it. | T10, T11 |
| Automated integration tests | `npm run test:integration` starts the real adapter against the live sites plus a local signed-event subscriber. | 16 tests, listed in the evidence file |

**Also implemented**
- **Idempotent creates.** The `Idempotency-Key` is stored in a unique custom field, `mymark_ref`, on Customer and Sales Order. A retry returns the same record (`Idempotent-Replayed: true`). The same key with different content returns 409. A race between two creates is resolved by the database's unique index.
- **Explicit submit.** The Sales Order "post" action (`submit: true`) is an explicit request field.
- **Signed outbound events.** Events go to MyCuRe with `X-MyMark-Signature: v1=HMAC(secret, ts.body)` and `X-MyMark-Timestamp`, retried 3 times. There is also a per-tenant pull feed, `GET /erp/v1/events`.
- **Response headers.** Every response carries security headers and a request ID.

## 3. API (v1)

| Method and path | Scope | Purpose |
|---|---|---|
| `GET /health` | none | Liveness |
| `GET /erp/v1/customers?search=&limit=&offset=` | customers:read | List or search customers |
| `GET /erp/v1/customers/:id` | customers:read | One customer |
| `POST /erp/v1/customers` (Idempotency-Key) | customers:write | Create a customer |
| `GET /erp/v1/customers/:id/invoices` | invoices:read | Submitted invoices with balances |
| `GET /erp/v1/customers/:id/ar-summary` | invoices:read | Total outstanding and overdue |
| `GET /erp/v1/items?search=` | items:read | Sellable items |
| `GET /erp/v1/suppliers?search=&limit=&offset=` | suppliers:read | List active suppliers in the token's ERP tenant |
| `GET /erp/v1/suppliers/:id` | suppliers:read | One supplier in the token's ERP tenant |
| `POST /erp/v1/purchase-orders` (Idempotency-Key) | purchase-orders:write | Create an ERPNext draft Purchase Order; never submits it |
| `GET /erp/v1/purchase-orders/:id` | purchase-orders:read | Read one Purchase Order in the token's ERP tenant |
| `POST /erp/v1/sales-orders` (Idempotency-Key) | sales-orders:write | Create a sales order, optionally submitted (e.g. from a won CRM deal) |
| `GET /erp/v1/sales-orders/:id` | sales-orders:read | One sales order |
| `POST /erp/v1/reports/{stock-balance\|accounts-receivable-summary}/runs` | reports:run | Start a report run |
| `GET /erp/v1/reports/runs/:runId` | reports:run | Poll a run and get its result |
| `GET /erp/v1/events?after=` | events:read | Recent ERP events for the token's tenant |
| `POST /erp/v1/webhooks/:tenant` | ERPNext signature | Inbound ERPNext webhooks |

## 4. ERPNext changes on the tenant sites

All of these are site configuration, made with the REST API by `adapters/erpnext-adapter/scripts/provision_tenant.py`. No core files were edited. The script was run on tenant-a and tenant-b.
- A custom field `mymark_ref` on Customer and Sales Order (Data, unique, read-only, no-copy).
  - Checked: two customers created **without** a reference both saved. Empty values are NULL and do not collide.
- A user `mymark.adapter@<tenant>.example.com` with one custom role, **MyMark Adapter** (since G3, 2026-12-19), plus an API key. The role has: Customer read, create and report; Sales Order read, create, write, submit and report; Sales Invoice read and report; Journal Entry, Item, Prepared Report and Stock Ledger Entry read; and access to the Stock Balance and AR Summary reports. Rules were added through Frappe's permission manager, which first copies a document type's standard rules, so other roles keep their rights.
- Five signed Webhooks: Customer insert and update, Sales Order submit and cancel, Sales Invoice submit.
  - Each sends `Content-Type: application/json`.
  - This was found during testing: Frappe sends no Content-Type on webhooks by default (`webhook.py get_webhook_headers`), so the adapter first refused them with 415. The fix went into provisioning; the adapter still requires JSON.

**Test records left on the sites (synthetic):**
- Customers named `IT Adapter Customer <run>` (tenant-a) and `IT Adapter Customer B <run>` (tenant-b).
- Sales orders submitted to them (tenant-a).
- Two `Synthetic NoRef …` customers (tenant-b).

## 5. Known gaps (not production-ready yet)

| # | Gap | Production fix |
|---|---|---|
| G1 | ~~State held in memory or in one local file: one copy only.~~ **Fixed 2026-12-20:** report runs, events, outbox, dedupe and rate limits sit behind one store. The SQLite store suits one copy (runs and events survive restarts). The Postgres store lets several copies share everything: leased outbox rows, a shared dedupe, a shared atomic rate limit, and runs started on one copy can be polled on another. A run whose copy died is reported as `RUN_INTERRUPTED`. Evidence: `g1-shared-state-test-runs.txt`. | Remaining: a load balancer and one ERPNext webhook URL in front of the copies (deployment), and central audit (G8). |
| G2 | The adapter itself listens over plain HTTP on 127.0.0.1. | Put it behind TLS or mTLS at the gateway, or terminate TLS in the process. |
| G3 | ~~Accounts User is broader than needed.~~ **Fixed 2026-12-19:** replaced by the narrow MyMark Adapter role. It now cannot create invoices, journal entries, payments, stock entries or items, cannot read employees or salary slips, and cannot delete customers. Evidence: `g3-adapter-test-runs.txt`. | — |
| G4 | Service tokens use a shared secret (HS256). Partly fixed on 2026-12-19: one client and key per environment, and key rotation with up to 3 active keys (test T17). | Move to asymmetric keys (EdDSA/RS256 with JWKS) or mTLS so the adapter holds no signing secret. Add key rotation (several active `kid`s). |
| G5 | A `jti` can be reused within a token's lifetime of up to 5 minutes. | Add a short-lived `jti` deny-list if single-use tokens are required. |
| G6 | ~~Nothing is stored durably; events are lost while a subscriber is offline.~~ **Fixed 2026-12-20:** each accepted event and its deliveries are written to a SQLite outbox (`outboxPath`, file mode 600) before any delivery attempt. Delivery retries with exponential backoff (default 1 s doubling to 5 min, 12 attempts). A 4xx other than 429, or the last failed attempt, marks the row `dead` (kept, audited). Webhook dedupe and the pull feed now survive restarts. Delivery is at least once; subscribers deduplicate on `X-MyMark-Event-Id`, which does not change across retries. Evidence: `g6-outbox-test-runs.txt`. | Dead rows: **fixed 2026-12-20**. They are kept until replayed or purged with the operator tool (`npm run outbox`; runbook in the adapter README). Evidence: `dead-event-replay-test-runs.txt`. |
| G7 | No OpenAPI file yet; §3 is the contract. | Generate OpenAPI from the zod schemas. |
| G8 | ~~The audit log is a local file.~~ **Fixed 2026-12-20:** with `"audit": { "sink": "store" }` records go to an append-only `audit_log` table in the store; on Postgres every copy writes to one central table, one hash chain per copy. The database refuses UPDATE and DELETE. `npm run audit -- verify` and `heads` check the chains. A failed write goes to a local fallback file. Evidence: `g8-audit-and-crm-security-test-runs.txt`. | Remaining: a separate table-owner role (AD-3), an off-host copy (write-once storage or a SIEM), and a scheduled `verify` run. |
| G9 | Customer update, sales-order cancel, quotations, payments and stock reservations are not implemented. | Add them as MyCuRe needs them (Priority 3). |
| CI | ~~No CI or container image.~~ **Done 2026-12-20:** GitHub Actions (typecheck, unit tests on SQLite and Postgres, gitleaks, npm audit, licences, image build, smoke test, Trivy) and a distroless non-root image. Publishing is guarded until B1. Evidence: `ci-container-test-runs.txt`. | Run the release guard test; enable publishing after B1. |

## MySource procurement extension (feature branch)

The adapter now includes a scoped supplier read API and idempotent draft Purchase Order creation. The purchase-order endpoint deliberately has no submit/cancel operation; it creates a draft only. The tenant provisioning script adds a unique read-only `mymark_ref` field to Purchase Order, grants the adapter role Supplier read and Purchase Order read/create (plus the minimum reference-document read permissions), and provisions signed Supplier and Purchase Order webhooks. These changes are on `feat/mysource-procurement-api`; they have not been merged or applied to any tenant site. The provisioning script must be reviewed and explicitly run against a dedicated test tenant before a live MySource handshake can be claimed.
