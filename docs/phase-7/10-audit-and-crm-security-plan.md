# Central audit (G8) and CRM security fixes (C-03, C-04): plan only, not built

Status: **approved and implemented 2026-12-20** (all recommended choices: AD-1 to AD-3, BD-1 to BD-3). Results: §11. Nothing is deployed. The text below is the plan as approved.

Scope:
- Part A: G8, in `adapters/erpnext-adapter/` (this repository).
- Part B: audit findings C-03 and C-04, in the MyMark_CRM repository.

Out of scope: load balancer (deployment), image publishing (waits for B1), C-05 (owner action B2), Phase 8, third-party connectors.

## 1. Starting point (checked 2026-12-20, MyResoPlan 75e8812, MyMark_CRM 1fdfb69)

| Item | Today | Source |
|---|---|---|
| Adapter audit | `src/audit.ts` (62 lines). One JSON-lines file per copy (`auditLogPath`). Each line holds the SHA-256 of the previous line, so an edit or deletion is detectable by `verifyAuditChain()`. No tokens, secrets or bodies are written. | `src/audit.ts`, test T16 |
| Gap G8 | The file is local. With several copies (G1) there is one file per copy, nothing central, and nothing checks the chain on a schedule. Anyone with write access to the host can rewrite the whole file and its hashes. | `03-adapter-design.md` G8 |
| Adapter store | SQLite (`user_version` 3) or Postgres (`adapter_schema` 2), shared by all copies when on Postgres. | `07-g1-shared-state-plan.md` |
| CRM C-03 | `server.ts` sets no security headers and has no rate limiting. No helmet or rate-limit package is installed. | `02-mycure-source-audit.md` C-03, roadmap R1.6 |
| CRM C-04 | `src/middleware/auth.ts` calls `adminAuth.verifyIdToken(token)` without `checkRevoked`. A disabled or signed-out user's token stays valid until it expires (up to 1 hour). | `02-mycure-source-audit.md` C-04 |
| CRM front end | Vite single-page app. Firebase Auth with Google sign-in by **popup**. Google Fonts. No inline scripts in `index.html`. | `index.html`, `src/lib/firebase.ts` |
| CRM branches | PR #7 (`claude/mycure-erp-adapter-integration`) is open and unmerged. It changed `server.ts` (ERP event receiver). | B3 |

## Part A: central audit (G8)

### A2. Approach

Write audit records into the adapter's existing store, beside the outbox, instead of a local file. When the store is Postgres, all copies then write to one central, shared audit table. No new service.

- **Table `audit_log`:** `chain` (the copy's `instanceId`), `seq`, `ts`, the same fields as today's `AuditEntry`, `prev`, `hash`.
- **Table `audit_heads`:** the latest `seq` and `hash` for each chain.
- **One chain per copy.** Each write runs in one transaction: lock that chain's head row, insert the record, move the head. Copies never wait for each other. Two copies started with the same `instanceId` still form one correct chain, because the head row is locked.
- **Hash rule unchanged:** `sha256(prev + JSON(record))`, starting from 64 zeros. Same fields, same exclusions (no tokens, secrets or bodies).
- **Delete and update blocked in the database.** A trigger rejects UPDATE, DELETE and TRUNCATE on `audit_log`, and those rights are revoked. Postgres only; on SQLite a trigger rejects UPDATE and DELETE.
- **Schema versions:** SQLite 3 → 4, Postgres 2 → 3. Same additive migration pattern as G1, with the advisory lock on Postgres. Existing data is kept.
- **The file sink stays available.** New config `audit: { sink: "file" | "store" }`, default `"file"`, so current set-ups behave exactly as today. Existing audit files are kept and not imported (an import tool is optional, §A6).
- **Check command:** `npm run audit -- verify [--chain <id>]` checks every chain, or one. It prints, for each chain, the record count, the head hash, and the first broken `seq` if any. It exits 1 on a break. It works on the file sink too.
- **Head export:** `npm run audit -- heads` prints each chain's head hash and `seq`. An operator copies this output somewhere the adapter cannot write, such as a ticket or another system. A rewrite of the whole table then no longer matches the recorded heads.

### A3. What a failed audit write does (decision AD-2)

- **Recommended:** the request still completes. The record goes to a local fallback file in the same format, and an error is logged. On the next start, the adapter warns while that file holds records.
- **Alternative:** fail closed. Return 503 when the audit write fails. This is stricter, but a database outage then stops all traffic, including reads.

### A4. Required files (Part A)

| File | Change |
|---|---|
| `src/audit.ts` | An `AuditSink` interface with file and store implementations. `verifyAuditChain` handles both. |
| `src/store.ts`, `src/store-postgres.ts` | `audit_log` and `audit_heads` tables, migrations (SQLite v4, Postgres v3), `appendAudit`, `readAudit`, `auditHeads`. |
| `src/config.ts`, `src/server.ts` | The `audit.sink` option; choose the sink at start-up; the fallback file. |
| `scripts/audit.ts` (new), `package.json` | `verify` and `heads` commands; an `audit` npm script. |
| `test/unit/audit.test.ts` (new) | See §A5. |
| `test/integration/adapter.test.ts`, `multi.test.ts`, `harness.ts` | T16 and the restart and replay tests read from the configured sink. A new two-copy audit test. |
| `config/*.example.json`, `README.md`, `Dockerfile` | Example config, a runbook section, and `scripts/audit.ts` copied into the image. |
| `03-adapter-design.md`, `PROJECT-CONTEXT.md`, evidence file | Results. |

No new packages. Runtime dependencies stay `pg` and `zod`.

### A5. Tests (Part A)

Unit tests, run on both stores in CI. They use the existing suites and helpers.

| ID | Check |
|---|---|
| AU1 | 1,000 writes give an intact chain; `verify` exits 0. |
| AU2 | An edited record is reported at its `seq`; `verify` exits 1. |
| AU3 | A deleted record is detected. |
| AU4 | Raw SQL UPDATE, DELETE and TRUNCATE on `audit_log` are refused by the database. |
| AU5 | Two writers on one chain, concurrently (Postgres), give one gap-free, intact chain. |
| AU6 | Migration from the current schema keeps existing outbox and report rows. |
| AU7 | The store is down: the record goes to the fallback file and the request is not failed (or a 503 is returned, per AD-2). |
| AU8 | No JWTs, ERP keys or secrets appear in any record. Same patterns as T16. |
| AU9 | The file sink, when chosen, behaves exactly as today. |

Live suites:
- Adapter live suite 19/19 on SQLite and Postgres, with `sink: "store"`.
- Two-copy suite 7/7, plus a new M8: both copies write; one `verify` call reports two intact chains in the central table.
- CRM live suite still 109/109.
- Latency: report the live suite's measured request latency before and after the change. No target number is set in advance.

### A6. Essential versus optional (Part A)

Essential:
- Store sink, per-copy chains, the database trigger and revoked rights.
- The `verify` and `heads` commands.
- The fallback file.
- Tests AU1–AU9 and M8.
- Docs.

Optional (later, owner's choice):
- **A separate table-owner role.** Today the adapter's own role owns its tables, so it could drop the trigger. Real write-once protection needs the tables owned by a different role, with the adapter given INSERT and SELECT only. This changes how migrations run, which is decision AD-3.
- **Off-host copy:** ship records to write-once object storage or a SIEM. This needs a new service and is a deployment decision.
- **An import tool** for old audit files.
- **A retention rule.** The default is to keep everything.
- **A scheduled `verify` run** (a cron job or similar). This is deployment, but the command is ready for it.

## Part B: CRM fixes C-03 and C-04 (MyMark_CRM)

### B2. C-04: token revocation

- `verifyIdToken(token, true)`. Firebase then also rejects revoked tokens and disabled users.
- Errors `auth/id-token-revoked` and `auth/user-disabled` return **401** with a clear message. All other failures keep today's 401. Logs show the error code only, never the token.
- **Cost:** one extra call from the server to Firebase per request. No cache in the essential version, because a cache would reopen the window this fix closes.

### B3. C-03: security headers

One small middleware in a new file, `src/server/security.ts`. No helmet: the header set is short and fixed. Applied to every response:

| Header | Value |
|---|---|
| `X-Content-Type-Options` | `nosniff` |
| `Referrer-Policy` | `strict-origin-when-cross-origin` |
| `X-Frame-Options` | `DENY` |
| `Cross-Origin-Opener-Policy` | `same-origin-allow-popups` (strict `same-origin` breaks the Google sign-in popup) |
| `Permissions-Policy` | camera, microphone and geolocation off |
| `Strict-Transport-Security` | `max-age=31536000; includeSubDomains`, **production only** (it needs HTTPS) |
| `Content-Security-Policy` | **Production only.** Vite's development server needs inline scripts and websockets. See below. |

The CSP limits each kind of resource to what the app is seen to use today:
- scripts: `'self'`
- styles: `'self'` and `fonts.googleapis.com`
- fonts: `fonts.gstatic.com`
- connections: `'self'`, `identitytoolkit.googleapis.com`, `securetoken.googleapis.com` and `www.googleapis.com`
- frames: the Firebase auth domain, read from the existing config
- `frame-ancestors 'none'`, `object-src 'none'`, `base-uri 'self'`

**Risk:** a missed source blocks part of the app. Mitigation (decision BD-2): first ship as `Content-Security-Policy-Report-Only`, check the browser console in a production build, then switch to enforcing.

`app.disable('x-powered-by')`.

### B4. C-03: rate limiting

A small fixed-window limiter in memory. No new package; the same idea as the adapter's.

- **Before authentication:** per client IP on `/api/*`. It uses `trust proxy 1`, which is already set.
- **After authentication:** per Firebase user on `/api/v1/*`.
- Answer: **429** with `Retry-After`.
- Limits come from environment variables. The defaults are chosen at implementation, based on the test suite, and recorded with their reason.
- Not applied to `/api/health`. The signed ERP event receiver gets its own per-IP limit, applied before its signature check.
- **Limitation:** counts live in each server copy. Several CRM copies would each allow the full limit. A shared limit (in the CRM's Postgres) is optional, decision BD-3.

### B5. Required files (Part B, MyMark_CRM)

| File | Change |
|---|---|
| `src/middleware/auth.ts` | `checkRevoked`; mapping of the error codes. |
| `src/server/security.ts` (new) | Headers, CSP and the limiter. |
| `server.ts` | Wire the middleware in the right order (headers → IP limit → ERP receiver → JSON → routes). |
| `tests/integration/helpers.ts` | The Firebase mock accepts `checkRevoked` and can simulate revoked and disabled users. |
| `tests/unit/security.test.ts` (new), `tests/integration/*` | See §B6. |
| `.env.example` (if present), `docs/CRM_ROADMAP.md` | Limit variables; R1.6 status. |
| `docs/CRM_CAPABILITY_AUDIT.md` | C-03 and C-04 status. |

No new packages.

### B6. Tests (Part B)

| ID | Check |
|---|---|
| CS1 | A revoked token gives 401 "revoked"; a disabled user gives 401; a valid token passes. Uses the mocked Firebase. |
| CS2 | Every response carries the header set. HSTS and CSP are present only when `NODE_ENV=production`. |
| CS3 | The CSP string matches the expected list exactly. |
| CS4 | Going over the per-IP and per-user limits gives 429 with `Retry-After`. The window resets. `/api/health` is never limited. |
| CS5 | The signed ERP event receiver still works (the existing live tests). |

Also:
- Full CRM suite: unit + integration, 109 before the new tests, and live ERP tests against the adapter. All must pass.
- A production build (`vite build`, `NODE_ENV=production`) loads in headless Chromium with **0 CSP violations** in the console. The real Google sign-in cannot be tested here: it needs a real account and network access to Google. This is reported as not run, and the owner checks it in a browser before switching the CSP to enforcing.

### B7. Branch (decision BD-1)

- **Recommended:** a new branch `claude/crm-security-c03-c04`, stacked on the PR #7 branch, because both change `server.ts`. Then a separate pull request, opened only when you ask. It is merged after PR #7.
- **Alternative:** base it on `feat/workspace-invitations`. This gives an independent pull request, but you resolve the `server.ts` conflict when merging.

## 7. Security risks

| Risk | Mitigation |
|---|---|
| The adapter role can still drop the trigger and rewrite audit rows | The chain plus exported heads detect a rewrite. Prevention needs the role split (AD-3). |
| An audit write failure hides activity | The fallback file and a start-up warning (AD-2). |
| Secrets end up in the audit table | Same fields as today; AU8 and T16 patterns. |
| The CSP breaks sign-in | Report-only first; a browser check by the owner (BD-2). |
| The rate limit locks out users behind one shared IP (an office) | Per-user limit after authentication; limits set by environment variables. |
| The revocation check adds latency or depends on Firebase being up | One call per request; Firebase down already means sign-in is down. Latency is measured and reported. |
| In-memory CRM limits are bypassed with several copies | Documented; shared limit optional (BD-3). |

## 8. Acceptance criteria (each needs a real run)

1. Adapter unit tests pass on both stores in CI, including AU1–AU9. The Postgres job skips 0.
2. Adapter live suite 19/19 on SQLite and on Postgres with `sink: "store"`. Two-copy suite 8/8 (with M8).
3. `npm run audit -- verify` exits 0 on a clean table and 1 after a planted edit (on a throw-away test database only).
4. The real `mymark_adapter` database migrates from schema 2 to 3 with its data kept.
5. CRM: all existing tests and CS1–CS5 pass; the live ERP suite passes.
6. CRM production build: 0 CSP violations in headless Chromium. The real Google sign-in is reported as not run.
7. CI green on MyResoPlan. Secret scans clean on both repositories.
8. The adapter image is rebuilt in CI and passes the smoke test, with `scripts/audit.ts` inside.

## 9. Estimated scope

| Step | Content | Size |
|---|---|---|
| AU-1 | Store tables, migrations, sinks, fallback | About 250 lines + tests |
| AU-2 | `scripts/audit.ts`, image, README | About 120 lines |
| AU-3 | Live and two-copy tests, evidence, docs | Test changes + docs |
| CS-1 | C-04 revocation and mock | About 30 lines + tests |
| CS-2 | Headers, CSP, limiter, wiring | About 150 lines + tests |
| CS-3 | Build check, docs, evidence | Docs |

Six small commits across 2 repositories. No new packages in either. No new services.

## 10. Decisions needed from the owner

| # | Decision | Recommended |
|---|---|---|
| AD-1 | Default audit sink for new set-ups | Keep `file` as the default; use `store` wherever the store is Postgres |
| AD-2 | Audit write fails | Fallback file, request continues |
| AD-3 | Separate table-owner role now or later | Later (optional) |
| BD-1 | CRM branch base | Stack on PR #7 |
| BD-2 | CSP rollout | Report-only first, then enforce after your browser check |
| BD-3 | Shared CRM rate limit | Not now (in-memory, documented) |

"Approve plan 10" approves the recommended choice for each. Otherwise name the ones to change.

## 11. Results (2026-12-20)

Evidence: `poc/evidence/phase-7/g8-audit-and-crm-security-test-runs.txt`.

Commits:
- MyResoPlan 3c3a77f (adapter G8).
- MyMark_CRM branch `claude/crm-security-c03-c04`: c3b6fbd (C-04) and 70458a5 (C-03), stacked on PR #7. **No pull request was opened.**

| # | Acceptance criterion | Result |
|---|---|---|
| 1 | Adapter unit tests on both stores in CI; Postgres skips 0 | **Pass.** CI run 50604932057: SQLite job 71 tests, 42 pass, 29 skipped (the Postgres ones); Postgres job 71/71, 0 skipped. Locally 71/71. |
| 2 | Live suite 19/19 on SQLite and Postgres with `sink: "store"`; two-copy suite 8/8 | **Pass.** 19/19 on SQLite, 19/19 on Postgres, 8/8 two-copy (including M8). |
| 3 | `verify` exits 0 when clean, 1 after a planted edit | **Pass.** AU10 (file, operator tool), AU2/AU3 (store: edit, deletion, removed last records), all on throw-away test data. |
| 4 | Real `mymark_adapter` database migrates 2 → 3 with data kept | **Pass.** 10 events and 10 outbox rows before and after. |
| 5 | CRM: existing tests and CS1–CS5 pass; live ERP suite passes | **Pass.** 118/118 (109 before + 9 new), live ERP tests included. |
| 6 | CRM production build: 0 CSP violations in headless Chromium | **Pass, after one fix.** Page load: 0. Clicking Google sign-in with the first CSP: 1 violation (Firebase loads `apis.google.com/js/api.js`), so `https://apis.google.com` was added to `script-src`; then 0. **Not run:** the rest of Google sign-in. This session's network refuses `apis.google.com`, and a real sign-in needs a real Google account. |
| 7 | CI green; secret scans clean on both repositories | **Pass.** CI run 50604932057 green (gitleaks, npm audit 0, licences 15 OK, Trivy 0). Pre-commit scans clean on both repositories. CRM CI (`MyMark CRM CI`, run 50605370912 on 70458a5) green: typecheck, unit tests and production build (47 passed, 71 skipped there); PostgreSQL integration job 111 passed, 7 skipped (the live ERP tests, which need a running adapter and ran here only). *Correction: an earlier report said the CRM had no CI; that was wrong.* |
| 8 | Image rebuilt in CI, smoke test passes with `scripts/audit.ts` | **Pass.** In CI and locally. The smoke test now also runs `audit verify` on the file sink and the Postgres store sink. |

Measured latency of an audited request (§A5; no target was set). 500 requests, milliseconds, median and 95th percentile:

| Store | File sink | Store sink |
|---|---|---|
| SQLite | 0.21 / 0.40 | 0.75 / 1.02 |
| Postgres | 0.16 / 0.32 | 0.19 / 0.36 |

On SQLite the store write is synchronous, so it delays the next request by about 0.5 ms.

Small differences from the plan text:
- The per-user CRM limit is attached in `src/server/crmRoutes.ts`, right after `requireAuth`. The plan listed only `server.ts`.
- Default CRM limits per minute: 600 per IP, 300 per user, 600 on the ERP receiver. They are set generously so normal use is never limited. Their only job is to stop floods. Each can be lowered per environment.
- Adapter test AU10 (the operator tool) was added to the planned AU1–AU9.

Still open:
- **Owner browser check of Google sign-in** with the production build, then set `CRM_CSP_MODE=enforce`.
- **Merge order:** `feat/workspace-invitations`, then PR #7, then a pull request for `claude/crm-security-c03-c04` (opened only when you ask).
- **AD-3:** a separate table-owner role, so the audit table is write-once in fact, not only tamper-evident.
- An off-host copy of the audit, and a scheduled `verify` run (deployment).
