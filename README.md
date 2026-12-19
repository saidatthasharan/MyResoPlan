# MyResoPlan

MyResoPlan is the ERP product of the MyMark ecosystem. This repository holds the
proprietary MyMark code and documentation for the **ERPNext proof of concept (POC)**.

> Status: POC complete through Phase 6 (checkpoint report:
> [`docs/phase-6/checkpoint-report.md`](docs/phase-6/checkpoint-report.md)). Phase 7 is not started and
> waits for authorization. Nothing here is production-ready, and nothing here is distributed to customers.
> After Phase 6, two authorized follow-ups were completed: security hardening
> ([`docs/phase-5/hardening.md`](docs/phase-5/hardening.md)) and testing of the 27 "not validated" features
> ([`docs/phase-4/fit-gap.md`](docs/phase-4/fit-gap.md)).

## What lives here

| Folder | Contents |
|---|---|
| `apps/myresoplan/` | MyResoPlan custom Frappe app (customizations kept out of ERPNext core) |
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
- Do not modify upstream ERPNext / Frappe / HRMS code. Customize through the custom app.
- Small, reviewable commits.
