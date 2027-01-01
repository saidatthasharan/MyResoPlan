# MyMark ERPNext Adapter

MyMark proprietary service. Other MyMark products (MyCuRe first) call this adapter, not ERPNext directly.

- It talks to each tenant's ERPNext site **only through ERPNext's REST API**.
- It contains no ERPNext or Frappe code.

Design, requirements mapping, test results and known gaps: [`../../docs/phase-7/03-adapter-design.md`](../../docs/phase-7/03-adapter-design.md).
Original contract: [`../../docs/phase-2/architecture.md`](../../docs/phase-2/architecture.md) §3–4.

## Layout

| Path | What |
|---|---|
| `src/server.ts` | HTTP layer: auth, scopes, rate limits, validation, error normalization, audit |
| `src/auth.ts` | Service tokens (HS256 JWT) |
| `src/erp.ts` | ERPNext REST client: one per tenant, TLS with a pinned CA |
| `src/domain.ts` | Customers, items, sales orders, invoices, AR summary |
| `src/reports.ts` | Async report runs (ERPNext prepared reports) |
| `src/webhooks.ts` | Inbound signature check, de-duplication, signed outbound events |
| `src/audit.ts` | Hash-chained audit log: file sink or store sink (G8), and chain checks |
| `scripts/audit.ts` | Operator tool: `npm run audit -- verify` / `heads` |
| `src/config.ts` | Tenant registry and secret references |
| `config/adapter.example.json` | Example config. It holds secret **references** only. |
| `scripts/provision_tenant.py` | One-time per-tenant ERPNext setup, done through the REST API |
| `test/unit`, `test/integration` | Unit tests; live tests against the POC sites |

## Run

Requires Node ≥ 22.18. The commands below assume the POC stack is running.

Install dependencies:

```bash
npm ci
```

Provision each tenant site. This step is idempotent, and the secrets it creates go to `/root/.mymark-poc/adapter`:

```bash
python3 scripts/provision_tenant.py tenant-a http://127.0.0.1:8790
```

```bash
python3 scripts/provision_tenant.py tenant-b http://127.0.0.1:8790
```

Start the adapter:

```bash
ADAPTER_CONFIG=/path/to/adapter.json npm start
```

Type check plus unit tests:

```bash
npm test
```

Live integration tests (they start the adapter on 127.0.0.1:8790):

```bash
npm run test:integration
```

Never put secret values into the config file or the repository.

## Client keys: one per environment, and how to rotate

Give each environment its own client ID and key, for example `mycure-staging` and `mycure-prod`. A leaked staging key then cannot reach production tenants. Each client also lists the only tenants it may act for.

To rotate a key with no downtime:

1. Create the new key file in the secrets directory (mode 600).
2. Add the new key to the client's `secretRefs` list, keeping the old one, then restart the adapter. Both keys are now accepted.
3. Switch the calling product to the new key (MyCuRe reads it from `ERP_ADAPTER_SIGNING_KEY`).
4. Remove the old key from `secretRefs`, restart the adapter, and delete the old key file. Tokens signed with the old key are now refused with 401. Integration test T17 checks this.

At most 3 keys can be active per client.

## Shared state: SQLite or Postgres (`store`)

The adapter keeps report runs, events, the delivery outbox and webhook dedupe in a store, so they survive restarts.

| `store.kind` | Use it for | What is shared |
|---|---|---|
| `sqlite` (`path`) | Development and **one adapter copy** | The file is created with mode 600. Rate limits stay in memory and reset on restart, which is harmless. |
| `postgres` (`urlRef`, optional `caFile`, `poolMax`) | **Two or more copies** (uptime, zero-downtime deploys) | Everything, including rate limits: all copies see the same report runs, events, dedupe and limits. |

Postgres rules:
- Give the adapter **its own database and user**. Never point it at MyCuRe's database or ERPNext's MariaDB.
- `urlRef` is a secret ref (`file:` or `env:`) to a `postgres://user:password@host:port/db` URL. Never put the URL in the config file.
- Outside one machine, set `caFile` so the connection uses TLS and the server certificate is verified.
- The schema is created or upgraded at start-up. Copies starting together take turns (an advisory lock).
- Give each copy its own `instanceId` (default: hostname-pid). With `"audit": { "sink": "store" }` all copies write to one central audit table, one chain per `instanceId` (see "Audit trail" below).
- Keep the copies' clocks in sync (NTP). Retry times and leases use each copy's clock.
- Example: `config/adapter.postgres.example.json`.

Upgrading from a G6 outbox file: point `store.path` at the old file. It is upgraded in place, and pending deliveries are kept (unit test S7).

## Event outbox (durable delivery)

Every accepted ERPNext event is saved to the store before it is sent. Deliveries are retried from the store with exponential backoff, so events survive an offline subscriber and an adapter restart.

- Settings (`outbox` in the config; defaults shown in `config/adapter.example.json`):
  - `pollMs`: how often due retries are checked.
  - `retryBaseMs` and `maxBackoffMs`: the first retry delay, which doubles up to the maximum.
  - `maxAttempts`: how many failed attempts before a delivery is marked `dead`.
  - `retentionDays`: how long delivered events are kept, for the pull feed and dedupe.
- With several copies, each due delivery is **leased** by one copy at a time (60 s). A copy that is shut down normally releases its leases. If a copy crashes, its leased rows are picked up by another copy after the lease ends.
- A subscriber answering 4xx (other than 429) is not retried; the row is marked `dead`, as is a row whose attempts are used up. Every attempt is written to the audit log (`event.deliver`).
- Dead rows are **kept until an operator replays or purges them**; the hourly prune does not delete them. At start-up the adapter warns if dead rows older than `retentionDays` exist. See the runbook below.
- Delivery is at least once. Subscribers must ignore an `X-MyMark-Event-Id` they have already processed.
- The pull feed (`GET /erp/v1/events?after=`) is ordered by insert order. With several copies writing at the same moment, an event can commit just after a later one, so a consumer that pages strictly by `after` may skip it. Treat the signed push as the primary channel.
- Back up the SQLite file or the Postgres database together with the audit logs. Never commit a state file; `*.sqlite` is git-ignored.

Postgres tests use a separate test database. The URL comes from `MYMARK_TEST_PG_URL`, or the secrets file `adapter-postgres-test-url`. Each test uses a fresh schema, dropped at the end. Run the live suite on Postgres with `ADAPTER_TEST_STORE=postgres npm run test:integration`.

## Runbook: resending dead events (`npm run outbox`)

Use this after MyCuRe was down for longer than the retry window (12 attempts, about 19 minutes with the defaults), or after a MyCuRe bug made it refuse events. Run it on a machine that has the adapter config and secrets. It works with both stores.

1. See what is dead. This step is read-only:

```bash
ADAPTER_CONFIG=/path/adapter.json npm run outbox -- list-dead --tenant tenant-a
```

2. Make sure MyCuRe is healthy again. Replaying into a broken receiver only makes the events dead again.

3. Do a dry run. Without `--yes` nothing changes; the tool lists what it would resend:

```bash
ADAPTER_CONFIG=/path/adapter.json npm run outbox -- replay --tenant tenant-a --since 2026-12-19 --operator "your name" --reason "MyCuRe outage 2026-12-19"
```

4. Replay for real by repeating the same command with `--yes`. A running adapter copy sends the events within a few seconds, with the same event IDs, so MyCuRe ignores any it already has.

5. Check the result. `list-dead` should show nothing left for that filter. `actions` shows the record of who replayed what and why:

```bash
ADAPTER_CONFIG=/path/adapter.json npm run outbox -- actions
```

Rules built into the tool:
- `replay` and `purge-dead` refuse to run without at least one filter (`--tenant`, `--event`, `--subscriber`, `--since`, `--before`).
- They need `--operator` and `--reason`, and they are dry runs unless `--yes` is given.
- Unknown tenants and unconfigured subscriber URLs are refused.
- `purge-dead --before <date>` deletes dead rows that were dealt with another way. It is recorded like a replay.
- The tool never prints secrets or the database URL.
- A replay only resends events the adapter received. Events ERPNext could not send to the adapter (for example, while the adapter was down) are in ERPNext's Webhook Request Log; reconciling those is a separate item.

## Audit trail (`audit`, `npm run audit`)

Every request and every event delivery writes one audit record: who, which tenant, what action, which record,
outcome, status and latency. Never tokens, secrets or request bodies. Each record holds the SHA-256 of the record
before it, so an edited or deleted record breaks the chain.

| `audit.sink` | Where records go | Use it for |
|---|---|---|
| `file` (default) | JSON lines in `auditLogPath`, one chain per copy | One copy; unchanged behaviour |
| `store` | Table `audit_log` in the adapter's store. On Postgres every copy writes to the same table, one chain per `instanceId` | Several copies (central audit, gap G8) |

With the store sink:
- The database refuses UPDATE and DELETE on `audit_log` (and TRUNCATE on Postgres), through a trigger and revoked rights.
- **Limit:** the adapter's own database role owns the table, so it could still undo that protection. The chain check and the recorded heads below detect a rewrite; preventing one needs a separate table-owner role (open decision AD-3).
- If a write to the store fails, the record goes to `<auditLogPath>.fallback` in the file format, the request still completes, and an error is logged. On the next start the adapter warns while that file holds records.
- Records are never pruned.

Operator commands (exit code 0 = intact, 1 = broken, 2 = usage or set-up error):

```bash
ADAPTER_CONFIG=/etc/mymark-adapter/adapter.json npm run audit -- verify            # every chain
ADAPTER_CONFIG=/etc/mymark-adapter/adapter.json npm run audit -- verify --chain copy-1
ADAPTER_CONFIG=/etc/mymark-adapter/adapter.json npm run audit -- heads --json      # latest seq + hash per chain
npm run audit -- verify --file /var/log/mymark-adapter/audit.jsonl.fallback        # any audit file
```

Run `verify` on a schedule (for example daily), and copy the `heads` output somewhere the adapter cannot write,
such as a ticket or another system. A later rewrite of the whole table then no longer matches the recorded heads.
In the container image: `docker run ... <image> scripts/audit.ts verify`.

## CI and container image

**CI** (`.github/workflows/adapter-ci.yml`) runs on pull requests and on pushes to `main` that touch the adapter. Its jobs:
- typecheck and unit tests on SQLite;
- the same unit tests on a throw-away Postgres 16, where any skipped test fails;
- security: gitleaks over the full history, `npm audit` for runtime packages, and the licence allowlist (`npm run licenses`);
- image: build, container smoke test (`scripts/ci-smoke.sh`) and a Trivy scan that fails on fixable high or critical CVEs.

The workflow uses no repository secrets, and every action is pinned to a commit SHA.

**Image** (`Dockerfile`):
- distroless Node 22 on Debian 13, pinned by digest;
- runs as non-root user 65532 and works with a read-only root filesystem;
- contains only `src/`, `scripts/outbox.ts` and the runtime packages.

To run the image, mount:
- the config at `/config/adapter.json`, with `listen.host` set to `0.0.0.0` so the container is reachable;
- the secrets at `/run/secrets/mymark-adapter`, with `secretsDir` pointing there;
- a volume for the audit log and SQLite file, for example `/data`.

Operator tool: `docker run … <image> scripts/outbox.ts list-dead`.

Local build. Run the smoke test afterwards with `scripts/ci-smoke.sh myresoplan-erpnext-adapter:local`:

```bash
docker buildx build --output type=docker,name=myresoplan-erpnext-adapter:local .
```

Behind a TLS-inspecting proxy, add `--secret id=build_ca,src=<ca-file>`. It is used only for `npm ci` and is never stored in the image.

**Release** (`.github/workflows/adapter-release.yml`): only for a tag `adapter-vX.Y.Z` on a commit already on `main`. It reruns all CI gates. Publishing to GitHub Container Registry, with an SBOM and provenance attached, is **refused** until all three of these hold:
- the repository is private;
- the repository variable `ADAPTER_PUBLISH_ENABLED` is `true`;
- a reviewer approves in the `adapter-release` environment.

Live ERPNext suites are not part of CI. Run them by hand before a release tag, and keep the evidence.

`.gitleaksignore` lists the 7 findings already reviewed in the Phase 7 security audit, by exact fingerprint. Add entries only after a written review.

## Procurement API extension (feature branch)

The `feat/mysource-procurement-api` branch adds the following MySource-facing endpoints:

| Method and path | Scope | Behaviour |
|---|---|---|
| `GET /erp/v1/suppliers?search=&limit=&offset=` | `suppliers:read` | List active suppliers for the verified tenant |
| `GET /erp/v1/suppliers/:id` | `suppliers:read` | Read one supplier in the verified tenant |
| `POST /erp/v1/purchase-orders` | `purchase-orders:write` | Create an idempotent draft Purchase Order only |
| `GET /erp/v1/purchase-orders/:id` | `purchase-orders:read` | Read a Purchase Order in the verified tenant |
| `GET /erp/v1/purchase-receipts? supplierId=&limit=&offset=` | `purchase-receipts:read` | List Purchase Receipts for the verified company/tenant |
| `GET /erp/v1/purchase-receipts/:id` | `purchase-receipts:read` | Read receipt lines, rejected quantities and PO lineage |
| `GET /erp/v1/purchase-invoices?supplierId=&limit=&offset=` | `purchase-invoices:read` | List supplier Purchase Invoices for the verified company/tenant |
| `GET /erp/v1/purchase-invoices/:id` | `purchase-invoices:read` | Read invoice lines and PO/receipt references for matching |

Purchase-order creation requires an `Idempotency-Key`, validates supplier and line-item identifiers, binds the configured ERPNext company server-side, and never submits or cancels the document. A repeated key with a different supplier or line payload returns 409. The provisioning script adds a unique, read-only `mymark_ref` field to Purchase Order and grants the adapter user only Supplier read and Purchase Order read/create/report permissions plus required reference reads. Signed Supplier and Purchase Order lifecycle webhooks are also provisioned.

These changes are not merged and the provisioning script has not been run against any tenant. The adapter must pass CI and be validated against an isolated ERPNext test tenant before MySource can be considered connected.


The receipt and supplier-invoice endpoints are read-only. They return document and line references needed for MySource receiving reconciliation and three-way matching. They do not create, submit, cancel, amend or pay any ERPNext document. Use a separate client ID and secret reference for MySource; the example `mysource-poc` client profile is least-privilege and can be narrowed per environment and tenant.
