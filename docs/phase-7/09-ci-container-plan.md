# CI and container image for the ERP adapter (plan only, not built)

Status: **approved and implemented 2026-12-20** (CI-D1 to CI-D5). Results: §13. Nothing is deployed and nothing is published. The text below is the plan as approved.

Scope: `adapters/erpnext-adapter/` only. The adapter's architecture, code and tests stay as they are. Its runtime dependencies stay `pg` and `zod`.

## 1. Starting point (checked 2026-12-20, commit 7a40c5f)

| Item | Today |
|---|---|
| CI | None: no `.github/` folder in the repository |
| Container | None: no Dockerfile |
| Build step | None needed: Node 22.18+ runs the TypeScript files directly. `npm run typecheck` checks types. |
| Tests | Unit tests 55: they need no ERPNext, and run on SQLite and on Postgres when a test database is configured. Live tests (T01–T19, M1–M7) need the ERPNext POC stack. |
| Secret checks | Pre-commit `scripts/check-no-secrets.sh`, plus gitleaks and a known-value scan run by hand |
| This environment | The Docker CLI and buildx are installed, but no Docker engine is running. Pushes to GitHub work; changing repository settings does not (403). |

## 2. CI workflow stages

Two workflow files on GitHub Actions. Everything runs on GitHub-hosted runners, so no new service is needed.

**`adapter-ci.yml`**: runs on pull requests and on pushes to `main` that touch `adapters/erpnext-adapter/**` or the workflow files.

| # | Job | What it runs | Fails when |
|---|---|---|---|
| 1 | `typecheck-and-unit-sqlite` | `npm ci`, then `npm run typecheck`, then the unit tests on SQLite | Any type error or failing test |
| 2 | `unit-postgres` | The same unit tests with a Postgres 16 service container | A failing test, **or any Postgres test skipped** |
| 3 | `security` | Secret scan of the full git history (gitleaks); `npm audit --omit=dev --audit-level=high`; licence check of runtime dependencies | A finding, a high or critical advisory, or a licence outside the allowlist |
| 4 | `image` (after 1–3) | Build the image (no push); container smoke test; image vulnerability scan | Build failure, smoke failure, or a fixable high or critical CVE |

**`adapter-release.yml`**: runs only when a `adapter-v*` tag is pushed. It reruns jobs 1–4, then publishes the image (§6).

Workflow rules (essential):
- `permissions: contents: read` by default. Only the publish job gets `packages: write`.
- Every third-party action is pinned to a full commit SHA, not a version tag.
- No `pull_request_target`. Pull requests from forks get no secrets (CI needs none).
- `concurrency` cancels outdated runs on the same branch.

## 3. Container build approach

One `adapters/erpnext-adapter/Dockerfile` with two stages:

1. **deps**: `node:22-bookworm-slim` pinned by digest. Runs `npm ci --omit=dev --ignore-scripts`, so only `pg` and `zod` with their sub-packages are installed and no install scripts run.
2. **runtime**: `gcr.io/distroless/nodejs22-debian12` pinned by digest. It has no shell and no package manager. It contains only `node_modules` (runtime packages), `src/`, `scripts/outbox.ts`, `package.json` and `package-lock.json`. No tests, no config files, no secrets.

| Setting | Value |
|---|---|
| User | non-root (`65532`, distroless `nonroot`) |
| Start command | `node --disable-warning=ExperimentalWarning src/main.ts` |
| Config | `ADAPTER_CONFIG=/config/adapter.json`, mounted read-only |
| Secrets | mounted read-only at `/run/secrets/mymark-adapter`, with `secretsDir` pointing there. Never baked into the image, never passed as build arguments. |
| SQLite state (single copy only) | a volume at `/data`. With Postgres no volume is needed. |
| Root filesystem | works read-only (smoke-tested) |
| Port | 8790 |
| Health | `GET /health` (the orchestrator's HTTP probe; distroless has no curl) |
| Operator tool | `docker run … <image> scripts/outbox.ts list-dead` (node is the entrypoint) |
| Labels | OCI labels: source, revision (git SHA), version, licence `UNLICENSED` |

`adapters/erpnext-adapter/.dockerignore` excludes `node_modules`, `test/`, `*.sqlite*`, `.env*`, `*.key`, `*.pem`, `config/` and anything else not listed above.

The base image must provide Node 22.18 or later (type stripping and `node:sqlite`). The build checks this and fails on an older Node.

**Reproducibility:**
- Base images are pinned by digest.
- `npm ci` installs exactly what the lockfile says.
- `SOURCE_DATE_EPOCH` is set from the commit time, and BuildKit rewrites file timestamps to it.
- Two builds of the same commit are compared by digest. A matching digest is the goal, not a gate: identical digests are not guaranteed across BuildKit versions.

## 4. Test strategy

| Layer | Where | Gate? |
|---|---|---|
| Typecheck + unit on SQLite (55 tests; the Postgres ones are skipped here) | CI job 1 | Essential |
| Unit on Postgres (the same 55, none skipped) | CI job 2, Postgres 16 service | Essential |
| Container smoke test: image starts with a throw-away SQLite config; `/health` returns 200; runs as non-root; works on a read-only root filesystem; `scripts/outbox.ts list-dead` runs; also starts against the job's Postgres; the image contains no `test/`, `.env` or key files | CI job 4 | Essential |
| Live suites T01–T19 and M1–M7 (need ERPNext) | Run by hand on the POC stack before a release tag, with evidence in `poc/evidence/`, as today | Essential as a **manual** release step |
| MyCuRe suite (109) | MyMark_CRM's own CI, plus the live run by hand | Unchanged |
| Running the live suites in CI against a temporary ERPNext | — | Optional (large: ERPNext setup in CI) |

**Small test changes:**
- A Postgres test skipped in CI must fail the job. The test helper gets `MYMARK_REQUIRE_PG=1`: with it set and no database URL, the tests fail instead of skipping.
- Unit tests that name a secrets folder use `MYMARK_ADAPTER_SECRETS`. In CI it points at an empty temporary folder. Whether every unit test passes with an empty folder is not yet proven; that is the first implementation step.

## 5. Secret handling

| Secret | Handling |
|---|---|
| CI Postgres password | Generated at random inside the job for its throw-away service container. It is not a repository secret, is never printed, and is gone when the job ends. |
| Image publishing | The workflow's built-in `GITHUB_TOKEN` with `packages: write`, in the publish job only. No personal access tokens. |
| ERPNext, client and webhook keys | Never in CI. Live tests stay on the POC stack, where secrets live in `/root/.mymark-poc/`. |
| In the image | None. The smoke test checks that no key, `.env` or config file is inside. |
| Scanning | gitleaks over the full history on every run (essential). The pre-commit hook stays. A downloaded gitleaks binary is checked against its published SHA-256. The gitleaks GitHub Action is not used, because it needs a licence for organisation accounts. |

## 6. Image publishing strategy

- **Registry:** GitHub Container Registry, `ghcr.io/<owner>/myresoplan-erpnext-adapter`. This adds no new service, because it is part of GitHub.
- **When:** only for a tag `adapter-vX.Y.Z` on a commit already on `main`, and only after all gates pass. Never from pull requests or branches.
- **Approval:** the publish job uses a GitHub *environment* (`adapter-release`) with required reviewers, so a person approves each publish. The owner must create it (this session cannot change repository settings).
- **Tags:** `X.Y.Z` and `sha-<commit>`, plus the immutable digest. Tags are not moved later. No `latest`.
- **Supply chain:** BuildKit's built-in SBOM and provenance attestations are attached to the image (essential; no extra tool). Signing with cosign keyless is optional.
- **Visibility: the package must be private.** Both repositories are still public (open item B1), and a public package would hand out the proprietary adapter as a ready-to-run image. Publishing stays **disabled** in the workflow (a guard step that fails) until the owner confirms B1 is resolved and the package is private.
- **Licence:** the image contains only MyMark code plus MIT/ISC packages, and no ERPNext code. This is a technical fact, not legal advice. The legal-review rule for ERPNext-derived code does not change.

## 7. Security risks and mitigations

| Risk | Mitigation |
|---|---|
| A compromised third-party action steals tokens or alters the build | Pin actions to commit SHAs; least-privilege `permissions`; no secrets in CI jobs |
| A malicious or vulnerable npm package | Lockfile with `npm ci`; `--ignore-scripts`; `npm audit` gate; licence allowlist; only 2 direct runtime dependencies |
| A vulnerable base image | Distroless runtime pinned by digest; image CVE scan gate; digests updated by pull request (Dependabot optional) |
| Secrets leak into git or the image | gitleaks on history; `.dockerignore`; smoke test checks the image contents; secrets mounted only at runtime |
| Proprietary image becomes public | Publish guard until B1 is resolved; private package; manual approval environment |
| Unreviewed image reaches a registry | Publishing only on tags from `main`, after all gates, with human approval |
| CI goes green without testing Postgres | `MYMARK_REQUIRE_PG=1` turns a skip into a failure |
| Live behaviour against ERPNext is not covered by CI | Manual live run with evidence is a required release step (§4) |
| Pushing workflow files is refused (the token may lack the `workflow` permission) | If the push is refused, the files are handed to the owner to add; nothing is worked around |
| The image cannot be built in this environment (no Docker engine) | Try to start one during implementation. If that fails, the first image check happens in CI and is reported as such. |

## 8. Required files

| File | Change |
|---|---|
| `.github/workflows/adapter-ci.yml` | New: jobs 1–4 |
| `.github/workflows/adapter-release.yml` | New: tag-triggered rerun, plus guarded publish |
| `adapters/erpnext-adapter/Dockerfile` | New |
| `adapters/erpnext-adapter/.dockerignore` | New |
| `adapters/erpnext-adapter/scripts/ci-smoke.sh` | New: container smoke test, also usable locally |
| `adapters/erpnext-adapter/scripts/check-licenses.ts` | New: about 30 lines, no new package; allowlist MIT, ISC, BSD-2/3, Apache-2.0 |
| `adapters/erpnext-adapter/test/helpers/stores.ts` | Small: `MYMARK_REQUIRE_PG` |
| `adapters/erpnext-adapter/package.json` | Scripts only (`test:ci`, `licenses`) |
| `adapters/erpnext-adapter/README.md`, `docs/phase-7/03-adapter-design.md`, `docs/PROJECT-CONTEXT.md` | Docs |
| `.github/dependabot.yml` | Optional |

## 9. Essential versus optional

**Essential:**
- §2 jobs 1–4, with the workflow rules.
- §3 Dockerfile (distroless, non-root, digest-pinned, no secrets).
- `MYMARK_REQUIRE_PG`, the smoke test, gitleaks, `npm audit`, the licence check and the image CVE scan.
- Tag-only publishing with approval, SBOM and provenance, and the private-package guard.
- The manual live-test release step.

**Optional (later, only if wanted):**
- Dependabot for npm, actions and Docker digests.
- cosign signing.
- Multi-architecture images (arm64).
- Live suites in CI against a temporary ERPNext.
- Branch protection requiring the CI checks (owner setting; recommended).
- A `latest` tag.

## 10. Acceptance criteria (each needs a real run)

1. A pull request touching the adapter runs jobs 1–4 on GitHub, and all pass. The run links are recorded in the evidence file.
2. Job 2 reports 55 tests with 0 skipped. A deliberately broken Postgres URL makes the job fail, not skip.
3. Job 3 fails on a planted fake secret in a throw-away branch, which is then deleted, and passes on `main`.
4. The image builds from a clean checkout. It runs as non-root on a read-only root filesystem, `/health` returns 200, the operator tool runs, and it contains no tests, configs or keys. The CVE scan has no fixable high or critical findings.
5. The image size and digest are recorded. Two builds of the same commit are compared, and the result is reported as it is.
6. The release workflow, run on a test tag with the publish guard on, stops at the guard and publishes nothing.
7. Existing results do not regress: unit 55/55 locally on both stores. No live rerun is needed unless adapter code changes.

## 11. Estimated scope

| Step | Work | Size |
|---|---|---|
| CI-1 | Test helper change; check that the unit tests pass with an empty secrets folder; `adapter-ci.yml` jobs 1–3; licence script | Small |
| CI-2 | Dockerfile, `.dockerignore`, smoke script, job 4 with the CVE scan | Medium |
| CI-3 | `adapter-release.yml` with guard, environment, SBOM and provenance (publishing stays off) | Small |
| CI-4 | Acceptance runs on GitHub, docs, evidence | Small |

Owner actions needed along the way:
- Create the `adapter-release` environment with reviewers.
- Resolve B1 (make the repositories private) before publishing is switched on.
- Optionally, require the CI checks on `main`.

## 12. Decisions needed from the owner

| # | Decision | Recommendation |
|---|---|---|
| CI-D1 | GitHub Actions + GitHub Container Registry (no new external service) | Yes |
| CI-D2 | Distroless runtime image (no shell) instead of `node:22-slim` | Yes; smaller and harder to misuse. Debugging uses a temporary debug container. |
| CI-D3 | Image CVE scanner: Trivy via its GitHub Action, pinned by SHA | Yes; widely used, and runs only in CI |
| CI-D4 | Publishing stays disabled until B1 is resolved and the package is private | Yes |
| CI-D5 | Approve CI-1 to CI-4 (the essential items only) | Yes |

## 13. Results (2026-12-20)

Evidence: `poc/evidence/phase-7/ci-container-test-runs.txt`. CI on GitHub: run 50577467170, all 4 jobs green.

| # | Acceptance criterion | Result |
|---|---|---|
| 1 | Jobs 1–4 run on GitHub and pass | **Met** (push to `main`, which runs the same workflow as a pull request). The first run (50577194706) failed in the image scan; see the deviation below. The second run passed. |
| 2 | Postgres job: 55 tests, 0 skipped; a broken database fails, not skips | **Met.** On GitHub: 55/55, 0 skipped. Locally, `MYMARK_REQUIRE_PG=1` without a database fails the run, and a database that was down gave 21 failures and no skips. |
| 3 | Secret scan fails on a planted fake secret and passes on `main` | **Met**, the failing case locally. It used a throw-away local clone that was never pushed, so no fake secret went to the public repository. On GitHub: no leaks found. |
| 4 | Image: non-root, read-only root filesystem, `/health` 200, operator tool, no tests/configs/keys, no fixable high/critical CVEs | **Met** on GitHub and locally. A negative smoke test with a planted key file fails as intended. |
| 5 | Size and digest recorded; two builds compared | **Met as reported.** The CI image is about 159 MB, ID `sha256:e5529b54…`. Two clean builds on the same builder are bit-identical. A local rebuild with CI's inputs has a different ID (different BuildKit setup), as the plan allowed. |
| 6 | Release workflow stops at the guard on a test tag | **Not run.** GitHub refuses tag pushes from this session (HTTP 403). The owner can run it; the commands are in the evidence file. |
| 7 | No regression | **Met.** Unit 55/55 on both stores. No adapter source change, so the live suites were not rerun. |

**Deviation from the plan text:** the runtime base is distroless Node 22 on **Debian 13**, not Debian 12. The newest Debian 12 image had 8 fixable high or critical CVEs in glibc and OpenSSL, which failed the gate. Debian 13 scans clean and stays within decision CI-D2 (distroless).

**Added during implementation:**
- `.gitleaksignore`: the 7 findings already reviewed in the P0 audit, by exact fingerprint.
- An optional build secret `build_ca`, for building behind a TLS-inspecting proxy. It is never stored in the image.

**Still to do (owner):**
- Run criterion 6.
- Create the `adapter-release` environment with reviewers.
- Resolve B1 before setting `ADAPTER_PUBLISH_ENABLED=true`.
- Optionally, require the `adapter-ci` checks on `main`.
