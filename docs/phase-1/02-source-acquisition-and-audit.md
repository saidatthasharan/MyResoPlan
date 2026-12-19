# Phase 1.2 / 1.3: Source acquisition and source audit

Date: 2026-12-19. Each statement below points to the source file it came from.
"Not validated" means the source shows the mechanism exists but it has **not yet
been run** in this POC. Running it is Phase 3/5 work.

## 1. Source acquisition (1.2)

Repositories were cloned with `--depth 1` at a release tag into
`/home/user/mymark-erp-poc/upstream/`, outside this repository. They have not been modified.

| Project | Tag | Commit | Tag date |
|---|---|---|---|
| Frappe Framework: https://github.com/frappe/frappe | v16.67.1 | ecba56a120e6b251d74146d4f7727887222973db | 2026-12-18 |
| ERPNext: https://github.com/frappe/erpnext | v16.64.0 | d22758970c61af330a666f1e2720eb8ed78750c4 | 2026-12-17 |
| Frappe HR: https://github.com/frappe/hrms | v16.61.0 | 89e50d1d9ab6c6e9cc843f38d47b910baf6e88ba | 2026-12-16 |

**Why these versions:** `version-16` is the newest stable branch. `git ls-remote` showed
no v17 tags. Each tag is the newest `vX.Y.Z` tag on that line. The moving `develop`
branch was not used.

**Compatibility**, as declared in each `pyproject.toml` (bench dependency constraints):

| App | Declares | Pinned choice satisfies it? |
|---|---|---|
| ERPNext v16.64.0 | `frappe >=16.60.0,<17.0.0` | Yes (16.67.1) |
| HRMS v16.61.0 | `frappe >=16.60.0,<17.0.0`, `erpnext >=16.50.0,<17.0.0` | Yes |
| HRMS `hooks.py` | `required_apps = ["frappe/erpnext"]` | ERPNext must be installed first |

The constraints are satisfied on paper. Whether the three versions actually install
together is checked in the Phase 3 install.

**Installation requirements found in the source:**

| Requirement | Source | Value |
|---|---|---|
| Python | `frappe/pyproject.toml` | `>=3.14,<3.15` (ERPNext `>=3.14`, HRMS `>=3.10`) |
| Node.js | `frappe/package.json` engines | `>=24` |
| Database | `frappe/frappe/database/` | Backends present: `mariadb`, `postgres`, `sqlite`, `duckdb`. MariaDB is the standard ERPNext database. **ERPNext on PostgreSQL is not validated; the POC uses MariaDB.** |
| Cache/queue | `frappe/frappe/utils/redis_wrapper.py`, `rq_job`/`rq_worker` doctypes | Redis (cache + RQ job queue) |
| Install tooling | `frappe/README.md` | `bench` CLI (manual), `frappe_docker` (Docker), or Frappe Cloud (managed) |

**Licenses (files kept upstream and not changed):**

| Project | License file | License | Attribution file |
|---|---|---|---|
| Frappe | `LICENSE` | MIT | `attributions.md` |
| ERPNext | `license.txt` | GPL-3.0 | `attributions.md` |
| HRMS | `license.txt` | GPL-3.0 | none found |

## 2. Source audit (1.3)

### 2.1 Module structure

| App | Modules (`modules.txt`) | DocType folders* |
|---|---|---|
| Frappe | core framework | 333 |
| ERPNext | Accounts, CRM, Buying, Projects, Selling, Setup, Manufacturing, Stock, Support, Utilities, Assets, Portal, Maintenance, Regional, ERPNext Integrations, Quality Management, Communication, Telephony, Bulk Transaction, Subcontracting, EDI | 539 |
| HRMS | HR Setup, Tenure, Recruitment, Shift and Attendance, Leaves, Expenses, Performance, Payroll, Tax and Benefits, HR | 161 |

*A count of distinct `doctype/<name>/` folders that contain a JSON file. It is an approximate measure of size, not of features.

### 2.2 Application architecture

- Everything is a **DocType**: a JSON schema that becomes a database table, plus a Python controller and optional JS.
  Business logic lives in controllers and in hooks.
- Apps are layered: `frappe` → `erpnext` → `hrms` → custom apps. Each app has a `hooks.py`
  that registers events, overrides, scheduled jobs and permissions.

### 2.3 API mechanisms (`frappe/frappe/api/v1.py`, `v2.py`)

| Endpoint (v1) | Purpose |
|---|---|
| `GET /api/resource/<doctype>` | List documents (filters, fields, paging) |
| `POST /api/resource/<doctype>` | Create document |
| `GET/PUT/DELETE /api/resource/<doctype>/<name>` | Read / update / delete |
| `POST /api/resource/<doctype>/<name>` | Run a document method |
| `/api/method/<dotted.path>` | Call any `@frappe.whitelist()` function |

v2 adds login/logout, count, copy, get_meta and document-method routes. All CRUD goes
through the same permission engine as the UI.

### 2.4 Authentication and authorization (`frappe/frappe/auth.py`, `permissions.py`)

- **Session login** (cookie + CSRF token).
- **API key/secret:** `Authorization: token <key>:<secret>` or `Basic base64(key:secret)` (`validate_auth_via_api_keys`).
- **OAuth 2.0 bearer tokens:** Frappe acts as an OAuth provider (`oauth_client`, `oauth_bearer_token`, `oauth_scope` doctypes; `validate_oauth`).
- **LDAP** and **social login** doctypes exist under `integrations/`.
- **Authorization:** role-based DocType permissions (`docperm`, `custom_docperm`, `role`, `role_profile`),
  row-level **User Permissions** (`user_permission`, e.g. restrict a user to one Company),
  and app-level `has_permission` / `permission_query_conditions` hooks (ERPNext registers both).
- An `mcp_access_role` doctype exists in Frappe core. Its purpose was not investigated in Phase 1.

### 2.5 Database structure, multi-site and tenant isolation

- **Multi-site:** one bench serves many sites. The site is chosen per request from the
  `X-Frappe-Site-Name` header or the request host (`frappe/frappe/app.py`, `init_request`).
- **Each site has its own database.** The installer generates a separate DB name and DB user per site
  (`frappe/frappe/installer.py`). Each site also has its own `site_config.json` and file storage.
- **Inside one site**, ERPNext supports several **Companies**. Records are separated by Company
  and User Permissions, but they share one database. This is weaker isolation.
- Isolation must be **tested**, not assumed. That is planned for Phase 5.

### 2.6 Extension points (no core modification needed)

| Mechanism | Where |
|---|---|
| Custom app with `hooks.py` | `bench new-app` (bench tooling) |
| `doc_events` (on validate/submit/cancel etc.) | ERPNext `hooks.py` uses it |
| `override_whitelisted_methods`, `extend_doctype_class` | ERPNext `hooks.py` uses both |
| Custom Field, Property Setter, Customize Form, Client Script, DocType Layout | `frappe/frappe/custom/doctype/` |
| `scheduler_events` (cron-style jobs) | hooks; `scheduled_job_type` doctype |
| Background jobs `frappe.enqueue()` (RQ/Redis) | `frappe/frappe/utils/background_jobs.py` |
| Outbound **Webhooks** (doc event → HTTP, custom headers, request log) | `integrations/doctype/webhook*` |
| Audit: document **Version** history, Audit Trail, Access Log, API Request Log | `core/doctype/` |

### 2.7 Deployment and upgrade

- Deployment options documented upstream: bench (manual), `frappe_docker`, Frappe Cloud.
- Upgrade = update the app code, then run `bench migrate`. That runs schema sync plus
  each app's `patches.txt`. Patch entries counted: Frappe 326, ERPNext 573, HRMS 64.
  **Rule for MyResoPlan:** keep all changes in the custom app and in Custom Fields so upgrades
  don't conflict with core patches.

## 3. Phase 1 findings to carry forward

| # | Finding | Impact |
|---|---|---|
| F1 | Container has Python 3.13 / Node 22; Frappe v16 needs 3.14 / 24+ | Phase 3 must install Python 3.14 (via `uv`) and Node 24 |
| F2 | MariaDB not installed; Docker daemon not running | Phase 3 installs MariaDB natively (bench route) |
| F3 | Site-per-database tenancy is available natively | Strong candidate for tenant isolation (Phase 2 decision) |
| F4 | CRM uses row-level tenancy in PostgreSQL | Adapter must map CRM tenant → ERPNext site |
| F5 | HRMS has no attributions file | Note in license inventory (Phase 5) |
| F6 | ERPNext on PostgreSQL not validated | Use MariaDB; do not plan on PostgreSQL |
