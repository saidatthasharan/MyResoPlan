# Dead event replay for the ERP adapter (plan only, not built)

Status: **approved and implemented 2026-12-20** (RP-D1 command-line tool, RP-D2 keep dead rows, RP-D3 all of RP-1 to RP-4). Results: §7. The text below is the plan as approved.

## 1. The problem

The adapter marks a delivery `dead` and stops trying when either:
- the subscriber (MyCuRe) answered with a 4xx other than 429, meaning it refused the event (for example, because of a bug on its side); or
- all `maxAttempts` failed (default 12 attempts, spread over about 19 minutes), for example during an outage longer than that.

Today there is no way to send a dead delivery again. Checked in the code (commit 83fc8e2):
- No command, endpoint or script touches `dead` rows. `retryPendingNow` affects `pending` rows only.
- **Dead rows are deleted automatically.** The hourly prune removes every event older than `retentionDays` (default 7) that has no `pending` delivery, so dead events and their delivery rows are removed after 7 days (`src/store.ts`, `src/store-postgres.ts`, `prune`).

Result: after a long MyCuRe outage or a MyCuRe bug, the affected ERP changes never reach MyCuRe unless someone fixes the data by hand.

## 2. Options

| Option | What it is | For | Against |
|---|---|---|---|
| **A. Operator command-line tool (recommended)** | `npm run outbox -- <command>`, run by an operator on a machine that has the adapter config and secrets | Adds no network endpoint, so no new attack surface. Only people who already hold the store credentials can use it. Small. | Needs shell access to an adapter host |
| B. Admin HTTP endpoint | `POST /erp/v1/admin/outbox/replay` with a new `outbox:admin` scope | Can be called from a future admin UI | A new privileged endpoint: needs its own client, key, scope tests and abuse limits |
| C. MyCuRe asks for a replay | MyCuRe calls an endpoint to have its missed events resent | Self-service | MyCuRe can already page the pull feed (`GET /erp/v1/events`) to catch up; adding this needs B's controls as well |

**Recommendation: A now.** B can be added later on top of the same store functions, if an admin UI is planned.

## 3. Design (option A)

**Commands** (the tool reads `ADAPTER_CONFIG` and works on both SQLite and Postgres):

| Command | What it does |
|---|---|
| `list-dead [--tenant T] [--subscriber URL] [--since ISO] [--limit N]` | Shows dead deliveries: event ID, tenant, type, ERP document, subscriber, attempts, last error, and when it died. Read-only. |
| `replay --operator NAME --reason TEXT [filters] [--event ID ...] [--yes]` | Puts the matching dead deliveries back to `pending`, due now. **Without `--yes` it is a dry run** that only prints what would be replayed. |
| `purge-dead --operator NAME --reason TEXT --before ISO [--yes]` | Deletes dead deliveries that were dealt with another way. Dry run without `--yes`. |

**Rules**
- **At least one filter is required.** `replay` with no filter is refused, so nobody resends everything by accident.
- A replayed delivery keeps the **same event ID**. MyCuRe already ignores event IDs it has processed, so a replay of something that did arrive is harmless.
- `--tenant` is checked against the configured tenants. One command never mixes tenants unless the operator names several on purpose.
- A replayed row goes back to `pending` with its attempt count reset. Its `replays` counter goes up and its last error is kept. It then follows the normal retry rules. Any running adapter copy delivers it; with Postgres, the outbox lease ensures exactly one copy sends it.
- **Dead rows are no longer deleted by the hourly prune.** They stay until they are replayed and delivered, or purged. That makes the replay window unlimited instead of 7 days. A warning is logged at start-up when dead rows older than `retentionDays` exist, so they are not forgotten.
- **Record of who did what:** a new `outbox_actions` table in the store holds time, operator, reason, command, filters and the number of rows changed. The audit file is not used for this, because each adapter copy owns its audit file and a second writer would break its hash chain. Each resulting delivery attempt is still written to the delivering copy's audit log, as today.
- The tool never prints secrets or the database URL.

**Schema changes** (applied automatically at start-up, like G1):
- SQLite version 3: add an `outbox.replays` column and an `outbox_actions` table.
- Postgres migration 2: the same.

## 4. Checkpoints

| # | Work | Acceptance criteria (each needs a real test run) | Size |
|---|---|---|---|
| RP-1 | Store functions (list, replay, purge, action record) on both backends; prune stops deleting dead rows; schema upgrades | Unit tests on SQLite and Postgres: filters work; a replay with no filter is refused; a dry run changes nothing; replaying twice changes nothing the second time; tenant-a's command never touches tenant-b's rows; the prune keeps dead rows; an existing G1 database upgrades with its data kept. All earlier unit tests (45) still pass. | Small |
| RP-2 | Command-line tool (`scripts/outbox.ts`, `npm run outbox`) | Tests run the real tool: list output, dry-run output, `--yes` replay, refused cases (no filter, unknown tenant, missing `--operator` or `--reason`), and a check that output contains no secret | Small |
| RP-3 | Live end-to-end test | Live test T19: the test subscriber answers 400, so the event goes dead; the subscriber is fixed; the tool replays the event; it is delivered once with the same event ID and a valid signature. The live suite runs on both stores. The two-copy test checks that a replayed row is delivered once with both copies running. CRM suite 109/109. | Small |
| RP-4 | Docs and evidence: README runbook ("MyCuRe was down for a day: what to do"), gap table, evidence file | Docs updated, secret scans clean, commit and push | Small |

Testing discipline: no ERPNext change, so the ERPNext regression suites are not rerun.

## 5. Out of scope

- An admin HTTP endpoint or UI (option B), and self-service replay by MyCuRe (option C).
- Replaying events that ERPNext never sent to the adapter (for example, while the adapter itself was down). ERPNext keeps its own Webhook Request Log for that; reconciling it is a separate item.
- Load balancer (deployment), central audit (G8), Phase 8 and third-party connectors.

## 6. Decisions needed from the owner

| # | Decision | Recommendation |
|---|---|---|
| RP-D1 | Option A, the operator command-line tool, instead of an admin endpoint | Yes |
| RP-D2 | Keep dead rows until they are replayed or purged, instead of deleting them after `retentionDays` | Yes; dead rows are rare and small |
| RP-D3 | Approve RP-1 to RP-4 as one piece of work | Yes; each step is small |

## 7. Results (2026-12-20)

| Checkpoint | Done | Result |
|---|---|---|
| RP-1 | Store functions on both backends (`outboxListDead`, `outboxReplay`, `outboxPurgeDead`, `outboxActions`, `outboxDeadCount`). The prune keeps dead rows. Schema upgrades: SQLite v3 and Postgres migration 2 (`outbox.replays`, `outbox_actions`). | Unit tests S8–S10 and O7 pass on SQLite and Postgres. A G1 database upgrades with its data kept (S10). The POC's real `mymark_adapter` database upgraded from schema 1 to 2 at start-up with its 5 rows kept. |
| RP-2 | `scripts/outbox.ts` (`npm run outbox`): `list-dead`, `replay`, `purge-dead`, `actions` | C1 runs the real tool on both backends: list output, 10 refused cases with nothing changed, dry run, `--yes` replay, the actions record, purge. C2: no password or database URL in any output, including a failed connection. |
| RP-3 | Live tests | T19 (refused, then dead, then replayed with the tool, then delivered once with the same ID) passes on SQLite and Postgres. Two-copy M7: a replay is delivered exactly once with both copies running. CRM 109/109. |
| RP-4 | README runbook, start-up warning for old dead rows, gap table, evidence | `poc/evidence/phase-7/dead-event-replay-test-runs.txt` |

Totals: unit 55/55 (none skipped); live 19/19 on SQLite and 19/19 on Postgres; two-copy 7/7; CRM 109/109. No ERPNext configuration change, so the ERPNext regression suites were not rerun.
