# Phase 1.1 — Workspace and existing source inventory

Date of inspection: 2026-12-19. All findings below come from commands run in the
POC container. Nothing in the existing MyMark repositories was modified.

## 1. Workspace

| Item | Finding |
|---|---|
| Working directory at start | `/home/user` (empty, not a git repository) |
| Existing local MyMark ERP / MyResoPlan source | **None found** |
| Existing local CRM source | None locally; cloned read-only from GitHub (see §2) |
| POC workspace layout | `/home/user/mymark-erp-poc/MyResoPlan` (this repo), `.../upstream/` (ERPNext, Frappe, HRMS, read-only), `.../existing/` (MyMark CRM, read-only) |

Tools present in the container:

| Tool | Version found | Needed by Frappe v16? |
|---|---|---|
| Python | 3.13.18 | **No: Frappe v16.67.1 requires Python >=3.14,<3.15** |
| Node.js | 22.23.5 | **No: Frappe requires Node >=24** |
| MariaDB | not installed | Required (default ERPNext database) |
| Redis | 7.0.15 | Yes |
| PostgreSQL | 16.15 | Not used for ERPNext in this POC |
| Docker | 29.9.3 CLI only; daemon not running | Optional |
| uv | installed; can provide CPython 3.14.6 | Can supply Python 3.14 |

Resources: 4 CPU, 15 GB RAM, about 60 GB free disk.

## 2. Existing MyMark CRM (`saidatthasharan/MyMark_CRM`)

Cloned read-only. **Not modified.** Inspected `main` and remote branches.

### Branches

| Branch | Head | Notes |
|---|---|---|
| `main` | 803d8de (2026-12-10) | 2 commits: initial commit + "initialize MyMark CRM application foundation" |
| `claude/customer-360-release-2` | 62b2393 | +RBAC enforcement, Customer 360 backend/UI, CI workflow (47 files vs main) |
| `fix/crm-rbac-release-gate` | f41d73d | RBAC + tenant isolation, tests, CI, versioned migrations, audit doc |
| `feat/workspace-invitations` | 1190022 | Builds on customer-360 branch; invitations, audit records, tests (61 files vs main) |
| `feat/mymark-erpops-design-system` | 90f6855 (2026-12-18) | 1-file UI harmonization |

Observation: significant work (tests, CI, RBAC, migrations) exists only on unmerged
branches. `main` has no test suite.

### Stack (from `main` package.json)

React 19, Vite 8, TypeScript, Express 4, Firebase (client + admin), Drizzle ORM 0.45,
PostgreSQL (`pg`), Google GenAI, Zod, Tailwind 4. Matches the stack described in the brief.

### Authentication (main)

`src/middleware/auth.ts`: Express middleware verifies a Firebase ID token from an
`Authorization: Bearer` header via `firebase-admin`. No ERPNext or SSO integration.

### Database schema (main, `src/db/schema.ts`)

Drizzle/PostgreSQL tables: tenants, subscriptions, entitlements, organisations, roles,
teams, users, accounts, contacts, leads, opportunities, interactions, commitments,
tasks, customer_memories, workflows, integrations, **external_record_mappings**,
audit_logs, ai_execution_logs. Tables carry `tenant_id` (shared-database,
row-level tenancy model).

`external_record_mappings` (tenant, integration, local entity/id, external entity/id)
is the existing hook point for a future ERP mapping. **No ERPNext/Frappe code exists
in the CRM.**

### API endpoints (main, `src/server/crmRoutes.ts`, `server.ts`)

`/api/health`, bootstrap, onboarding, workspace, dashboard, AI briefing/copilot, search,
accounts (CRUD + sub-actions), memories, leads, opportunities, commitments, tasks,
workflows, integrations, governance.

### UI components (main)

AuthOnboarding, AccountsView, LeadsView, OpportunitiesView, CommandCentreView,
CommandSearchModal, CopilotDrawer, ExecutionView, WorkspaceAdminView.

### Environment configuration

`.env.example` contains placeholders only (`GEMINI_API_KEY`, `APP_URL`).
`firebase-applet-config.json` is committed in the repo: its contents were not
reviewed in this phase and should be checked in the CRM security review (Phase 7).

### Tests (main)

None on `main`. Branch `feat/workspace-invitations` has vitest unit and integration tests
and a CI workflow (`.github/workflows/ci.yml`). Not run: outside ERP POC scope.

## 3. Relevance to the ERP POC

- No existing ERP source to preserve or migrate. MyResoPlan starts clean.
- The CRM uses row-level tenancy in one PostgreSQL database; ERPNext uses
  site-per-database tenancy (see source audit). The integration layer must map
  CRM `tenant_id` to an ERPNext site. Design is part of Phase 2.
- CRM work is deferred (Phase 7, not authorized).
