# Phase 3: Proof of concept report

Date executed: 2026-12-19. Environment: one Linux container (4 CPU, 15 GB RAM), not reachable
from the internet. All data is **synthetic**. Every PASS below comes from a check that ran against
the live ERPNext API and compared the result with an expected value written before the run.
Evidence is in `poc/evidence/` (one `api_log.jsonl` per domain with credentials redacted,
`results.json` = final run, `results-runN.json` = earlier failed runs kept for transparency).

## 1. Environment as built

| Component | Version | Source |
|---|---|---|
| Frappe Framework | 16.67.1 (ecba56a1) | pinned tag, verified commit |
| ERPNext | 16.64.0 (d2275897) | pinned tag, verified commit |
| Frappe HR | 16.61.0 (89e50d1d) | pinned tag, verified commit |
| Python | 3.14.6 | `uv python install 3.14` |
| Node.js | 24.24.0 LTS | nodejs.org tarball, SHA-256 verified |
| MariaDB | 10.11.14 | Ubuntu 24.04 package (Frappe minimum 10.6; Frappe CI uses 11.8) |
| Redis | 7.0.15 | preinstalled |
| bench CLI | 5.32.0 | `uv tool install frappe-bench` |

Topology: one bench with **two sites**, each with its own MariaDB database and DB user:
`tenant-a.localhost` (Tenant A Manufacturing Ltd, TAM) and `tenant-b.localhost` (Tenant B Retail Ltd, TBR).
Both have ERPNext and HRMS installed and use the US Standard chart of accounts and FY 2026.
Web server: gunicorn bound to **127.0.0.1:8000**.

Secrets (DB root password, admin passwords, API keys) live in `/root/.mymark-poc/` (mode 600),
**outside the repository**. A pre-commit hook (`scripts/check-no-secrets.sh`) blocks credential-like content.

### Deviations from a standard install (all sandbox-specific, upstream source unchanged)

| # | Deviation | Reason |
|---|---|---|
| E1 | bench runs as a dedicated `frappe` user, not root | bench refuses to run as root (good practice) |
| E2 | `frappe-ui` (commit 85de151a) fetched with `git` and referenced as `file:` in the **local bench copy** of `frappe/island-toolchain` and `hrms/islands` package.json/yarn.lock | This sandbox's network policy returns 403 for GitHub tarball downloads (codeload/api.github.com) while allowing `git` clone. Same commit, same content. **Not needed in a normal environment.** |
| E3 | Procfile `web:` switched from `bench serve` to gunicorn on 127.0.0.1; `watch:` disabled | `bench serve` hard-codes 0.0.0.0 with the Werkzeug debugger on (see SEC-02) |
| E4 | Telemetry explicitly disabled (`System Settings.enable_telemetry = 0`) | Data-minimization; telemetry only activates with a `pulse_api_key` in site config, which these sites do not have |

## 2. Results by domain (final full run: `poc/evidence/full-run-20261219-083003.log`)

| Domain | Checks | Final result | Runs until pass | Evidence folder |
|---|---|---|---|---|
| A. Accounting | 15 | **15/15 PASS** | 2 (run 1: test lookup bug) | `poc/evidence/accounting/` |
| B. HR (Frappe HR) | 13 | **13/13 PASS** | 3 (configuration gaps, see D-04..D-06) | `poc/evidence/hr/` |
| C. Procurement | 13 | **13/13 PASS** | 4 (incl. security finding SEC-01) | `poc/evidence/procurement/` |
| D. Inventory | 10 | **10/10 PASS** | 3 (D-02, D-03) | `poc/evidence/inventory/` |
| E. Manufacturing | 9 | **9/9 PASS** | 2 (run 1 GL check too weak, strengthened) | `poc/evidence/manufacturing/` |
| Integration (webhook + API v2) | 4 | **4/4 PASS** | 2 | `poc/evidence/integration/` |

All 60 domain checks passed together in one final run (`poc/tests/run_all.sh`).

### A. Accounting

| ID | Scenario | Expected | Actual (final run) |
|---|---|---|---|
| A1 | Company + chart of accounts | USD company, ledgers under 5 root types | 71 ledger accounts, all 5 root types |
| A2 | Journal entry | Dr Cash 50,000 / Cr Capital Stock 50,000 | GL balanced 50,000/50,000 |
| A3 | Sales invoice | 10,000 receivable + income | Dr Debtors / Cr Service 10,000 |
| A4 | Purchase invoice | 2,000 payable + expense | Cr Creditors 2,000 |
| A5 | Partial customer payment | Outstanding 4,000, Partly Paid | 4,000, Partly Paid |
| A6 | Full supplier payment | Outstanding 0, Paid | 0, Paid |
| A7 | Accounts Receivable report | Invoice open at 4,000 | 4,000 |
| A8 | Accounts Payable report | Paid bill not open | not listed |
| A9 | GL vs Trial Balance | Debits = credits = TB totals | equal (ledger-wide) |
| A10a | Profit & Loss | Report profit = GL income − expense | equal |
| A10b | Balance Sheet | Assets = Liabilities + Equity + profit; report = GL | equal |
| A11a-d | Role-based access via API | Accounts User reads invoices; Stock User denied invoice read and JE create; Accounts User cannot delete Company | as expected (403 PermissionError) |

### B. HR

| ID | Scenario | Actual |
|---|---|---|
| B1 | 3 synthetic employees created with HR Manager key | Active |
| B2 | Promotion (Engineer → Manager) and separation (status Left) | applied |
| B3 | Leave: 10 allocated, 2 days approved | balance 8 |
| B4 | Attendance: Present marked; duplicate refused; leave creates 2 "On Leave" records | as expected |
| B5a | Payroll: base 50,000 → 25,000 / 10,000 / 15,000; tax 200 | gross 50,000, net 49,800, 26/26 payment days |
| B5b | Payroll Entry → accrual JE | Dr Salary 50,000 / Cr Payroll Payable 49,800 / Cr Prof. Tax Payable 200 |
| B6a-e | Employee self-service protection | own record readable; other employee 403; only own salary slips visible; Stock User 403 on salary slip; employee cannot edit own record |
| B7 | HR API listing | 3 employees with designation/status |

### C. Procurement

| ID | Scenario | Actual |
|---|---|---|
| C0 | Hardening: Purchase User has no Submit/Cancel on PO | applied (see SEC-01) |
| C1 | Suppliers via API | 2 suppliers |
| C2a/b | RFQ: buyer drafts, cannot submit (ERPNext default: Purchase Manager submits); manager submits | as expected |
| C3 | Supplier quotations from RFQ | 900 and 850, linked to RFQ |
| C4a | PO from cheapest quote | 850 to Supplier Beta, state Draft |
| C4a2 | Buyer direct submit (workflow bypass attempt) | 403 after hardening |
| C4b | Buyer approves own PO | refused (WorkflowTransitionError), stays Pending Approval |
| C4c | Manager approves | Approved, docstatus 1 |
| C5 | Purchase receipt by Stock User | 100 received, PO 100% received |
| C6 | PO = PR = PI reconciliation | 850 = 850 = 850, 100% billed, invoice lines link PO and PR |
| C7 | PO via API (buyer key) | readable with workflow state |
| C8 | Audit trail | creator = buyer; Version log shows workflow changes by buyer and manager |

### D. Inventory

| ID | Scenario | Actual |
|---|---|---|
| D1/D2 | Item (FIFO) and warehouse via API | created |
| D3 | Receipts 100@10 and 50@12 by Stock User key | 1,000 and 600 |
| D4 | Issue 120, FIFO | 1,240 |
| D5 | Transfer 10 to Stores | 120 |
| D6 | Bin quantities and values | Main 20/240, Stores 10/120 |
| D7 | Stock ledger traceability | 5 entries, all linked to the 4 vouchers, net 30/360 |
| D8 | Perpetual inventory GL | Stock In Hand net 360 |
| D9 | Stock Balance report | 30 / 360 |
| D10 | Accounts User cannot post stock | 403 |

### E. Manufacturing

| ID | Scenario | Actual |
|---|---|---|
| E1 | BOM: chair = 2 wood @5 + 8 screws @0.25 | material cost 12.00 |
| E2/E3 | Work order for 10 (Manufacturing User key); requirements | 20 wood, 80 screws |
| E4 | Transfer to WIP | WIP stocked, WO transferred 10 |
| E5 | Manufacture with 30.00 labour | consumed 20/80, produced 10, WO Completed |
| E6 | Quantity reconciliation | FG 10, Stores 80/920, WIP 0 |
| E7 | Costing | 15.00 per chair, 150.00 total (120 material + 30 labour) |
| E8 | Consumption traceability | wood: +100, −20/+20, −20 from WIP on the Manufacture entry linked to the WO |
| E9 | Accounting | Dr Stock In Hand 30 / Cr Expenses Included In Valuation 30; total bin value = Stock In Hand GL |

### Integration checks (architecture open questions)

| ID | Question | Result |
|---|---|---|
| I1-I3 | Q1: can webhooks be signed? | **Yes.** Delivered on Supplier insert; `X-Frappe-Webhook-Signature` = base64(HMAC-SHA256(secret, raw body)) verified; wrong secret does not match |
| I4 | Q2: is API v2 usable? | `/api/v2/document/<DocType>` returns the same data as v1. The POC used v1 throughout; v2 is not yet evaluated beyond this read check |
| - | Q5: migration time | No-op `bench migrate` on one site: **7 s**. Upgrades that run patches were **not measured** |

## 3. API examples (from evidence logs)

Create sales invoice (`poc/evidence/accounting/api_log.jsonl`):

```http
POST /api/resource/Sales%20Invoice
Host: tenant-a.localhost
Authorization: <redacted>   (token <api_key>:<api_secret>)

{"company": "Tenant A Manufacturing Ltd", "customer": "POC Customer A1", "posting_date": "2026-12-19",
 "due_date": "2026-12-19", "items": [{"item_code": "POC-SVC-CONSULT", "qty": 10, "rate": 1000, "income_account": "Service - TAM"}]}

200 → {"data": {"name": "ACC-SINV-2026-00001", "grand_total": 10000.0, "outstanding_amount": 10000.0, "docstatus": 0, "status": "Draft"}}
```

Then submit via `POST /api/method/frappe.client.submit` with the full document.

Denied request (Stock User key reading an invoice):

```http
GET /api/resource/Sales%20Invoice/ACC-SINV-2026-00001   (client tenant-a:poc.stock@tenant-a.example.com)
403 → {"exc_type": "PermissionError"}
```

## 4. Defects and findings

| ID | Type | Description | Status |
|---|---|---|---|
| **SEC-01** | **Security (ERPNext default config)** | With default permissions Purchase User has **Submit** on Purchase Order. Calling `frappe.client.submit` on a Draft PO moves it straight to the first submitted workflow state ("Approved"), **bypassing the approval workflow** (`frappe/model/workflow.py`: no transition check when the state field is unchanged; `set_workflow_state_on_action` then sets the submitted state). Reproduced: `procurement/results-run2.json`, PO `PUR-ORD-2026-00001`. | **Mitigated by configuration**: remove Submit/Cancel from non-approver roles on every workflow-controlled DocType. Verified in C4a2. Needs to be a standard MyResoPlan provisioning rule. |
| **SEC-02** | Security (dev tooling) | `bench serve` (dev server) binds **0.0.0.0** with the Werkzeug **interactive debugger** enabled (`frappe/app.py`). | Mitigated: gunicorn on 127.0.0.1. Never use `bench serve` outside a laptop. |
| SEC-03 | Security (dev config) | socket.io listens on 0.0.0.0:9000; Redis runs without auth (`use_redis_auth: false`). | Open (acceptable in an unexposed sandbox; must be fixed for any shared environment). Phase 5 |
| SEC-04 | Security (HR default) | `prevent_self_leave_approval` is 0 by default in HR Settings. | Open. Recommend enabling at provisioning. Phase 5 |
| D-01 | Test defect | Balance Sheet summary rows are labelled with literal quotes (`'Total Asset (Debit)'`); lookup failed. | Fixed in test (accounting run 2) |
| D-02 | Behaviour / design input | Stock Balance is a **prepared report**: by default `query_report.run` queues it and returns no rows. | Test uses `ignore_prepared_report`. Adapter must support async reports |
| D-03 | API robustness | Passing a string where a report expects a list (MultiSelectList `item_code`) returns **HTTP 500** (unhandled AttributeError) rather than a validation error. | Test fixed. Adapter must validate inputs. Candidate upstream issue |
| D-04 | Configuration gap | Frappe HR v16 needs a **Holiday List Assignment**; a company default holiday list alone fails leave applications. | Added to provisioning |
| D-05 | Configuration gap | Payroll requires `account_type = Payable` on "Payroll Payable"; the US Standard chart leaves it blank. | Added to provisioning |
| D-06 | Validation gap | A **group** account ("Duties and Taxes") was accepted in a Salary Component account mapping; failure only appears at payroll posting (Payroll Entry status Failed). | Ledger account used. Provisioning must map ledger accounts |
| D-07 | Test defect | `expect_denied` only accepted 403; workflow refusals use HTTP 417 `WorkflowTransitionError`. | Fixed |
| D-08 | Test weakness | Manufacturing run 1 "GL balanced" check passed on 0 GL rows (all warehouses share one stock account). | Strengthened with labour cost (run 2) |
| D-09 | Evidence hygiene | First accounting run logged API secrets returned by `generate_keys` into the local evidence file (never committed). | Log scrubbed, recursive redaction added, affected test-user secrets rotated |
| D-10 | Environment | GitHub tarball downloads (codeload) blocked in this sandbox. | Worked around (E2); not a product issue |

## 5. What this POC does NOT show

- Performance and concurrency (single user, small data).
- Upgrades that run patches; backup/restore; tenant-isolation attacks (planned for Phase 5).
- UI usability, print formats, e-mail, multi-currency, taxes/regional compliance (no regional app installed).
- Desk UI screenshots: none were taken; evidence is API logs and report outputs.
- Vertical-specific workflows (school, hotel, garage, retail POS): Phase 4 fit-gap.

## 6. Reproduce

See `scripts/setup-poc-env.md` for the exact commands, then:

```bash
cd poc/tests && ./run_all.sh && python3 test_webhook.py
```
