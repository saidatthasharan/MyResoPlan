# Phase 5 — Security validation report

Date: 2026-12-19
Scope: the local POC bench (Frappe v16.67.1, ERPNext v16.64.0, Frappe HR v16.61.0). It runs in one sandbox
container. It is reachable only from inside the container and uses synthetic data only.

> **Update (same day): hardening applied and re-tested: 36/36 PASS.** This report describes the state
> **before** hardening (17/24). For the changes, the updated findings register (SEC-01..SEC-15) and the runbook,
> see [`hardening.md`](hardening.md).

**Not a penetration test.** These are targeted checks of the controls the POC depends on. They give no
assurance that the system is free of vulnerabilities.

## 1. Summary

| Area | What was done | Result |
|---|---|---|
| Tenant isolation | 7 automated tests (T1–T7): API, site header, DB user, private files, Redis | **7/7 PASS** |
| Authentication | 7 tests (U1–U7): no auth, wrong secret, disabled user, password policy, cookie, lockout | **6/7 PASS**; U7 is a finding |
| Role-based permissions | Phase 3 tests (11 denial tests, workflow bypass fix SEC-01) | PASS (see §4) |
| API / sensitive data | 4 tests (S1–S4): secrets masked, sign-up off, guest endpoint inventory, error disclosure | **3/4 PASS**; S4 is a finding |
| Configuration | 6 checks (C1–C6) | **1/6 PASS**; 5 findings |
| Backup and restore | Backup with files → restore into a throwaway site → compare | **PASS**, with 2 caveats |
| Dependency vulnerabilities | pip-audit (223 Python packages); yarn audit (frappe, erpnext, hrms) | Known vulnerabilities found (§8) |

Automated run: `poc/tests/test_security.py` → **17/24 PASS**
([evidence](../../poc/evidence/security/results.json)). The 7 failures are real findings in the default
or POC configuration, not test errors. None of them lets one tenant read another tenant's data.

**Open items before any shared or customer-facing environment:**
- SEC-03: socket.io on all interfaces; Redis without a password.
- SEC-05: site config files readable by every local user.
- SEC-06: full tracebacks returned to callers, including anonymous ones.
- SEC-07: login lockout per IP address.
- SEC-08: two-factor authentication off.
- SEC-09: backups not encrypted.
- SEC-11: dependency advisories.

## 2. Tenant isolation (site-per-tenant model)

| ID | Test | Result | Observed |
|---|---|---|---|
| T1 | Tenant A API key sent to tenant B's host | PASS | HTTP 401, no B data |
| T2 | Tenant A key + `X-Frappe-Site-Name: tenant-b` header (this header overrides the host in `frappe/app.py`) | PASS | HTTP 401. Keys are checked against the selected site's own DB |
| T3 | Each admin key lists companies | PASS | A sees only Tenant A Manufacturing Ltd; B sees only Tenant B Retail Ltd |
| T4 | Unknown host `tenant-c.localhost`; traversal header values `../tenant-b.localhost` | PASS | 404 / 500, no company data. A malformed header gives 500 rather than 400 (cosmetic) |
| T5 | Tenant A's MariaDB user runs `SELECT` on tenant B's database | PASS | `Access denied`; A's own DB readable |
| T6 | Private file uploaded to B, fetched 4 ways | PASS | Only B's key on B's host gets 200; A key on A host 403; A key on B host 401; no auth 403 |
| T7 | Shared Redis cache (one Redis for all sites) | PASS | 1,138 keys; all but one (`assets_json`, shared build info) are prefixed with the site's DB name |

**Limits of this result:**
- All tenants share one bench, one OS user, one Redis and one MariaDB server. Isolation holds at the
  application layer (and at the DB layer per T5). It does **not** hold against anyone with shell access as
  the `frappe` user, who can read every site's config and DB password (see SEC-05).
- Redis has no password (SEC-03). Any process on the host can read or change every tenant's cache and queue.
- Shared infrastructure means one tenant's heavy load affects others. Not tested.

## 3. Authentication

| ID | Test | Result | Observed |
|---|---|---|---|
| U1 | No credentials on Sales Invoice | PASS | 403 |
| U2 | Correct key + wrong secret | PASS | 401 |
| U3 | API key of a disabled user | PASS | 401 (user re-enabled afterwards) |
| U4 | Set password `12345` | PASS | ValidationError (password policy is on by default, minimum score 2) |
| U5 | Session cookie flags | PASS (HTTP) | `sid` is HttpOnly and SameSite=Lax. **Secure is not set**, which is expected over plain HTTP; production must use HTTPS. Session lifetime 170 h (Max-Age=612000) |
| U6 | 11 wrong passwords, then the correct one | PASS | Locked: "Your account has been locked and will resume after 60 seconds". It is returned as **HTTP 500**, not 401/429 |
| U7 | Different user, correct password, same IP, during lockout | **FAIL → SEC-07** | Also locked. Lockout is tracked per user **and per IP** (`frappe/auth.py:282`) |

Defaults read from System Settings (not changed):
- 10 attempts before lockout; 60 s lock.
- Two-factor authentication off.
- Multiple sessions per user allowed.
- Self sign-up disabled (confirmed in S2).

## 4. Role-based permissions (from Phase 3)

These were executed in Phase 3 and are not repeated here:

| Test | Result |
|---|---|
| A11b/A11c Stock User cannot read Sales Invoice / create Journal Entry | PASS |
| A11d Accounts User cannot delete Company | PASS |
| D10 Accounts User cannot create Stock Entry | PASS |
| C2a Buyer drafts RFQ but cannot submit | PASS |
| C4a2 Buyer cannot bypass the PO workflow with a direct submit | PASS after hardening (**SEC-01**) |
| C4b Buyer cannot approve own PO | PASS |
| B6b Employee cannot read another employee | PASS |
| B6c Employee sees only own salary slips | PASS |
| B6d Non-HR role cannot read salary slips | PASS |
| B6e Employee cannot edit own HR record | PASS |

Lesson from SEC-01: ERPNext's **default** role permissions are not safe for an approval workflow. Every
workflow DocType needs its role permissions reviewed at provisioning.

## 5. API access control and sensitive data

| ID | Test | Result | Observed |
|---|---|---|---|
| S1 | Read a User record through the API | PASS | `api_secret` returned as `***`; no password value |
| S2 | Anonymous `sign_up` call | PASS | "Sign Up is disabled", no user created. **But the anonymous response contained a full traceback** (see SEC-06) |
| S3 | Count of guest-callable endpoints (`allow_guest=True`) in frappe + erpnext + hrms source | Inventoried | **76**. Not reviewed one by one. Review needed before public exposure |
| S4 | Server error seen by a low-privilege API user | **FAIL → SEC-06** | HTTP 500 with Python traceback and file paths in the `exc` field |

Other observations:
- No CORS headers are returned for a foreign `Origin` (CORS is off by default). The `allow_cors` setting
  would need review if a browser front end on another domain calls the API.
- Security headers: the app server itself sends no X-Frame-Options, HSTS, X-Content-Type-Options or CSP
  ([evidence](../../poc/evidence/security/http-headers-login.txt)). Bench's production nginx template
  adds the first four and a Referrer-Policy, but **no Content-Security-Policy**. The POC runs without
  nginx (SEC-12).

## 6. Configuration

| ID | Check | Result | Observed |
|---|---|---|---|
| C1 | `site_config.json` file mode | **FAIL → SEC-05** | `0664` on all 3 sites. The file holds the DB password and the encryption key. `/home/frappe` is `0750`, which limits other users today |
| C2 | Developer mode | PASS | Not set |
| C3 | Redis authentication | **FAIL → SEC-03** | `use_redis_auth: false` |
| C4 | Two-factor authentication | **FAIL → SEC-08** | `enable_two_factor_auth = 0` |
| C5 | Backup encryption | **FAIL → SEC-09** | `encrypt_backup = 0` |
| C6 | Services listening on all interfaces | **FAIL → SEC-03** | socket.io on `0.0.0.0:9000`. Web (8000), MariaDB and Redis are on 127.0.0.1. Port 2024 is the sandbox's own control process and was excluded |

## 7. Backup and restore

[Evidence](../../poc/evidence/security/backup-restore.json)

| Step | Result |
|---|---|
| `bench --site tenant-a.localhost backup --with-files` | Completed in 1.75 s: DB 1.3 MiB, public and private file archives, config backup |
| `bench new-site restore-test.localhost` + `bench --site restore-test.localhost restore … --with-public-files … --with-private-files …` | rc=0. New site 63 s, restore 5 s |
| Compare 9 measures (GL entry count and debit/credit totals, submitted invoices and total, POs, stock ledger count and value, work orders, employees, salary slips and net pay, private files, users) | **Identical** |
| Private file content (SHA-256) | **Identical** |
| Source Administrator password on the restored site | Works (200) |
| Source API key on the restored site | **Fails (401)**: the restored site has a new `encryption_key` |
| Encrypted backup (`encrypt_backup=1`, tested on the throwaway site only) | Produces a gpg AES-256 encrypted file; not readable with zcat |

Caveats:
- **Restore runbook gap (SEC-10).** The restored site generates its own encryption key. Encrypted secrets
  (API secrets, encrypted password fields such as email account passwords) do not work until the source
  `encryption_key` from `*-site_config_backup.json` is put back into the new site's config. The runbook must
  include this step.
- **Backups contain secrets.** The config backup file holds the DB password and encryption key. Backup
  files are mode `0664`, unencrypted by default, and kept on the same disk as the site.
- **Not tested:** off-host backup copies, scheduled backups, point-in-time recovery, restore time with
  realistic data volumes.

## 8. Dependency vulnerabilities

[Evidence](../../poc/evidence/security/dependencies/)

**Python** (pip-audit 2026-12-19, PyPI advisory data):
- 223 pinned packages audited.
- 2 not audited: `gunicorn`, `pypika`. Both are installed from git URLs.
- The frappe, erpnext, hrms, education and hospitality apps were not audited (local, editable).

| Package | Version | Advisory | Fix available |
|---|---|---|---|
| orjson | 3.11.9 | PYSEC-2026-4403, -4405, -4406 (memory-safety issues in `loads`/`dumps`) | None listed |
| pdfkit | 1.0.0 | PYSEC-2026-2860 / CVE-2025-26240 (JavaScript execution in `from_string`) | None listed |

**JavaScript** (yarn audit, production dependencies):

| App | Dependencies | Unique advisories |
|---|---|---|
| frappe | 524 | **66**: 2 critical, 34 high, 28 moderate, 2 low |
| erpnext | 3 | 0 |
| hrms | 6 | 0 |

- Most frappe advisories are in **build-time tools**: CSS/JS bundling (`postcss`, `svgo`, `minimatch`,
  `brace-expansion`, `loader-utils`) and the dev editor launcher (`launch-editor`, `shell-quote`). These
  do not run while users work.
- **Runtime-relevant:**
  - `ws` (3 high DoS advisories) inside the **socket.io server**, the service exposed on all interfaces
    (SEC-03).
  - `lodash` / `lodash-es` (`_.template` code injection) in browser bundles. Exploitable only if attacker
    data reaches `_.template` options; not assessed further.
- **Not audited:**
  - `frappe/island-toolchain` and `hrms/islands`. I edited their manifests for the sandbox workaround E2.
  - nested app front ends.

SBOM: CycloneDX JSON for the Python environment (229 components) at
`poc/evidence/security/dependencies/sbom-python-cyclonedx.json`. No JS SBOM was generated; a JS license
list is provided instead.

## 9. Findings register

The severity is a POC judgement for a multi-tenant SaaS context. It is not a CVSS score.

| ID | Severity | Finding | Status / recommendation |
|---|---|---|---|
| SEC-01 | High | Default Purchase User **Submit** on PO bypasses the approval workflow | **Mitigated** in POC (permission removed). Make this a provisioning rule for every workflow DocType |
| SEC-02 | High | `bench serve` binds 0.0.0.0 with the Werkzeug debugger | **Mitigated** (gunicorn on 127.0.0.1). Never use `bench serve` outside a laptop |
| SEC-03 | High (if exposed) | socket.io on `0.0.0.0:9000`, with `ws` DoS advisories; Redis without password | **Open.** Bind to 127.0.0.1 behind nginx; enable `use_redis_auth` (`bench create-rq-users`); upgrade ws when Frappe does |
| SEC-04 | Medium | `prevent_self_leave_approval = 0` by default | **Open.** Set to 1 at provisioning |
| SEC-05 | High (shared host) | `site_config.json` (DB password, encryption key) mode `0664`; backups `0664` | **Open.** `chmod 600` on site configs and backups; dedicated host or container per environment; secrets manager for production |
| SEC-06 | Medium | Full Python tracebacks with file paths in API error responses, including to **anonymous** callers (S2) and low-privilege users (S4) | **Open.** Upstream behaviour. Strip or suppress `exc` at the reverse proxy or adapter; raise upstream |
| SEC-07 | Medium | Login lockout also counts per IP: one attacker behind a shared NAT/proxy IP can lock everyone out for 60 s; lockout returns HTTP 500 | **Open.** Configure the reverse proxy to pass the real client IP; add proxy-level rate limiting; review lockout settings |
| SEC-08 | Medium | Two-factor authentication off by default | **Open.** Enable 2FA for admin, accounts and HR roles at provisioning |
| SEC-09 | Medium | Backups unencrypted by default. When enabled, the key sits in the same site config on the same host, and is passed to gpg on the command line (read from `frappe/utils/backups.py:264`, not observed live) | **Open.** Enable encryption, store the key separately, send backups off-host |
| SEC-10 | Low (operational) | A restore into a new site does not carry the source encryption key; API secrets stop working | **Open.** Add the key-restore step to the runbook |
| SEC-11 | Medium | Known advisories: orjson (3), pdfkit (1), frappe JS (66 unique, mostly build-time); no fixed versions for the Python ones | **Open.** Track upstream; rebuild on Frappe patch releases; re-run audits per release |
| SEC-12 | Low | No security headers without nginx; nginx template has no CSP | **Open.** Use nginx (or equivalent) in front; design a CSP |
| SEC-13 | Low | Session lifetime 170 h; `Secure` cookie flag only with HTTPS | **Open.** Shorten `session_expiry`; HTTPS only |
| SEC-14 | Info | 76 guest-callable endpoints not individually reviewed | **Open.** Review before public exposure |

## 10. Not tested in Phase 5

- External penetration test, fuzzing, SQL injection / XSS testing.
- TLS / nginx configuration: the POC has no HTTPS.
- Audit trail completeness, log retention, email security (no mail server).
- Load and noisy-neighbour behaviour between tenants.
- Security of the MyMark CRM prototype (out of scope).
- Firebase identity integration (not built).

## 11. Reproduce

```bash
cd MyResoPlan/poc/tests && python3 test_security.py
```

Wait more than 60 s between runs (U6/U7 leave a 60 s lock on 127.0.0.1). Backup, restore and dependency
commands are recorded in `poc/evidence/security/backup-restore.json` and in §7–§8 above.

The test changes the following on tenant-a. All are synthetic and left in place:
- Creates throwaway users `poc.lockout*.<time>@tenant-a.example.com`.
- Briefly disables and re-enables `poc.accounts@tenant-a.example.com`.
- Uploads one private file to tenant-b.

Throwaway site `restore-test.localhost` is left in place. Its admin password is in `/root/.mymark-poc/`.
