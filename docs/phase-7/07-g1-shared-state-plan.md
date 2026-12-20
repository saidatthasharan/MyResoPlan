# G1: shared state for the ERP adapter (plan only, not built)

Status: **approved in full and implemented 2026-12-20** (options G1-D1, G1-D2 and G1-D3 = all of G1-1 to G1-4). Results: §7. The text below is the plan as approved.

## 1. The problem in one paragraph

Today the adapter is safe to run as **one process only**. Some of its state lives in that process's memory or in a local file. If a second copy runs (for uptime or load), the two copies do not see each other's state, and some requests give wrong answers. A restart also loses part of it.

## 2. What the adapter keeps today (checked in the code, commit d112a86)

| State | Where it lives now | Effect of a restart | Effect of running 2 copies | Severity |
|---|---|---|---|---|
| Report runs (`src/reports.ts`, `runs` map) | Memory | Polling a run started before the restart returns 404; the caller must start the report again | A run started on copy A and polled on copy B returns 404 | **Wrong answers** |
| Event store, outbox, webhook dedupe (`src/webhooks.ts`) | Local SQLite file (G6) | Survives | Each copy has its own file. An ERPNext retry that lands on the other copy becomes a second event with a **different event ID**, so MyCuRe cannot de-duplicate it. The pull feed on each copy shows only half the events. | **Wrong answers** |
| Rate-limit buckets (`src/ratelimit.ts`) | Memory | Limits reset (harmless) | Each copy allows the full limit, so the real limit is multiplied by the number of copies | Weaker protection |
| Audit log (`src/audit.ts`) | Local file, hash chain | Survives; the chain continues | Two copies must not write the same file (the chain would break). Separate files work. | Handled by G8, not here |
| Idempotency keys for creates | ERPNext (`mymark_ref`, unique field) | Survives | Already shared, because both copies ask ERPNext | **No change needed** |
| Config and secrets | Files read at start-up | Re-read | Each copy reads the same files | No change needed |

**Honest assessment:** the POC runs one copy, so G1 causes no failures today. The only effect you can see today is that report runs are lost on restart. G1 matters before production, or as soon as anyone wants two copies or zero-downtime deploys.

## 3. Options

| Option | What it is | For | Against |
|---|---|---|---|
| **A. PostgreSQL for all shared state (recommended)** | One Postgres database owned by the adapter holds report runs, events, the outbox, dedupe and rate-limit buckets | One store to run and back up. Transactions and row locking (`FOR UPDATE SKIP LOCKED`) are exactly what a multi-copy outbox needs. Postgres is already used by MyCuRe, so the team knows it. | One new dependency: the `pg` driver (v8.23.1, MIT licence). One database round trip per request for rate limiting (small at this scale). |
| B. Redis plus Postgres | Redis for rate limits, Postgres for the rest | Fastest rate limiting | Two stores to run, secure and back up; more than this load needs |
| C. Keep one copy (status quo) | Document "one process only" and move report runs into the SQLite file | No new dependency | No high availability; deploys cause a short outage |

**Recommendation: A, keeping SQLite as the single-copy default.** Both backends sit behind one small storage interface. Development and the POC keep working with no database server. Production sets a Postgres connection.

Hard rules for option A:
- The adapter gets **its own** database and database user. It never shares MyCuRe's database (MyCuRe stays independent) or ERPNext's MariaDB (upstream stays unmodified).
- The database password is a `file:` secret in `/root/.mymark-poc/adapter/`, like every other secret. It is never put in git or in the config file.
- Every query that reads a report run or event filters by `tenant_id`, which comes from the verified token, as today.

## 4. Checkpoints

| # | Work | Acceptance criteria (each needs a real test run) | Size |
|---|---|---|---|
| G1-1 | Refactor only: put report runs, the event store and outbox, and rate limits behind one storage interface, with SQLite and in-memory backends. **Report runs move into the SQLite file**, so they survive a restart even with one copy. | All current tests unchanged and passing (unit 20/20, live 18/18). New test: a report run started before a restart can be polled after it. | Small |
| G1-2 | Postgres backend: a versioned schema applied at start-up, a connection pool, an optional TLS setting, the password from a secret file. The outbox uses row leases so two copies never send the same row at the same time. Rate limiting uses one atomic update per request. | The same unit tests pass against both SQLite and a local Postgres 16 (binaries are already in this container). `npm audit` reports 0 issues. | Medium |
| G1-3 | Two-copy tests: start copies A and B on different ports against the same Postgres. | (1) A report started on A can be polled on B. (2) The same signed ERPNext webhook sent to A and then to B gives one event. (3) With the subscriber down, events queued; stop A; B delivers them. (4) With both copies running, each event reaches the subscriber once. (5) The rate limit is shared across A and B. (6) tenant-b cannot poll tenant-a's run on either copy. Then the live adapter suite and the CRM suite (109) pass on Postgres. | Medium |
| G1-4 | Docs and evidence: config example, backup and restore notes, gap table update, evidence file. | Docs updated, secret scans clean, commit and push. | Small |

Testing discipline: the ERPNext regression suites are not rerun, because nothing in ERPNext changes.

## 5. Out of scope for G1

- A load balancer in front of several copies, and changing the ERPNext webhook URL to point at it. Tests send directly to each copy. This is a deployment item.
- Shipping the audit log to central storage (G8). Under G1 each copy writes its own audit file.
- Replaying `dead` outbox rows (a small separate item), `jti` single use (G5), asymmetric keys (G4).
- Phase 8 and third-party connectors.

## 6. Decisions needed from the owner

| # | Decision | Recommendation |
|---|---|---|
| G1-D1 | Approve option A: Postgres as the multi-copy store, SQLite kept as the default | Yes |
| G1-D2 | Approve the new dependency `pg` (MIT licence) | Yes |
| G1-D3 | Scope now: all of G1-1 to G1-4, or **only G1-1** (report runs survive restarts, no new dependency) and leave Postgres until production hosting is chosen | G1-1 now, so the visible restart problem is fixed. G1-2 to G1-4 once a hosting target exists, unless high availability is needed sooner. |

## 7. Results (2026-12-20)

| Checkpoint | Done | Result |
|---|---|---|
| G1-1 | Store interface (`src/store.ts`); report runs, events, outbox and rate limits moved behind it; report runs kept in the SQLite file | All earlier tests pass. A G6 outbox file upgrades in place (S7). |
| G1-2 | Postgres backend (`src/store-postgres.ts`, `pg` 8.23.1, MIT); versioned schema with an advisory lock; leased outbox (`FOR UPDATE SKIP LOCKED`); atomic shared rate limit; optional TLS with CA verification | Unit 45/45: every store, outbox and report test runs on both SQLite and Postgres, none skipped. |
| G1-3 | Two-copy live tests M1–M6 (copies on 8791 and 8792, one database, live ERPNext) | 6/6. Live suite T01–T18 18/18 on SQLite and 18/18 on Postgres. CRM 109/109 against a Postgres-backed adapter. A second adapter process delivered the first process's queued ERPNext events. |
| G1-4 | README, config examples, gap tables, evidence | `poc/evidence/phase-7/g1-shared-state-test-runs.txt` |

Local set-up used for the tests (POC only): a separate PostgreSQL 16 server on 127.0.0.1:55433 with password login. It has databases `mymark_adapter` and `mymark_adapter_test`, owned by role `mymark_adapter`, and `PUBLIC` access removed from their schemas. Passwords are only in `/root/.mymark-poc/` (mode 600).

Limits that remain: no load balancer (requests went straight to each copy); one audit file per copy (G8); a copy that crashes holds its leased deliveries for up to 60 s; the pull feed can skip an event under concurrent writes (documented in the README).
