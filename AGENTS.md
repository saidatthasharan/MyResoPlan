# MyResoPlan — Coding Agent Instructions

## 1. Read First
Before any task, read:
- `README.md`
- `UPSTREAM.md`
- `docs/PROJECT-CONTEXT.md`

For task-specific work, read the relevant source-of-truth documents under `docs/phase-*`.

## 2. Project Status and Authorization
- MyResoPlan is a proprietary ERPNext proof of concept, not production-ready.
- Phases 1–6 are complete.
- Phase 7 is completed only up to its documented stop point.
- Do not begin a new phase, production deployment, or external integration without explicit user authorization.
- Planning, reviewing, and implementing are different activities. Do not treat approval for one as approval for another.

## 3. Architecture Boundaries
- Never modify ERPNext, Frappe Framework, or HRMS upstream source.
- Follow the current architecture decision in `docs/PROJECT-CONTEXT.md`: customization is done through site configuration only.
- `README.md` also describes `apps/myresoplan/` as a custom app. Treat this as a documentation ambiguity; do not add or modify custom-app code until explicitly approved.
- The proprietary ERP adapter is the only layer that communicates with ERPNext REST APIs.
- MyCuRe CRM must communicate with ERPNext only through the adapter.
- Tenant identity must come from verified service tokens, never user-controlled request data.
- Tenant mappings are operator-controlled. Workspace users must not be able to change them.
- Preserve least-privilege access and tenant isolation.

## 4. Security Rules
- Never commit secrets, credentials, private keys, `.env` files, `site_config.json`, or database dumps.
- Use synthetic data only. Never use real customer, employee, or supplier data.
- Keep secrets outside Git.
- Run `scripts/check-no-secrets.sh` before every commit.
- Do not weaken authentication, authorization, tenant isolation, CSP, audit logging, or security controls to make tests pass.
- Do not distribute ERPNext or ERPNext-derived code before legal review.

## 5. Git and Agent Coordination
- Treat GitHub as the shared source of truth.
- Work on a dedicated task branch; do not push directly to `main`.
- Do not overwrite or revert another agent's work.
- Keep changes small, focused, and reviewable.
- Use pull requests for review.
- Before editing, inspect `git status`, current branch, and recent commits.
- Do not run `git add .` blindly.
- Do not commit or push unless the user explicitly authorizes it.
- If another agent is working on the same files or task, stop and coordinate.

## 6. Testing and Reporting
- Run only tests relevant to the task, then run broader regression tests when appropriate.
- Report test results only from actual executions.
- Clearly distinguish:
  - Tests run and passed
  - Tests run and failed
  - Tests not run
  - Results reported by another agent but not independently verified
- Never fabricate test output, coverage, security findings, or successful deployments.
- Preserve existing test evidence; do not alter evidence to make results appear better.

## 7. Scope Discipline
- Do not add dependencies, services, connectors, features, or architectural changes without justification and approval.
- No third-party ERP/CRM connectors until approved.
- No production deployment.
- Do not enable image publishing or external distribution unless explicitly approved.
- Do not resolve open owner decisions by assumption.
- For unclear or high-impact decisions, stop and ask the user.

## 8. Required Task Workflow
For every assigned task:
1. Summarize the requested change and relevant constraints.
2. Inspect the current implementation and documentation.
3. Identify affected files and potential risks.
4. Propose a concise implementation plan.
5. Implement only the approved scope.
6. Run appropriate tests and security checks.
7. Review the diff for unrelated changes, secrets, and regressions.
8. Report changed files, actual test results, unresolved risks, and whether a commit/PR was created.

## 9. Open Owner Decisions
Do not independently close or assume resolution of the documented open items:
- Repository visibility and Firebase/GCP key restriction.
- MyCuRe merge sequence and product blueprint confirmation.
- Load balancer and image publishing authorization.
- Browser verification of Google sign-in before CSP enforcement.
- AD-3 audit table ownership.
- Off-host audit copy.

Refer to `docs/PROJECT-CONTEXT.md` for current status.

## 10. Agent Behavior
- Prefer minimal, maintainable, secure changes over broad rewrites.
- Explain assumptions explicitly.
- Ask before making irreversible, external, production, or security-sensitive changes.
- Do not claim completion until the implementation and verification are actually complete.
