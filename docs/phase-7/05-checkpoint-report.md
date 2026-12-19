# Phase 7 checkpoint report: secure repository, MyCuRe audit, adapter, integration

Date: 2026-12-19. Every result below comes from a real run, and each one names its evidence file under `poc/evidence/phase-7/`.

> **The stop condition holds.** No connector for Salesforce, HubSpot, Dynamics 365, SAP, Odoo or any other third-party system was started. Work stops here until you approve.

## 1. Status by priority

| Priority | Status | Main documents | Evidence |
|---|---|---|---|
| P0 Repository privacy and secrets | **Partly done.** The history audit is complete: no secrets or personal data found. **The repository is still PUBLIC**, because this session is not allowed to change repository settings. | `01-repository-security-audit.md` | `gitleaks-history.json`, `detect-secrets-head.json` |
| P1 MyCuRe source audit | **Done** (read-only; nothing in the CRM was modified during the audit) | `02-mycure-source-audit.md` | `gitleaks-mymark-crm.json`, `mymark-crm-test-runs.txt` |
| P2 MyResoPlan adapter | **Done**, tested live | `03-adapter-design.md` | `adapter-test-runs.txt`, `adapter-audit-summary.json` |
| P3 MyCuRe ⇄ MyResoPlan integration | **Done on a new branch, not merged**, tested live end-to-end | `04-mycure-integration.md` | `mycure-integration-test-runs.txt`, `mycure-integration-erp-verification.txt` |
| P4 Verification | **Done** (results in §2) | this report | all of the above, plus `regression-after-adapter.txt` |

## 2. Verification results (actual runs)

| Check the prompt asked for | What was run | Result |
|---|---|---|
| CRM unit tests | vitest unit files on the integration branch | Existing 33/33 pass; new 6/6 pass. |
| API integration tests | Adapter against live tenant-a and tenant-b. CRM against a stand-in adapter (real PostgreSQL). Live chain CRM → adapter → ERPNext → webhooks → CRM. | Adapter **16/16** (run twice). CRM **8/8**. Live chain **6/6** on run 2; run 1 was 5/6 because of a test-data flaw (§4 F1). |
| Tenant isolation tests | Adapter T06, T07, T09, T10 and T12. CRM E04 and E08. Live L06. | All pass. Tenant-b gets 404 for tenant-a's customers, sales orders, invoices, report runs and events. Workspace A gets 404 for workspace B's records. Each workspace's calls carry only its own ERP tenant. |
| Authentication and authorization tests | Adapter: 7 unit tests plus T02 and T03. CRM: E01, E02 and E07. | All pass. Refused as expected: missing, forged, expired, alg-none, wrong-audience and over-long tokens; a tenant or scope outside the grant (403); a viewer trying to write (403). |
| Regression tests | All MyResoPlan POC suites, run against the sites after the adapter provisioning. The 87 existing CRM tests. | **No change from before Phase 7.** Domain 60/60, security 40/40, integration 4/4, native 6/6, extensions 6/7, unproven features 29/31. The same 3 known failures (EDU-01 / X2, R4 offline POS, S4b report card) appear, and nothing new. CRM 87/87. |
| Build and deployment checks | Adapter: `tsc`, `npm audit`, and a start-up as its own process from config (`/health` returned 200). CRM: `tsc` and `vite build`. | Adapter: 0 type errors, 0 vulnerabilities, started and served the live tests. CRM: 0 type errors; the build passes with the existing >500 kB chunk warning. **Nothing was deployed outside this sandbox.** |

## 3. What exists now

| Item | Where |
|---|---|
| Adapter (MyMark proprietary, REST-only, no ERPNext code) | `MyResoPlan/adapters/erpnext-adapter/`, commit `df58ec2` on `main` |
| Per-tenant ERPNext provisioning | `adapters/erpnext-adapter/scripts/provision_tenant.py`, run on tenant-a and tenant-b |
| CRM integration code | `MyMark_CRM`, branch `claude/mycure-erp-adapter-integration`, commit `635d09e` (1,076 lines added, 0 removed) |
| Secrets created | Only in `/root/.mymark-poc/adapter/` (mode 600): 2 ERP API keys, 2 webhook secrets, client and subscriber keys. **None are in either repository.** Before each commit, every staged file was checked against all 108–109 known secret values: 0 matches. gitleaks also reported no leaks. |

**Synthetic test records left on the ERPNext sites:**
- Customers named `IT Adapter Customer …`, `… (E2E A …)` / `… (E2E B …)` and `Synthetic NoRef …`.
- Sales orders SAL-ORD-2026-00006 to 00008 on tenant-a.

## 4. Problems found during the work

| # | Problem | Status |
|---|---|---|
| F1 | Live run 1, L06: tenant-b returned a customer with tenant-a's name. | **A test flaw, not a leak.** Both sample workspaces seed identical names, so tenant-b had its own separate record (different `mymark_ref`). Fixed, and run 2 passes. Both runs are kept in the evidence. |
| F2 | ERPNext webhooks were refused with 415. | Frappe sends webhooks without a Content-Type header. Fixed in provisioning; the adapter still requires JSON. |
| F3 | 5 event deliveries failed (receiver offline). | Expected, but it proves events are lost while MyCuRe is down. This is open item G6: a durable outbox is needed. |
| Earlier, P0 | I first called the leaked appointment `verification_token` a bypass. | Corrected after reading the source: it is a stored hash, not the key itself. SEC-16 was downgraded to info. |

## 5. Decisions and actions only you can take

| # | Action | Why | Blocking? |
|---|---|---|---|
| A1 | **Make `saidatthasharan/MyResoPlan` private:** Settings → General → Danger Zone → Change visibility. Check afterwards that an anonymous request returns 404. | It is public now. GitHub refused this session's attempt to change the setting. | Yes, for anything sensitive |
| A2 | Make `MyMark_CRM` private too, if it is meant to be (it is anonymously readable). | Audit finding C-11 | Your call |
| A3 | Restrict the Firebase/GCP web API key committed in `firebase-applet-config.json`, in Google Cloud (allowed referrers and APIs). | Audit finding C-05 | Recommended now |
| A4 | Confirm `feat/workspace-invitations` as MyCuRe's base branch (D1). Decide whether to open a pull request for `claude/mycure-erp-adapter-integration`. | Nothing was merged; no pull request was opened. | Before merge |
| A5 | Confirm that the CRM repository's blueprint (`docs/CRM_PRODUCT_BLUEPRINT.md`) is MyCuRe's target functionality (D5). | The gap list in `02` depends on it. | Before more CRM features |
| A6 | Approve, change or reject the next step (§7). | Stop condition | Yes |

## 6. Known gaps (honest list)

**Adapter** (details in `03` §5)
- In-memory state: one instance only (G1).
- Plain HTTP on localhost, with no TLS of its own (G2).
- The Accounts User role is broader than needed (G3).
- Shared-secret tokens (G4).
- Token IDs (`jti`) can be reused within a token's lifetime (G5).
- No durable event outbox (G6).
- No OpenAPI file (G7).
- The audit log is a local file (G8).
- Limited operations (G9).

**Integration** (details in `04` §5)
- No UI.
- No CRM ↔ ERP product mapping.
- No ongoing two-way sync after the first link.

**Not addressed in Phase 7**
- CRM audit findings C-03 (rate limits and security headers), C-04 (token revocation check) and C-05 (key restriction).
- No CI pipeline or container image for the adapter.
- No deployment beyond the sandbox.

## 7. Proposed next step (awaiting approval)

In order: (1) you complete A1–A5; (2) harden what Phase 7 built — G1, G3, G6 and a CI job for the adapter; (3) only then design the first third-party connector, one system at a time, following the same adapter pattern.
