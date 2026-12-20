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
| `src/audit.ts` | Hash-chained audit log |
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

## Event outbox (durable delivery)

Every accepted ERPNext event is saved to a SQLite file (`outboxPath`, created with mode 600) before it is sent.
Deliveries are retried from that file with exponential backoff, so events survive an offline subscriber and an adapter restart.

- Settings (`outbox` in the config; defaults shown in `config/adapter.example.json`):
  - `pollMs`: how often due retries are checked.
  - `retryBaseMs` and `maxBackoffMs`: the first retry delay, which doubles up to the maximum.
  - `maxAttempts`: how many failed attempts before a delivery is marked `dead`.
  - `retentionDays`: how long delivered events are kept, for the pull feed and dedupe.
- A subscriber answering 4xx (other than 429) is not retried; the row is marked `dead`. Every attempt is written to the audit log (`event.deliver`).
- Delivery is at least once. Subscribers must ignore an `X-MyMark-Event-Id` they have already processed.
- Keep the file on persistent storage, back it up with the audit log, and run **one adapter process per file** (see gap G1).
- Never commit the file; `*.sqlite` is git-ignored.
