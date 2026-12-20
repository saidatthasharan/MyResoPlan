# MyResoPlan: project context (read first)

This is a short pointer file. The full detail lives in the documents linked below; read those for anything more than an overview.

## Status (2026-12-20)

| Phase | Status | Source of truth |
|---|---|---|
| 1–6: ERPNext POC (Frappe v16.67.1, ERPNext v16.64.0, HRMS v16.61.0; one site and database per tenant) | Done | `phase-6/checkpoint-report.md` |
| Security hardening | Done: security suite 40/40 | `phase-5/hardening.md` |
| Fit-gap | 73 features assessed: 41 native, 13 extension, 9 custom, 7 external, 1 not validated, 2 not supported | `phase-4/fit-gap.md` |
| Custom-apps plan | Planning only; nothing built | `custom-apps/plan.md` |
| 7: Repository security, MyCuRe audit, adapter, integration | Done up to the stop point; planning redone as a review; R1, R2, G3, G6 (durable event outbox) and G1 (shared state; several adapter copies on Postgres) are now fixed, dead events can be replayed (`phase-7/08-dead-event-replay-plan.md`), and central audit G8 is done (`phase-7/10-audit-and-crm-security-plan.md` §11) | `phase-7/05-checkpoint-report.md`, `phase-7/06-plan-review.md` |

**Latest test results**, after the Phase 7 adapter set-up:
- Domain 60/60, security 40/40, integration 4/4, native 6/6.
- Extensions 6/7 and unproven features 29/31.
- The 3 failures are already known: EDU-01 (X2), R4 offline POS, S4b report card.

Evidence for these results: `poc/evidence/phase-7/regression-after-adapter.txt`.

## Architecture (decided)

- **ERPNext and the upstream apps stay unmodified**, kept separate from this repository (see `UPSTREAM.md`). Customisation is done through site configuration only.
- **The MyMark ERP adapter** (`adapters/erpnext-adapter/`) is proprietary.
  - Language: TypeScript on Node 22. It uses only ERPNext's REST API and contains no ERPNext code.
  - Callers prove who they are with signed service tokens. The tenant comes from the token, never from the request.
  - Each tenant has its own least-privilege ERPNext user.
  - Design and gaps G1–G9: `phase-7/03-adapter-design.md`.
- **MyCuRe (the MyMark_CRM repository) calls only the adapter.**
  - Which ERP tenant a CRM workspace maps to is set by operators (`ERP_ADAPTER_TENANT_MAP`). Workspace users cannot change it.
  - Integration design: `phase-7/04-mycure-integration.md`.
- **Secrets** live only outside git, in `/root/.mymark-poc/` (mode 600). `scripts/check-no-secrets.sh` runs before every commit.

## Open items

| # | Item | Owner |
|---|---|---|
| B1 | **Both repositories are PUBLIC.** Re-checked 2026-12-19: anonymous requests return 200. This session cannot change visibility. | Repository owner |
| B2 | Restrict the Firebase/GCP key committed in MyMark_CRM's `firebase-applet-config.json` (audit finding C-05). | Repository owner |
| B3 | MyMark_CRM merge order: first merge `feat/workspace-invitations` into `main` (decision D1), then PR #7 (`claude/mycure-erp-adapter-integration`, now including R1 and R2), then PR #8 (`claude/crm-security-c03-c04`, C-03/C-04, stacked on #7). Neither is merged. | Repository owner |
| B4 | Confirm that MyCuRe's target is the CRM repository's product blueprint (decision D5). | Repository owner |
| B5 | Before production: a load balancer in front of the adapter copies, and enabling image publishing once B1 is resolved. CI and the container image are done (`phase-7/09-ci-container-plan.md` §13). Central audit (G8) is done, and CRM fixes C-03/C-04 are in MyMark_CRM PR #8 (`claude/crm-security-c03-c04`), not merged (`phase-7/10-audit-and-crm-security-plan.md` §11). Still open: your browser check of Google sign-in before the CSP is enforced; AD-3 (separate audit table owner); an off-host audit copy. | Next phase, once approved |

## Rules carried forward

- No connectors to third-party ERP or CRM systems until approved.
- No distribution of ERPNext or any ERPNext-derived code before legal review.
- No production deployment.
- Report only results that come from an actual run.
- Never commit secrets.
