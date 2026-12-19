# MyResoPlan ERP architecture (Phase 2)

Status: **design, not yet validated.** Items marked *[validate: Phase N]* get tested
in that phase. Each Frappe capability cited here was found in the source audit
(`docs/phase-1/02-source-acquisition-and-audit.md`). Nothing here is assumed from marketing documentation.

Upstream baseline: Frappe v16.67.1, ERPNext v16.64.0, Frappe HR v16.61.0, MariaDB.

---

## 1. Architecture overview

ERPNext runs as an **independently deployable ERP engine**. MyMark products never call it
directly. They call the **MyMark ERPNext Adapter**, which owns every ERPNext-specific detail:
DocType names, field names, submit/cancel semantics, site routing and credentials.

Design rules:

1. **One door in.** Only the adapter calls ERPNext's REST API (`/api/resource`, `/api/method`, `/api/v2`).
2. **MyMark-owned contracts.** The adapter exposes MyMark domain objects (`Invoice`, `Employee`,
   `PurchaseOrder`, `StockMovement`, `WorkOrder`), versioned (`/erp/v1/...`). ERPNext JSON never
   leaks into proprietary MyMark modules.
3. **No core edits.** ERPNext/Frappe/HRMS code stays exactly as tagged. All ERP-side changes go
   in the `myresoplan` custom Frappe app or in Custom Fields / Property Setters.
4. **One tenant = one ERPNext site = one database** (see §5).
5. **Events flow out via webhooks.** ERPNext → adapter, through Frappe Webhooks or `doc_events` in the custom app. MyMark never polls ERPNext tables.

## 2. Architecture diagram

```mermaid
flowchart TB
    subgraph MyMark["MyMark proprietary layer"]
        FE["MyMark frontends<br/>(MyResoPlan UI, MyCuRe, MySource, MyPulse ...)"]
        BE["MyMark application backends"]
        GW["API Gateway / BFF<br/>(authN, tenant resolution, rate limits)"]
        AD["MyMark ERPNext Adapter<br/>(MyMark contracts ⇄ ERPNext DocTypes)<br/>tenant→site map, per-tenant API keys"]
        EV["Event receiver<br/>(webhook ingest, signature check, queue)"]
    end

    subgraph ERP["ERP engine (open-source, GPL-3.0 / MIT)"]
        direction TB
        NG["Reverse proxy (nginx)<br/>routes by Host / X-Frappe-Site-Name"]
        subgraph Bench["Frappe bench (shared code, pinned v16 tags)"]
            WEB["Frappe web workers (gunicorn)<br/>REST API + Desk UI"]
            WK["RQ background workers + scheduler"]
            APPS["Apps: frappe · erpnext · hrms · myresoplan (custom)"]
        end
        R[("Redis<br/>cache + queue")]
        subgraph DB["MariaDB server"]
            S1[("site: tenant-a<br/>own DB + DB user")]
            S2[("site: tenant-b<br/>own DB + DB user")]
            S3[("site: tenant-n ...")]
        end
        FS[("Per-site files<br/>public / private")]
    end

    FE --> BE --> GW --> AD
    AD -- "HTTPS REST<br/>token key:secret (per tenant)" --> NG --> WEB
    WEB --- APPS
    WK --- APPS
    WEB --> R
    WK --> R
    WEB --> DB
    WK --> DB
    WEB --> FS
    WEB -- "Webhooks (doc events)" --> EV --> BE
```

## 3. API integration strategy

| Topic | Decision |
|---|---|
| Transport | HTTPS to ERPNext REST. v1 `/api/resource/<DocType>` for CRUD and `/api/method/<path>` for business actions (e.g. making a Payment Entry from an invoice). v2 is evaluated in Phase 3. |
| Contract | Adapter publishes OpenAPI spec `erp/v1`. Fields are mapped in one module per domain (accounting, hr, procurement, inventory, manufacturing). |
| Submit semantics | ERPNext documents have `docstatus` 0 = draft, 1 = submitted, 2 = cancelled. The adapter exposes explicit `post` / `cancel` actions and never edits submitted docs (ERPNext forbids it). |
| Idempotency | The adapter requires a client `Idempotency-Key`, stored in a custom field (e.g. `mymark_ref`) on the ERPNext document via the custom app. A retry looks the key up first. *[validate: Phase 3]* |
| Errors | ERPNext `exc_type` / HTTP status are mapped to MyMark error codes. Raw tracebacks are never passed to clients. |
| Inbound events | Frappe **Webhook** doctype (doc event → HTTP POST with custom headers). Webhook secret / HMAC support is to be checked in Phase 3. If it is missing, the custom app signs payloads in a `doc_events` hook. |
| Bulk / reports | Read-only reporting goes through whitelisted report methods or a reporting replica later. No direct SQL from MyMark. |
| Cross-product IDs | Each MyMark product keeps its own `external_record_mappings` (the CRM already has this table) linking its IDs to ERPNext document names. |

## 4. Authentication and authorization strategy

| Layer | Mechanism |
|---|---|
| End users → MyMark | MyMark identity (today Firebase in the CRM prototype). End users do **not** log in to ERPNext Desk in the target model, except internal ERP admins. |
| MyMark → adapter | Service-to-service auth at the gateway (mTLS or signed JWT); tenant ID taken from the verified token, never from the request body. |
| Adapter → ERPNext | One **API user per tenant site**, using Frappe API key/secret (`Authorization: token key:secret`, `frappe/auth.py`). Secrets kept in a secrets manager, never in git. OAuth 2.0 (Frappe is an OAuth provider) is an option for user-delegated access later. |
| Authorization inside ERPNext | API users get **least-privilege custom roles** per domain (e.g. `MyMark Accounts API`, `MyMark HR API`) built on DocType permissions. User Permissions restrict by Company where needed. *[validate: Phase 3 role tests, Phase 5]* |
| Authorization in MyMark | MyMark RBAC decides *who may ask*; ERPNext roles are the second wall that decides *what the adapter's key may do*. Both must allow an action. |
| Sensitive data | Salary and employee PII DocTypes are only readable by the HR API role. The adapter strips fields not in the MyMark contract. |
| Hardening | Disable Guest/website signup, enforce password policy, restrict CORS (`allow_cors` in site config), rate-limit at the gateway. Frappe has a built-in rate limiter (`rate_limiter.py`) as a second layer. *[validate: Phase 5]* |

## 5. Tenant isolation strategy

### Options evaluated

| Option | How | Isolation | Cost / ops | Verdict |
|---|---|---|---|---|
| A. Shared site, one Company per tenant | One ERPNext site; tenants separated by `Company` + User Permissions | **Weak.** Same DB and same admin users; a permission mistake leaks data. Item, Customer and Supplier masters have no `company` field (checked in v16.64.0 DocType JSON), so they are shared across Companies. | Cheapest | **Rejected** for multi-customer SaaS |
| B. **Site per tenant on a shared bench** | `bench new-site` per tenant. Each site gets its **own database, DB user, `site_config.json`, file folders** (`frappe/installer.py`) | **Strong at the data layer.** Code, workers and Redis are shared. | Moderate: one MariaDB DB per tenant; migrations run per site | **Selected for POC** |
| C. Bench / container per tenant | Separate deployment (own code, workers, Redis, DB server) per tenant | Strongest: also separates processes and versions | Highest | Reserved for regulated or enterprise customers |

### Decision for the POC

**Option B.** Two sites are created in Phase 3 (`tenant-a.erp.local`, `tenant-b.erp.local`), each with
synthetic data. Phase 5 tests:

- Tenant A's API key cannot read or write tenant B's data. This includes sending A's key with B's `Host` / `X-Frappe-Site-Name` header.
- Each site's DB user cannot access the other site's database.
- Shared Redis: confirm cache keys are site-prefixed and background jobs run in the correct site context.
- Files are not reachable across sites.

Any failure is recorded as a defect. A failure on the shared components (Redis, workers) would push high-risk tenants to Option C.

**Mapping to MyMark:** the adapter keeps a `tenant_id → {site_host, api_credentials_ref}` registry. The CRM's
row-level `tenant_id` maps 1:1 to an ERPNext site.

## 6. Deployment strategy

| Stage | Approach |
|---|---|
| POC (now) | Single container: bench with native MariaDB, Redis, Python 3.14, Node 24. **Not exposed publicly**; bound to localhost. |
| Dev / staging | Containerised. The upstream `frappe_docker` project is the reference: images built from the pinned tags plus the `myresoplan` app. One stack, multiple sites. |
| Production (future, not authorized) | Containers on managed Kubernetes or VMs: nginx + gunicorn web, RQ workers (short/long queues), scheduler, socket.io, managed MariaDB (HA), managed Redis, object storage for files. Adapter deployed separately from ERP. |
| Tenant provisioning | Scripted: create site → install erpnext, hrms, myresoplan → apply setup fixtures → create API user + role → register in adapter. |
| Distribution | ERPNext runs only on MyMark infrastructure (SaaS). No ERPNext packages are shipped to customers during the POC. |

## 7. Backup and recovery strategy

From `frappe/commands/site.py` and `utils/backups.py`:

- `bench --site <site> backup --with-files [--compress]` dumps the DB plus public/private files and site config, **per site** (= per tenant).
  `--include/--exclude/--only` allow partial backups.
- Backup encryption exists (`encrypt_backup` system setting, `backup_encryption_key`). *[validate: Phase 5]*
- `bench --site <site> restore <sql> [--with-public-files ... --with-private-files ...]` and `partial-restore` exist.

Plan:

| Item | Target (to be agreed; not yet measured) |
|---|---|
| Frequency | Nightly per-site full backup and MariaDB binary logs for point-in-time recovery (production) |
| Storage | Encrypted, off-host object storage, separate account, retention policy |
| Restore test | Phase 5: back up tenant A, restore into a fresh site, compare GL / stock balances before and after |
| Per-tenant restore | Possible because each tenant is its own DB; one tenant can be restored without touching others |

## 8. Observability strategy

| Signal | Source |
|---|---|
| Liveness | `frappe.ping` whitelisted method (`frappe/__init__.py`): `GET /api/method/ping` |
| Request / job metrics | `frappe/monitor.py` (enabled per site via the `monitor` config; writes request and job records) |
| Errors | Frappe Error Log doctype; Sentry hook module exists (`frappe/utils/sentry.py`). Configuration not yet validated. |
| Audit | Version (document change history), Audit Trail, Access Log, API Request Log doctypes |
| Background jobs | RQ Job / RQ Worker doctypes, Scheduled Job Log |
| Adapter | Structured logs with `tenant_id`, `request_id`, ERPNext doc name and latency; correlation ID passed to ERPNext as a header |

Production would add metrics export (Prometheus/OpenTelemetry) at the adapter and proxy. Out of POC scope.

## 9. Customization strategy

Order of preference (least to most upgrade risk):

1. **Configuration**: Company setup, Chart of Accounts, naming series, workflows (approvals), print formats.
2. **Custom Fields / Property Setters**, exported as **fixtures** in the `myresoplan` app so they are version-controlled and reproducible.
3. **`myresoplan` custom app hooks**: `doc_events`, `scheduler_events`, `permission_query_conditions`, `override_whitelisted_methods`, `extend_doctype_class` (all used by ERPNext itself, so supported extension points).
4. **New DocTypes** in the custom app for vertical features that ERPNext lacks (e.g. school timetable, garage job card). Defined in Phase 4.
5. **Never:** editing files in `frappe/`, `erpnext/`, `hrms/`.

Vertical logic that does not need to live inside ERPNext (AI, analytics, CRM, market intelligence) stays in
proprietary MyMark services behind the adapter.

**Licensing note (flag for counsel, see Phase 5):** a Frappe app that imports `frappe`/`erpnext` Python modules
and runs in the same process is likely to be treated as a derivative work under GPL-3.0. The working assumption is
to license the `myresoplan` custom app as **GPL-3.0** and keep proprietary logic in the separately deployed adapter
and MyMark services, which talk to ERPNext only over HTTP. ERPNext is GPL-3.0, not AGPL. This is **not legal advice**
and requires counsel review before any commercial launch.

## 10. Upgrade strategy

| Step | Practice |
|---|---|
| Pinning | Exact tags and commits in `UPSTREAM.md`, reproducible via `scripts/fetch-upstream.sh` |
| Cadence | Track v16 minor/patch releases monthly; major (v17) only after a separate evaluation |
| Process | Staging: update tags → `bench build` → `bench --site <each> migrate` (runs schema sync and `patches.txt`; Frappe 326 / ERPNext 573 / HRMS 64 patch entries at baseline) → run POC regression tests → promote |
| Safety | Per-site backup before migrate; migrate tenants in batches; keep the previous image for rollback with DB restore |
| Custom app | CI runs `myresoplan` tests against the new tags before rollout |
| Adapter | Contract tests pin the ERPNext fields the adapter uses, so an upstream schema change breaks CI, not production |

---

## Open questions (to be resolved in Phases 3–5)

| # | Question | Phase |
|---|---|---|
| Q1 | Do Frappe Webhooks support a signing secret, or must the custom app sign payloads? | 3 |
| Q2 | Is API v2 stable enough to standardize on, or should we stay on v1? | 3 |
| Q3 | Do shared Redis and workers keep strict site separation under test? | 5 |
| Q4 | Can least-privilege API roles cover each domain without System Manager? | 3 / 5 |
| Q5 | How long do per-site migrations take (affects upgrade windows at many tenants)? | 3 (measure) |
| Q6 | Licensing of the custom app and the SaaS boundary | Counsel |

## Phase 3 updates (2026-12-19)

| # | Answer from POC evidence (`docs/phase-3/poc-report.md`) |
|---|---|
| Q1 | **Answered.** Frappe Webhooks support HMAC-SHA256 signing (`X-Frappe-Webhook-Signature`, base64). Verified end to end (I1-I3). The event receiver must verify the signature over the raw body. |
| Q2 | Partly answered. v2 read endpoint matches v1 (I4). The POC used v1; adapter standardization still open. |
| Q4 | Partly answered. Domain roles (Accounts User, Stock User, Purchase User/Manager, Manufacturing User, HR Manager, Employee) performed their workflows without System Manager. Master-data setup used Administrator keys. Least-privilege API roles per domain still to be designed (Phase 5). |
| Q5 | No-op migrate: 7 s per site. Patch-bearing upgrades not measured. |

New provisioning rules from Phase 3 findings:

1. **Workflow-controlled DocTypes:** only the approver role may hold Submit/Cancel (SEC-01). A workflow alone does not stop `frappe.client.submit`.
2. Never run `bench serve` outside a developer laptop (SEC-02). Use gunicorn behind nginx.
3. HR: create a Holiday List Assignment per company; enable `prevent_self_leave_approval` (D-04, SEC-04).
4. Payroll: set `account_type = Payable` on Payroll Payable; map salary components to **ledger** accounts only (D-05, D-06).
5. Adapter: support prepared (async) reports and validate report filter types before calling ERPNext (D-02, D-03).
