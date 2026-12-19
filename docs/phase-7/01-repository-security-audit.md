# Phase 7 — Priority 0: repository privacy and security audit

Date: 2026-12-19. Scope: `saidatthasharan/MyResoPlan`, all branches, full history (19 commits).

## 1. Visibility

| Check | Result |
|---|---|
| GitHub API (`gh api repos/saidatthasharan/MyResoPlan`) | `"private": false, "visibility": "public"` |
| Anonymous request to the API, web page and raw README | HTTP 200 on all three, so **anyone can read it** |
| Attempt to set private (`PATCH … private=true`) | **Refused**: "Repository settings writes are not permitted through this proxy" (HTTP 403). This session's GitHub access does not allow settings changes |
| Current status | **Still public. The owner must change it** (see §5) |

Related observation: `saidatthasharan/MyMark_CRM` is also readable anonymously. This session's git proxy served it
as a public repository. If it is meant to be private, change it in the same way.

## 2. History audit: method

Three independent checks over every commit:

1. **Known-value check (strongest).**
   - Every real secret on the host (85 values): admin passwords, API keys of every user on all 4 sites, DB root
     password, per-site DB passwords and encryption keys, Redis passwords, the backup key, and the config copies in
     `/root/.mymark-poc/`.
   - These were searched for in **all 209 file versions ever committed** (`git rev-list --all --objects`).
2. **gitleaks 8.30.1** (release checksum verified): `gitleaks git --redact` over all 19 commits.
3. **detect-secrets 1.5.0** over all tracked files at HEAD.

Personal-data check: every e-mail address in every committed file version was extracted and grouped by domain.

## 3. Findings

| Check | Raw result | Verdict after inspection |
|---|---|---|
| Known-value check | 1 match, in `deploy/hardened/Procfile.hardened` | **False positive.** The match is a `redis-server config/…` command line that also appears in the backup copy of the original Procfile in the secrets folder. No password |
| gitleaks: 5 hits in run logs (`full-run-*.log`, line 23) | "generic-api-key" | **False positive.** The text "…created via API: POC-…" is a test item code |
| gitleaks: 2 hits in `unproven_garage_api_log.jsonl` | `verification_token` | **Not usable.** ERPNext stores only the SHA-256 hash of the emailed key (`erpnext/crm/doctype/appointment/appointment.py:443`); the verify page hashes the incoming key (`www/book_appointment/verify/index.py:15`). The hash cannot confirm a booking. Both test appointments were also closed and the hashes blanked on tenant-b; the current file copy is redacted |
| detect-secrets: 87 "high entropy" / 2 "keyword" | — | **All non-secret** (field-by-field in `poc/evidence/phase-7/detect-secrets-head.json`): Frappe internal user IDs of synthetic users, record names, file hashes, the hashes above, a README sentence, and a password generated at runtime and never stored |
| E-mail domains in history | `tenant-a/tenant-b/school/shop.example.com`, `example.com`, one address in a dependency licence text (`lists.fedoraproject.org`), one version string | **No real personal data.** Only reserved `example.com` test domains |
| Commit identities | All 19 commits: `Claude <noreply@anthropic.com>` | No personal e-mail in commit metadata |

**Result: no credentials, API keys, passwords, tokens or personal data are in the repository or its history.**

New finding, information level:
- **SEC-16 (info).** ERPNext's guest endpoint `book_appointment.create_appointment` returns the whole Appointment
  record to the anonymous caller, including internal fields such as the verification hash.
- It is not a verification bypass, because only a hash is returned.
- Suggested handling: allow-list the response fields in the custom app or the adapter if the public booking page is used.
- Test logs now redact `verification_token` (`poc/tests/erpclient.py`).

## 4. History rewrite

**Not needed. No history rewrite is proposed.** No usable secret was found, so rewriting history would only lose
evidence and break the published commit hashes. If a real secret is ever found later, the plan is:

1. Rotate the secret first. Removing it from git does not make it safe, because clones and forks may exist.
2. Make the repository private, if it is not already.
3. Rewrite with `git filter-repo --replace-text` on a fresh mirror clone.
4. Force-push only after the owner approves.
5. Ask GitHub support to purge cached views, and tell anyone who cloned it to re-clone.
6. Record the old and new commit hashes in this document.

## 5. What the owner must do (this session cannot)

On GitHub, for **each** of `MyResoPlan` and, if it should be private, `MyMark_CRM`:

1. Open the repository's **Settings** → **General**.
2. At the bottom ("Danger Zone"), choose **Change repository visibility** → **Make private**.
3. Confirm.

Then check that an anonymous request is refused:

```bash
curl -s -o /dev/null -w "%{http_code}\n" https://api.github.com/repos/saidatthasharan/MyResoPlan
```

Expected answer: `404`. It was `200` at the time of this audit.

Because the repository was public, assume its contents (documents, test evidence with synthetic data, deploy configs
without secrets) may already have been read or cached. No rotation is needed for that, because no secret was in it.

## 6. Evidence

- `poc/evidence/phase-7/gitleaks-history.json`: gitleaks findings, already masked, with verdicts.
- `poc/evidence/phase-7/detect-secrets-head.json`: detect-secrets findings and their classification.
- The known-value check prints only counts, so it leaves no secret material behind. Result: 85 values, 209 blobs,
  1 match (the false positive above).
