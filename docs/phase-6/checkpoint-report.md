# Phase 6 — Checkpoint report: MyResoPlan ERPNext POC

Date: 2026-12-19
Repository: `saidatthasharan/MyResoPlan` (private), branch `main`

**Status: POC complete up to Phase 6. Work stops here.** Phase 7 (MyCuRe CRM, connectors) has **not** been
started and waits for explicit authorization.

---

## 1. Executive summary

- ERPNext v16 + Frappe HR v16 run the five core domains through their REST API:
  - Accounting, HR, Procurement, Inventory, Manufacturing.
  - **60 of 60 checks passed**, in two full runs: 08:30 and a re-run at 09:00 on 2026-12-19.
  - Signed webhooks and API v2 reads: **4 of 4 passed**.
- **Tenant isolation** (one Frappe site per tenant) held in every test: **7 of 7**. Tenant A's key could not
  reach Tenant B's data, database or files.
- **Fit-gap** across 6 verticals: 72 features assessed.

  | Classification | Features |
  |---|---|
  | Native, tested | 23 |
  | Extension, tested | 7 |
  | Need a MyMark custom app | 7 |
  | Need an external integration | 7 |
  | **Not validated** | **27 (38%)** |
  | Not supported as tested | 1 |

  **No overall coverage percentage is claimed.**
- Strong fit: manufacturing, supermarkets, people management. Partial fit: garages. Weak fit: schools and
  hotels/restaurants (the extensions are broken or unmaintained).
- **Security**: 17 of 24 Phase 5 checks passed before hardening. **After the authorized hardening
  (`docs/phase-5/hardening.md`): 36 of 36 pass.** The five-domain regression still passes 60/60.
  - Register SEC-01..SEC-15: 10 mitigated or fixed, 2 partly fixed, 3 open.
  - The 3 open items are dependency advisories, the guest-endpoint review and SEC-15 (plain-text config backup).
  - None of the findings broke tenant isolation.
- **Licensing**: ERPNext, HRMS and both extensions are GPL-3.0; Frappe is MIT. Boundaries and 10 questions for
  counsel are documented. **No legal guarantee is given. Counsel review is required before commercial use.**
- Nothing was distributed. MyMark CRM and other MyMark repositories were not modified.

| # | Checkpoint | Status |
|---|---|---|
| 1 | ERPNext functional coverage confirmed | **PASS WITH GAPS** |
| 2 | GPL implications documented and commercial review flagged | **PASS** |
| 3 | Accounting, HR, procurement, inventory, manufacturing POC executed | **PASS** |
| 4 | Engine and integration architecture validated | **PASS WITH GAPS** |

Details and evidence: §15.

## 2. Source repositories

| Repository | Role | How used |
|---|---|---|
| `github.com/frappe/frappe` | Framework (MIT) | Pinned tag, cloned with `scripts/fetch-upstream.sh`; not in this repo |
| `github.com/frappe/erpnext` | ERP (GPL-3.0) | Same |
| `github.com/frappe/hrms` | HR and payroll (GPL-3.0) | Same |
| `github.com/frappe/education` | School extension (GPL-3.0) | Phase 4 throwaway site only |
| `github.com/frappe/hospitality` | Hotel/restaurant extension (GPL-3.0) | Phase 4 throwaway site only |
| `github.com/frappe/frappe-ui` | UI library (MIT) | Local copy for the sandbox build (E2) |
| `saidatthasharan/MyMark_CRM` | Existing MyMark CRM prototype | **Read-only inspection** (Phase 1). Not modified |
| `saidatthasharan/MyResoPlan` | This repo (proprietary, private) | Docs, tests, evidence, scripts |

## 3. Versions and commits

| Component | Version | Commit |
|---|---|---|
| Frappe Framework | v16.67.1 | `ecba56a120e6b251d74146d4f7727887222973db` |
| ERPNext | v16.64.0 | `d22758970c61af330a666f1e2720eb8ed78750c4` |
| Frappe HR | v16.61.0 | `89e50d1d9ab6c6e9cc843f38d47b910baf6e88ba` |
| Education | version-16 branch | `322c01dc` |
| Hospitality | develop branch (0.0.1, last commit 2023-02-16) | `2003ff8d` |
| Python / Node / MariaDB / Redis / bench | 3.14.6 / 24.24.0 / 10.11.14 / 7.0.15 / 5.32.0 | — |

Pinned hashes are verified by `scripts/fetch-upstream.sh` and recorded in `UPSTREAM.md`.

## 4. Environment setup

- One cloud sandbox container: 4 CPU, 15 GB RAM, Ubuntu 24.04. Not internet-exposed.
- One Frappe bench, run as a dedicated `frappe` user. Sites, each with its own MariaDB database and DB user:
  - `tenant-a.localhost`: Tenant A Manufacturing Ltd.
  - `tenant-b.localhost`: Tenant B Retail Ltd.
  - `ext-test.localhost`: Phase 4 extensions only.
  - `restore-test.localhost`: Phase 5 restore test only.
- Web server: gunicorn on 127.0.0.1:8000.
- Secrets are in `/root/.mymark-poc/` (mode 600), outside the repository. A pre-commit secret scan runs on
  every commit.
- All data is synthetic. No real employee or customer data was used.
- Sandbox deviations (not needed in a normal environment), detailed in `docs/phase-3/poc-report.md` §1:

  | # | Deviation |
  |---|---|
  | E1 | bench runs as a non-root user |
  | E2 | frappe-ui fetched with git because GitHub tarball downloads are blocked here |
  | E3 | gunicorn instead of `bench serve` |
  | E4 | Telemetry off |

Exact commands: `scripts/setup-poc-env.md`.

## 5. Architecture diagram

Decision: **one Frappe site per tenant** (own database and DB user). Proprietary MyMark code talks to ERPNext
only through an HTTP adapter. Full rationale: `docs/phase-2/architecture.md`.

```mermaid
flowchart TB
    subgraph MyMark["MyMark proprietary layer"]
        FE["MyMark frontends"]
        BE["MyMark application backends"]
        GW["API Gateway / BFF<br/>(authN, tenant resolution, rate limits)"]
        AD["MyMark ERPNext Adapter (not built)<br/>tenant→site map, per-tenant API keys"]
        EV["Event receiver<br/>(webhook ingest, signature check)"]
    end
    subgraph ERP["ERP engine (open-source, GPL-3.0 / MIT)"]
        NG["Reverse proxy (nginx) — not used in POC"]
        WEB["Frappe web workers (gunicorn)<br/>REST API + Desk UI"]
        WK["Background workers + scheduler"]
        R[("Redis cache + queue<br/>keys prefixed per site")]
        S1[("site tenant-a<br/>own DB + DB user")]
        S2[("site tenant-b<br/>own DB + DB user")]
        FS[("Per-site files")]
    end
    FE --> BE --> GW --> AD
    AD -- "HTTPS REST, token per tenant" --> NG --> WEB
    WEB --> R
    WK --> R
    WEB --> S1
    WEB --> S2
    WEB --> FS
    WEB -- "Signed webhooks (HMAC-SHA256)" --> EV --> BE
```

Validated in the POC:
- Gunicorn web workers, per-site databases, per-site files and shared Redis with site prefixes.
- REST API with per-tenant tokens.
- Signed webhooks.

Not built: gateway, adapter, event receiver, nginx/HTTPS.

## 6. POC results

Five-domain results (`docs/phase-3/poc-report.md`; re-run log `poc/evidence/full-run-phase6-20261219-090056.log`):

| Domain | What was executed (examples) | Result |
|---|---|---|
| Accounting | Chart of accounts, journal entry, sales and purchase invoices, partial and full payments, AR/AP reports, GL = Trial Balance, P&L, Balance Sheet, role denials | **15/15** |
| HR (Frappe HR) | Employee creation, promotion, separation, leave allocation/application/balance, attendance, payroll calculation and posting to accounting, employee self-service protection | **13/13** |
| Procurement | Supplier, RFQ, supplier quotations, PO from cheapest quote with approval workflow, workflow bypass test, purchase receipt, PO/receipt/invoice reconciliation, audit trail | **13/13** |
| Inventory | Item, warehouse, stock receipts, FIFO-valued issue, transfer, quantity/valuation reconciliation, traceability, stock in accounting, Stock Balance report, role denial | **10/10** |
| Manufacturing | BOM, work order, material requirements, transfer to WIP, manufacture entry, quantity reconciliation, costing (with labour), traceability, accounting entries | **9/9** |
| Integration | Signed webhook delivered and verified; forged signature rejected; API v2 read equals v1 | **4/4** |

Phase 4 smoke tests:
- Native smoke tests on tenant-b: **6/6**. Retail: barcode, batch with expiry, pricing rule, POS sale. Garage-style: service visit, warranty claim.
- Extensions on ext-test: **6/7**. The Education Fees insert fails (EDU-01).

Phase 5 security: **17/24**, plus backup/restore PASS (§8, §11).

Not shown by this POC:
- Performance or concurrency.
- UI usability and print formats.
- Email.
- Regional tax and compliance.
- Multi-currency.
- Upgrades that run patches.

## 7. Fit-gap summary

Full analysis with test IDs: `docs/phase-4/fit-gap.md`.

| Vertical | Native (tested) | Extension (tested) | Custom app | External | Not validated | Not supported |
|---|---|---|---|---|---|---|
| People management | 6 | 0 | 0 | 1 | 8 | 0 |
| School management | 0 | 3 | 1 | 1 | 5 | 1 |
| Hotels & restaurants | 1 | 4 | 2 | 2 | 2 | 0 |
| Supermarkets | 6 | 0 | 1 | 1 | 4 | 0 |
| Garages & workshops | 4 | 0 | 3 | 1 | 3 | 0 |
| Manufacturing | 6 | 0 | 0 | 1 | 5 | 0 |
| **Total (72)** | **23** | **7** | **7** | **7** | **27** | **1** |

**Extension risk:**
- Education (v16) has a broken fee flow (EDU-01).
- Hospitality has had no commit since 2023 and declares no v16 support.

## 8. Security findings

Full report: `docs/phase-5/security-report.md` (state before hardening).
Status after hardening: `docs/phase-5/hardening.md` §4. The "Status" column below shows the status after hardening.

| ID | Severity (POC judgement) | Finding | Status |
|---|---|---|---|
| SEC-01 | High | Default Submit right on PO bypasses the approval workflow | Mitigated (permission removed; provisioning rule) |
| SEC-02 | High | `bench serve` on 0.0.0.0 with debugger | Mitigated (gunicorn on 127.0.0.1) |
| SEC-03 | High if exposed | socket.io on 0.0.0.0:9000 (with `ws` DoS advisories); Redis without password | **Fixed** (Unix socket; Redis password) |
| SEC-04 | Medium | Self leave approval allowed by default | **Fixed** |
| SEC-05 | High on shared host | `site_config.json` (DB password, encryption key) and backups readable by all local users | **Fixed** (files 600/640); shared `frappe` user remains |
| SEC-06 | Medium | Full tracebacks in API errors, including to anonymous callers | **Fixed** (no `DEV_SERVER`; `allow_error_traceback=0`) |
| SEC-07 | Medium | Login lockout per IP: one attacker can lock out everyone behind a shared IP; returns HTTP 500 | **Fixed** (real client IP, nginx rate limit); `cmd=login` route only covered by app lockout |
| SEC-08 | Medium | Two-factor authentication off | **Fixed** for manager roles (needs outgoing email) |
| SEC-09 | Medium | Backups unencrypted by default; key on same host when enabled | **Partly fixed** (encrypted; key copy in separate store; no off-host copy) |
| SEC-10 | Low | Restore to a new site loses the encryption key; API keys stop working | **Fixed** (runbook step tested) |
| SEC-11 | Medium | Known advisories: orjson ×3, pdfkit ×1 (no fix yet); frappe JS 66 unique (2 critical, 34 high), mostly build-time | Open |
| SEC-12 | Low | No security headers without nginx; nginx template has no CSP | **Partly fixed** (headers via nginx; full CSP not designed) |
| SEC-13 | Low | Session lifetime 170 h; Secure cookie only with HTTPS | **Fixed** (HTTPS, Secure, 12 h) |
| SEC-14 | Info | 76 guest-callable endpoints not reviewed | Open |
| SEC-15 | Medium | With backup encryption on, the config backup (DB password, encryption key) is still plain JSON despite its `-enc` name | Open (found during hardening) |

Passed security areas:
- Tenant isolation 7/7.
- Authentication 6/7.
- Role denials in Phase 3: 11 tests.
- Secrets masked in the API.
- Self sign-up off.
- Developer mode off.
- Backup → restore: data identical.

## 9. Licensing

Full document: `docs/phase-5/licensing.md`.

- Frappe: MIT. ERPNext, HRMS, Education, Hospitality: **GPL-3.0** (not AGPL). No AGPL dependency found.
- All upstream licence, attribution and trademark files are unchanged. No upstream source is committed to MyResoPlan.
- Dependency licence lists (Python 227, JS 498 packages) and a Python CycloneDX SBOM (229 components) are in
  `poc/evidence/security/dependencies/`. These GPL/LGPL/MPL dependencies were found:
  - GPL: `barcodenumber`, `mysqlclient`, `Unidecode`.
  - LGPL: several packages, including `qz-tray` (JS).
  - `@frappe/cloud-sdk` has no licence field.
- Working boundary: custom Frappe app treated as GPL-3.0; proprietary code only behind the HTTP adapter.
- Trademarks: "ERPNext" may not be used in a product name.
- **Counsel review: required, not done.** 10 questions in `licensing.md` §7.
- **No distribution** has taken place.

## 10. Defects and gaps

| ID | Type | Description | Status |
|---|---|---|---|
| SEC-01..15 | Security | See §8 | After hardening: 10 mitigated/fixed, 2 partly fixed, 3 open |
| D-02 | Design input | Stock Balance is an async (prepared) report | Adapter must support async reports |
| D-03 | API robustness | Wrong filter type returns HTTP 500 | Adapter must validate inputs; upstream candidate |
| D-04, D-05, D-06 | HR config gaps | Holiday List Assignment needed; Payroll Payable account type; group account accepted until posting | Added to provisioning rules |
| D-01, D-07, D-08, T-01..T-04 | Test defects | Fixed during the runs; earlier runs kept as evidence | Fixed |
| D-09 | Evidence hygiene | Phase 3 run 1 logged test-user API secrets locally (never committed) | Scrubbed; redaction added; secrets rotated |
| D-10 | Environment | GitHub tarballs blocked in sandbox | Worked around (E2) |
| EDU-01 | Upstream defect | Education v16 Fees insert fails (HTTP 500) | Open upstream |
| HOS-01, HOS-02 | Extension quirks | Hospitality setup and room-package naming | Worked around; design risk |
| CFG-01 | Setup rule | Serial/batch tracking off by default | Provisioning rule |
| GAP-01 | Coverage | 27 of 72 vertical features not validated | Open |
| GAP-02 | Architecture | Adapter, gateway, event receiver, nginx/HTTPS, identity (Firebase) mapping not built or tested | Open (connectors not authorized) |
| GAP-03 | Operations | Patch-bearing upgrades, performance, load between tenants, off-host backups not tested | Open |
| GAP-04 | Legal | Counsel review not done | Open, required before commercial use |
| GAP-05 | Evidence | The Phase 3 run log was git-ignored (`*.log`) and so missing from the repo | Fixed in this phase: both run logs added after a secret scan |

## 11. Test evidence

| Evidence | Location |
|---|---|
| Per-domain results and redacted API logs | `poc/evidence/{accounting,hr,procurement,inventory,manufacturing}/` (`results.json`, `results-runN.json`, `api_log.jsonl`) |
| Full-run logs | `poc/evidence/full-run-20261219-083003.log` (Phase 3), `poc/evidence/full-run-phase6-20261219-090056.log` (Phase 6 re-run, 60/60 + 4/4) |
| Integration | `poc/evidence/integration/` |
| Fit-gap | `poc/evidence/fit-gap/` (DocType inventory, extension and native smoke results, install log) |
| Security | `poc/evidence/security/results.json` (17/24), `raw_requests.jsonl`, `http-headers-login.txt` |
| Backup / restore | `poc/evidence/security/backup-restore.json` |
| Dependencies | `poc/evidence/security/dependencies/` (pip-audit, yarn audit, licence lists, SBOM) |

All API logs are redacted: Authorization headers and secret fields. A scan of all evidence against the 28
real secret values on the host found **0** matches (2026-12-19).

## 12. Files

```
README.md, UPSTREAM.md, .gitignore
docs/phase-1/  01-workspace-and-existing-source-inventory.md, 02-source-acquisition-and-audit.md
docs/phase-2/  architecture.md
docs/phase-3/  poc-report.md
docs/phase-4/  fit-gap.md
docs/phase-5/  security-report.md, licensing.md
docs/phase-6/  checkpoint-report.md   (this file)
poc/tests/     erpclient.py, common.py, run_all.sh, test_{accounting,hr,procurement,inventory,manufacturing}.py,
               test_webhook.py, test_extensions.py, test_vertical_native.py, test_security.py
poc/evidence/  per-domain, integration, fit-gap, security folders + full-run logs
scripts/       fetch-upstream.sh, check-no-secrets.sh, count-fitgap.py, setup-poc-env.md
deploy/        poc-sites.json (setup-wizard values, no secrets)
apps/myresoplan/, adapters/erpnext-adapter/   placeholders (README only; nothing built)
```

## 13. Branches and commits

- Branch: `main` only. Remote `origin` = `https://github.com/saidatthasharan/MyResoPlan.git`.
- Every push was made after checking the remote and branch.

| Commit | Description |
|---|---|
| fb0e42e | Initialize repository structure |
| 0b5822e | Phase 1 inventory, source audit, fetch script |
| 0da88fc | Phase 2 architecture |
| dc11726 | Accounting POC (15/15) |
| 75b93ca | Inventory POC (10/10) |
| f77ef06 | Procurement POC + SEC-01 |
| bf5a5c8 | Manufacturing POC (9/9) |
| 393c63d | HR POC (13/13) |
| 3b5d96e | Phase 3 report, runbook, webhook/API v2 |
| e90bb9d | Phase 4 evidence |
| 46101eb | Phase 4 fit-gap analysis |
| 41783e7 | Phase 5 security tests and evidence |
| 56afefc | Phase 5 security report and licensing |
| (this commit) | Phase 6 checkpoint report, re-run evidence, run logs |

## 14. Reproduce

Set up the environment as recorded in `scripts/setup-poc-env.md`. It needs Python 3.14, Node 24 and
MariaDB 10.6+, run as a non-root user. Get the pinned upstream source:

```bash
./scripts/fetch-upstream.sh
```

Run the five domain tests:

```bash
cd poc/tests && ./run_all.sh
```

Run the integration checks:

```bash
cd poc/tests && python3 test_webhook.py
```

Run the fit-gap smoke tests (`ext-test` and `tenant-b`):

```bash
cd poc/tests && python3 test_extensions.py && python3 test_vertical_native.py
```

Run the security tests. Wait more than 60 s between runs, because of the lockout test:

```bash
cd poc/tests && python3 test_security.py
```

Back up a tenant:

```bash
bench --site tenant-a.localhost backup --with-files
```

Recount the fit-gap tables:

```bash
python3 scripts/count-fitgap.py
```

## 15. Checkpoint status

### Checkpoint 1 — ERPNext functional coverage confirmed: **PASS WITH GAPS**

- Evidence for:
  - 60/60 domain checks, twice.
  - 23 vertical features passed natively, 7 through extensions (`docs/phase-4/fit-gap.md`).
- Gaps:
  - **27 of 72 features (38%) are not validated.** A DocType exists, but the feature was not executed.
  - 1 feature fails (EDU-01).
  - 7 need custom apps; 7 need external systems.
  - Two verticals (schools, hotels/restaurants) are a weak fit.
- Coverage is confirmed **for what was tested only**. No percentage is claimed.

### Checkpoint 2 — GPL implications documented and commercial review flagged: **PASS**

- Evidence:
  - `docs/phase-5/licensing.md`: component licences, preserved notices, dependency licence inventory, SBOM,
    trademark policy, proprietary/open-source boundary, no-distribution status.
  - 10 counsel questions.
  - The commercial review is flagged in the licensing doc, the architecture doc and this report.
- Note: this checkpoint is documentation and flagging, both done. **The counsel review itself has not
  happened (GAP-04).** It blocks commercial use, not the next technical phase.

### Checkpoint 3 — Accounting, HR, procurement, inventory, manufacturing POC executed: **PASS**

- Evidence: 60/60 checks across all five domains, with redacted API logs, report outputs and GL checks.
  - Final Phase 3 run: `full-run-20261219-083003.log`.
  - Repeated in this phase: `full-run-phase6-20261219-090056.log`.
- Limits, stated so this is not read as more than it is:
  - Synthetic, small data.
  - Single user.
  - API-level only (no UI screenshots).
  - No regional tax or compliance.
  - Sandbox deviations E1–E4.

### Checkpoint 4 — Engine and integration architecture validated: **PASS WITH GAPS**

- Validated with evidence:

  | Item | Evidence |
  |---|---|
  | Site-per-tenant isolation | T1–T7: API, header override, DB user, files, Redis prefixes |
  | Per-tenant token auth and role-based access | U1–U3, Phase 3 role denials |
  | Signed webhooks | I1–I3 |
  | API v2 read parity | I4 |
  | Backup and restore with identical data | `backup-restore.json` |
  | No-op migrate | 7 s per site |

  Open questions answered or partly answered:
  - Q1: answered.
  - Q2, Q3, Q4: partly. Q3: Redis cache is prefixed per site, but queue and worker separation under load
    was not tested.
  - Q5: no-op migrate only.
- Not validated:
  - MyMark adapter, gateway and event receiver: not built, because connector work is not authorized.
  - Identity mapping to MyMark/Firebase users.
  - nginx/HTTPS.
  - Patch-bearing upgrades and performance.
- Security hardening was applied and re-tested afterwards (36/36). Remaining open: SEC-11, SEC-14, SEC-15.
  Partly fixed: SEC-09 (no off-host backups), SEC-12 (no full CSP). This does not change the checkpoint
  status: the adapter, identity mapping and upgrades are still not validated.

## 16. Recommended next action

**Stop here. No Phase 7 work (MyCuRe, connectors) has started. It waits for your explicit authorization.**

These are decisions for you; none has been started:

1. **Legal:** send `docs/phase-5/licensing.md` §7 to counsel. This is needed before any customer pilot or
   commercial launch.
2. **Security hardening: done** (authorized after this report; see `docs/phase-5/hardening.md`).
   Re-test 36/36; regression 60/60. Still open before any customer environment:
   - real certificate and mail service;
   - off-host backups (and SEC-15);
   - full CSP;
   - guest-endpoint review;
   - dependency updates.
3. **Coverage:** test the "not validated" features for the verticals MyMark will launch first. This closes
   the main gap in Checkpoint 1.
4. **Phase 7:** start only on your instruction. If authorized, the first step would be the adapter design
   against the Phase 2 contract.
