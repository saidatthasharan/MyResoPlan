# MyResoPlan

MyResoPlan is the ERP product of the MyMark ecosystem. This repository holds the
proprietary MyMark code and documentation for the **ERPNext proof of concept (POC)**.

> Status: POC complete through Phase 6 (checkpoint report:
> [`docs/phase-6/checkpoint-report.md`](docs/phase-6/checkpoint-report.md)). Phase 7 is done up to its
> documented stop point ([`docs/phase-7/05-checkpoint-report.md`](docs/phase-7/05-checkpoint-report.md),
> [`docs/phase-7/06-plan-review.md`](docs/phase-7/06-plan-review.md)). For current status, architecture
> decisions, and open items, see [`docs/PROJECT-CONTEXT.md`](docs/PROJECT-CONTEXT.md). Nothing here is
> production-ready, and nothing here is distributed to customers. After Phase 6, two authorized follow-ups
> were completed: security hardening
> ([`docs/phase-5/hardening.md`](docs/phase-5/hardening.md)) and testing of the 27 "not validated" features
> ([`docs/phase-4/fit-gap.md`](docs/phase-4/fit-gap.md)).

## What lives here

| Folder | Contents |
|---|---|
| `apps/myresoplan/` | Placeholder for a custom Frappe app (planning only; nothing built — see [`docs/custom-apps/plan.md`](docs/custom-apps/plan.md)). Current customization uses site configuration only. |
| `adapters/erpnext-adapter/` | MyMark ERPNext Adapter: the only layer that talks to the ERPNext REST API |
| `poc/tests/` | POC test scripts for accounting, HR, procurement, inventory and manufacturing, plus fit-gap, security and unproven-feature tests |
| `poc/evidence/` | Logs, redacted API request/response logs and results from real test runs (no screenshots were taken) |
| `docs/` | Source audit, architecture, fit-gap, security, licensing and checkpoint reports |
| `deploy/` | Development and deployment configuration (no secrets) |
| `scripts/` | Setup and helper scripts |

## What does NOT live here

ERPNext, Frappe Framework and Frappe HR are **not** copied or vendored into this
repository. They are open-source (GPL-3.0 / MIT) upstream projects, cloned
separately at pinned release tags. See [`UPSTREAM.md`](UPSTREAM.md).

## Rules for this repository

- Never commit secrets, credentials, `.env` files, `site_config.json`, or database dumps.
- Use synthetic data only. No real employee, customer or supplier data.
- Do not modify upstream ERPNext / Frappe / HRMS code. Follow the current architecture decision: customization is done through site configuration only.
- Small, reviewable commits.
