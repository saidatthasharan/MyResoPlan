# Phase 7 planning, redone as a critical review (2026-12-19)

Purpose: plan Phase 7 again from scratch, then compare that plan with what was already built (`03`, `04`). This review is planning only: no code was changed.

**CRM repository, re-checked read-only today.** Every branch is unchanged since the audit:

| Branch | Head |
|---|---|
| `main` | 803d8de |
| `feat/workspace-invitations` | 1190022 |
| `claude/mycure-erp-adapter-integration` | 635d09e (PR #7, open) |

The audit in `02` still holds.

## 1. Facts the plan rests on (from `02`, verified)

- **Stack.** MyCuRe is Express, React, Drizzle and PostgreSQL, with Firebase Auth. It keeps every workspace in one shared database, separated by a `tenant_id` column. ERPNext instead gives each tenant its own site and database. The mapping between the two is therefore one-to-one, CRM workspace ↔ ERP site.
- **Permissions.** Role-based permissions exist on the feature branches only; `main` has none (findings C-01 and C-02). Any integration has to sit on top of `feat/workspace-invitations`, which is not merged.
- **Existing integration hooks.** The CRM already has an `integrations` row named `erp_ops` and a table `external_record_mappings`.

## 2. Data ownership (who is the master copy)

| Data | Master | The other side keeps |
|---|---|---|
| Accounts, contacts, leads, opportunities, activities | MyCuRe | ERP: a customer record created at the first link |
| Customers' financial data, sales orders, invoices, payments, stock, items, prices | ERPNext | CRM: the link (ERP ID) and read-only views |
| The CRM ↔ ERP ID link | MyCuRe (`external_record_mappings`), with a mirror in ERPNext's `mymark_ref` field | — |

## 3. The smallest workable contract (fresh design)

| # | Need | Operation | Must have? |
|---|---|---|---|
| C1 | Sell to a CRM account in the ERP | Link an account to an ERP customer, idempotently | Yes |
| C2 | A won deal becomes an order | Create a sales order from a won opportunity, idempotently | Yes |
| C3 | Sales staff see what a customer owes | Read open invoices and the amount receivable | Yes |
| C4 | Pick what to sell | List items | Yes |
| C5 | The CRM learns about ERP changes | Events (pushed by the ERP, or pulled by the CRM) | No: polling is enough for a first release |
| C6 | Reports | Run reports asynchronously | No |

**Security rules any version must keep:**
- The tenant comes from a verified service token and is never taken from the request.
- The CRM ↔ ERP tenant mapping is set by operators.
- Each tenant gets its own least-privilege ERP user.
- Every create needs an idempotency key.
- Errors returned to callers never contain tracebacks.
- Every request is audit-logged.

## 4. Comparison with what is built

| Item | Built? | Assessment |
|---|---|---|
| C1–C4 | Yes; tested live 6/6, CRM suite 107/107 | Meets the minimum |
| C5 events (signed push, plus a pull feed) | Yes | **More than the minimum.** Keep it, but treat it as unreliable: events are lost while the CRM is offline (gap G6, seen 5 times). |
| C6 async reports | Yes, in the adapter only; the CRM does not use it | **More than the minimum.** It is harmless and tested. Leave it out of the CRM contract until it is needed. |
| Security rules in §3 | Yes | Met |

**Conclusion:** a rebuild is not justified. What is built covers the minimum, and the extra parts are isolated.

## 5. New findings from this review (not in `03` or `04`)

| # | Finding | Risk | Proposed fix | Material change? |
|---|---|---|---|---|
| R1 | **Linking always creates a NEW ERP customer.** If an ERP tenant already has that customer, linking creates a duplicate. There is no way to "link to an existing ERP customer". | High, for any tenant that already has ERP data | Add an optional `erpCustomerId` to the link request. The adapter confirms the customer exists in that tenant, then the CRM stores the link. | Yes: new API behaviour |
| R2 | **One CRM client key reaches every ERP tenant.** The client `mycure` is granted all tenants, with a shared HS256 secret. If that key leaks, every tenant is exposed. | High | Short term: one key per environment, and rotate it. Better: asymmetric keys (the adapter holds only the public key) or mTLS (G4). | Yes: security architecture |
| R3 | **Currency is not reconciled.** CRM opportunity amounts use the workspace currency (INR by default); ERP orders use the company currency. Nothing compares or converts them. | Medium | Store the ERP total and currency on the link, and show both values. Do not convert. | No |
| R4 | **Records drift after linking.** Renaming an account in the CRM is not sent to the ERP. | Medium | Send name updates through the adapter, or show "names differ" in the CRM. | Small |
| R5 | **The integration depends on an unmerged base** (`feat/workspace-invitations`). | Delivery risk | Merge order: D1, then PR #7. | No (owner decision) |

The gaps already recorded also stand: G1 (single instance), G3 (the Accounts User role is too broad), G6 (no durable outbox), and CRM audit findings C-03, C-04 and C-05.

## 6. Plan for the remaining work

| Checkpoint | Work | Acceptance criteria | Size |
|---|---|---|---|
| CP0 (owner) | Make both repositories private. Restrict the GCP key. Decide D1 and D5. Approve R1 and R2. | Anonymous API returns 404; decisions recorded | — |
| CP1 ✅ done 2026-12-19 | Fix R1: link to an existing ERP customer | Linking with an `erpCustomerId` that exists in the tenant stores the link and creates nothing. An ID from another tenant returns 404. Tests: adapter and CRM integration, plus one live run. | Small |
| CP2 ✅ done 2026-12-19 (R2 and G3) | Fix R2, short term: a separate client key per environment, plus documented rotation. Fix G3: a custom read-only "MyMark Adapter" role in ERPNext, made through site configuration. | Old key refused after rotation. Adapter tests 16/16 pass with the narrower role. | Small |
| CP3 ✅ done 2026-12-20 | Fix G6: a durable outbox in the adapter (for example SQLite or Postgres), with retry | Events created while the CRM is down are delivered once it is back (test: stop the receiver, then restart it). | Medium |
| CP4 | Merge (owner): D1, then PR #7 | CI green on `main` | — |
| Later | R3, R4, a UI, asymmetric keys | Defined when scheduled | — |

**Testing discipline:** each checkpoint runs only the adapter, CRM and live tests. The full ERPNext regression runs again only if ERPNext site configuration changes (CP2).

## 7. Out of scope

- Phase 8, and connectors to third-party ERP or CRM systems.
- Production deployment.
- Distributing anything derived from ERPNext.

## 8. Results for R1 and R2 (approved 2026-12-19)

| Fix | What changed | Result | Evidence |
|---|---|---|---|
| R1 | CRM: the link request takes an optional `erpCustomerId`, so an account can be linked to an existing ERP customer; also new `GET /erp/customers`. The adapter needed no change. | CRM 109/109. Live test L07 linked the existing customer "POC Customer A1" (8 invoices, 32,000 outstanding) and created nothing. tenant-b gets 404 for it. | `poc/evidence/phase-7/r1-r2-test-runs.txt` |
| R2 | Adapter: up to 3 active keys per client (`secretRefs`), so keys can be rotated with no downtime. This environment now uses its own client, `mycure-poc`, with a new key. Rotation runbook in the adapter README. | Adapter unit 15/15 and live 17/17 (T17 tests rotation). The old shared key is refused (401). | same |

G3 (approved separately): done; results are in `03-adapter-design.md` §4 and §5 and in `poc/evidence/phase-7/g3-adapter-test-runs.txt`. The rest of R2 (asymmetric keys or mTLS) remains a later item.

## 9. Results for G6 / CP3 (approved 2026-12-20)

| What changed | Result | Evidence |
|---|---|---|
| Adapter: events and their deliveries are stored in a SQLite outbox before delivery, retried with backoff, and kept across restarts (`node:sqlite`, built into Node 22; no new dependency). Config gains `outboxPath` and optional `outbox` settings. | Adapter unit 20/20 (5 new outbox tests) and live 18/18 (new T18: subscriber down, adapter restarted, subscriber back, event delivered). CRM 109/109 including live L01–L07. Acceptance run with the CRM's own receiver key: 2 real tenant-b ERPNext events that arrived after the CRM receiver had stopped were still pending after 9 attempts, survived an adapter restart, and were delivered with valid signatures 3.5 s after the receiver came back. | `poc/evidence/phase-7/g6-outbox-test-runs.txt` |

Not changed: no ERPNext configuration change, so the ERPNext regression suites were not rerun. Remaining: replaying `dead` rows, and running more than one instance (G1). Note: Node prints an "ExperimentalWarning" for `node:sqlite` at start-up; the API is stable in our tests, but it should be re-checked when moving to a Node 24 LTS image.

## 10. Results for G1 (approved in full 2026-12-20)

Shared state is done: SQLite for one copy, Postgres for several. Unit tests 45/45 on both backends; live T01–T18 18/18 on each backend; two-copy live tests M1–M6 6/6; CRM 109/109. Details: `07-g1-shared-state-plan.md` §7 and `poc/evidence/phase-7/g1-shared-state-test-runs.txt`. No ERPNext configuration change, so the ERPNext regression suites were not rerun.

## 11. Results for dead event replay (approved 2026-12-20)

Done: dead deliveries are kept until an operator replays or purges them with `npm run outbox`, which defaults to dry runs, needs filters, records operator and reason, and never prints secrets. Unit 55/55, live 19/19 on each store, two-copy 7/7, CRM 109/109. Details: `08-dead-event-replay-plan.md` §7.
