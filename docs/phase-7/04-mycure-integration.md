# Phase 7 · Priority 3: MyCuRe ⇄ MyResoPlan integration

**Status: implemented on a new MyMark_CRM branch and tested end-to-end against the live POC.**
**Not merged.**

| Item | Value |
|---|---|
| Repository | `saidatthasharan/MyMark_CRM` |
| Branch | `claude/mycure-erp-adapter-integration`, commit `635d09e` |
| Based on | `feat/workspace-invitations` @ `1190022`. This was the recommended base in decision D1 of `02-mycure-source-audit.md`; **your confirmation is still needed**. |
| Untouched | `main` (`803d8de`) and every existing branch. Checked with `git ls-remote` after the push. |
| Change size | 10 files, **1,076 lines added, 0 removed**. No migration and no new dependency. |
| Pull request | None opened. Opening one is your decision. |

## 1. What was built, and why this way

Following the audit's direction: reuse what works, keep MyCuRe's logic independent of ERPNext, and integrate through the adapter.

**Reused**
- The CRM's existing `integrations` row with `product_key = 'erp_ops'`. The workspace admin switches it on or off with the existing integrations API.
- The existing `external_record_mappings` table.
- The existing permission catalogue, `resolveTenantContext`, `findActiveAccount` and `writeAuditLog`.

**New code, in `src/server/erp/` (plus a one-line registration in `crmRoutes.ts` and two lines in `server.ts`):**
- **`adapterClient.ts`**
  - Calls the adapter, signing a 60-second HS256 token for exactly one scope.
  - Maps the CRM workspace to an ERP tenant **only from operator configuration** (`ERP_ADAPTER_TENANT_MAP`), and refuses a map that gives one ERP tenant to two workspaces.
  - Builds stable idempotency keys.
  - Translates adapter errors into CRM errors.
- **`erpRoutes.ts`** (endpoints, each checking an existing permission)
  - `GET /erp/status`: integrations:manage
  - `GET /erp/items`: opportunities:read
  - `POST /accounts/:id/erp-link`: accounts:write
  - `GET /accounts/:id/erp-finance`: accounts:read
  - `POST /opportunities/:id/erp-sales-order`: opportunities:write, and only for a **won** deal
- **`erpEvents.ts`**: `POST /api/integrations/erp/events`. It accepts only adapter events with a valid signature, a timestamp within ±5 minutes, and an event ID not seen before. It marks the matching links `synced` and writes an audit row.
- **Docs and config:** `docs/api/erp-integration.md`, plus the new setting names (no values) in `.env.example`.

**Security decision found during design.** It would have been natural to let a workspace admin type in the ERP tenant ID. That would let one customer point their workspace at another company's ERP data. The mapping is therefore a server-side operator setting, which workspace users cannot change.

## 2. The flow, as tested live

```
MyCuRe user (workspace A) ──link account / won deal──▶ MyCuRe API ──signed token (tenant-a)──▶ adapter
      ▲                                                                                │ REST over TLS
      │ signed event (synced)                                                          ▼
MyCuRe event receiver ◀──signed event── adapter ◀──signed ERPNext webhook── ERPNext tenant-a site
```

## 3. Test results (actual)

| Suite | Result | Evidence |
|---|---|---|
| CRM baseline on the branch, before any change | tsc OK, 87/87 | Run 2 file (the same 87 tests) |
| CRM unit tests, new | 6/6 | `mycure-integration-test-runs.txt` |
| CRM integration against a stand-in adapter (real PostgreSQL), new | 8/8 | same |
| **Live end-to-end: MyCuRe → adapter → ERPNext → webhooks → MyCuRe**, new | **6/6 on run 2** (run 1: 5/6, see §4) | same, plus `mycure-integration-erp-verification.txt` |
| Whole CRM suite, run 2 | **107/107** | same |
| CRM `tsc --noEmit` | 0 errors | — |
| CRM `vite build` | Passes. The existing >500 kB chunk warning was already present before this work. | — |

**What the live test proved** (records checked again directly in each ERPNext database):
- Linking workspace A's account created ERPNext customer `Deccan Precision Manufacturing (E2E A mxuolkkf)` in **tenant-a**, with `mymark_ref = mycure-e2e-mxuolkkf-t1-account-1`. Linking again returned the same record.
- The finance view returned real ERPNext receivables for that customer.
- The won opportunity became **submitted** sales order `SAL-ORD-2026-00008` (docstatus 1, total 250.00) in tenant-a. Creating it again returned the same order.
- ERPNext's own webhooks (customer created and updated, sales order submitted) went through the adapter and back to MyCuRe. MyCuRe marked both links `synced`.
- Workspace B's account landed in **tenant-b** with its own reference (`…-t2-account-5`). Asked with tenant-b's token, the adapter returned 404 for tenant-a's customer.

**Tests the stand-in adapter covers** (not testable live without breaking things):
- A viewer is refused (403) for link, order and status.
- Workspace A gets 404 on workspace B's records.
- Every call workspace B makes carries only `tenant-b`.
- A deal that is not won gets 409.
- Bad lines get 400.
- An ERP validation error becomes 422 with the ERP's message.
- Refused service credentials become 502 with no detail.
- An unreachable adapter becomes 503.
- For events: a wrong key, a stale timestamp, a replay, and an event from tenant-b naming tenant-a's order are each refused or ignored.

## 4. Failures found and how each was resolved

| # | What happened | Cause | Resolution |
|---|---|---|---|
| F1 | Live run 1, **L06 failed**: tenant-b returned 200 for tenant-a's customer name. | **A flaw in my test, not a leak.** Both sample workspaces seed identical account names, and I gave them the same suffix. tenant-b had its **own, separate** customer with that name: in tenant-b the name belongs to the record with reference `…-t2-account-5`, while tenant-a's record has `…-t1-account-1`. | Suffixes are now per workspace (`E2E A` / `E2E B`). Run 2 passes. Both runs are in the evidence file. |
| F2 | Adapter integration run 1: ERPNext webhooks got 415. | Frappe sends webhooks **without** a `Content-Type` header (`webhook.py get_webhook_headers`), and the adapter requires JSON. | The provisioning script now sets `Content-Type: application/json` on each webhook. The adapter stays strict. |
| F3 | The adapter's audit log shows 5 failed event deliveries (`ECONNREFUSED`). | 4 were tenant-b events that arrived after the test had stopped its receiver. 1 came from the regression run while no CRM was running. | **Expected for this POC, and it confirms gap G6:** events are lost if MyCuRe is down. Needed before production: a durable outbox with retry. |

## 5. What is not done

- No UI. These are server APIs only; MyCuRe's React screens do not call them yet.
- No product mapping between CRM and ERP: the caller supplies ERP item codes.
- After the first link, account edits are not pushed to ERPNext, and ERPNext edits are not copied back (they are recorded as events only).
- Gaps carried from the adapter: in-memory state (G1), shared-secret tokens (G4), no durable outbox (G6). See `03-adapter-design.md` §5.
- The CRM security findings from the audit (C-03 missing rate limits and security headers, C-04 tokens not checked for revocation, C-05 committed Firebase key) are **not fixed** by this work. This work does not touch them.
