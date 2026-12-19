# Phase 5 follow-up — Security hardening and re-test

Date: 2026-12-19
Authorized by the user ("Harden security first") after the Phase 6 checkpoint report.
Scope: the POC sandbox only. Nothing is exposed to the internet, and nothing from Phase 7 was started.

## 1. Result

| | Before hardening | After hardening |
|---|---|---|
| Security test suite | 17/24 PASS ([baseline](../../poc/evidence/security/results-baseline-before-hardening.json)) | **36/36 PASS** ([results](../../poc/evidence/security/results.json)) |
| Five-domain POC (regression) | 60/60 | **60/60** (`poc/evidence/full-run-hardened-20261219-091547.log`) |
| Integration (signed webhooks, API v2) | 4/4 | **4/4** |
| Phase 4 smoke tests | native 6/6, extensions 6/7 | native **6/6**, extensions **6/7** (same known upstream bug EDU-01) |

**Update, unproven-features phase (same day).** Static assets were found to be missing (UI-01, row 15 below).
After that fix the security suite has **40/40 PASS** (H5–H8 added for asset serving). The five-domain regression is
**60/60** (`poc/evidence/full-run-20261219-145400.log`), integration 4/4, native 6/6, extensions 6/7 (EDU-01).

The suite grew from 24 to 36 checks. New checks test the hardened edge:
- HTTPS cookies, rate limiting, real client IP, IP spoofing.
- 2FA behaviour, the `cmd=login` route.
- Security headers, TLS versions, unknown hosts, site-header overwrite.

Some checks now measure the behaviour itself rather than a setting. For example:
- C3 checks that Redis refuses a command without a password. It no longer reads the `use_redis_auth` key,
  which Frappe v16 does not use.
- C5 checks that the newest backup file is really encrypted.

## 2. Root cause found during hardening

`bench start` sets **`DEV_SERVER=true`** for every process (`bench/utils/system.py:157`). With that flag, Frappe:
- returns full tracebacks to **every** caller, including anonymous ones (`frappe/utils/response.py:68`);
- takes the client IP from the TCP connection and ignores `X-Forwarded-For` (`frappe/auth.py:64`). Behind a
  proxy, every user would then share one IP for the login lockout.

This explained SEC-06 and most of SEC-07. **Production must never be started with `bench start`.**

## 3. What was changed

All changes are configuration. No upstream ERPNext/Frappe/HRMS source file was edited.

| # | Change | Where | Fixes |
|---|---|---|---|
| 1 | Services started with honcho and `deploy/hardened/Procfile.hardened`, not `bench start` (no `DEV_SERVER`) | bench `Procfile.hardened` | SEC-06, SEC-07 |
| 2 | gunicorn: `USE_PROXY=1` (trust nginx's forwarded IP/scheme); still bound to 127.0.0.1:8000 | Procfile.hardened | SEC-07, SEC-13 |
| 3 | socket.io on a Unix socket `/run/frappe/socketio.sock` (mode 770, group www-data) instead of `0.0.0.0:9000` | Procfile.hardened | SEC-03 |
| 4 | Redis cache and queue require a password: hashed in `config/redis_*.acl`; URLs with password in `common_site_config.json` | bench config | SEC-03 |
| 5 | `chmod 600`: all `site_config.json`, `common_site_config.json`, Redis ACL/config files. Backups 600/640, backup dirs 700. bench, sites, config and logs dirs 750. Services run with `umask 027` | file system | SEC-05 |
| 6 | nginx 1.24 in front, HTTPS on 127.0.0.1:443 with a self-signed certificate (sandbox only), HTTP → HTTPS redirect, TLS 1.2/1.3 only | `deploy/hardened/nginx-myresoplan.conf`, `/etc/nginx/nginx.conf` (protocols line) | SEC-12, SEC-13 |
| 7 | nginx overwrites `X-Forwarded-For`, `X-Real-IP`, `X-Frappe-Site-Name`; unknown host names closed (444) | nginx config | SEC-07, tenant routing |
| 8 | nginx login rate limit: 10/min per client IP, burst 5, returns 429 | nginx config | SEC-07 |
| 9 | Security headers: X-Frame-Options, HSTS, X-Content-Type-Options, Referrer-Policy, CSP `frame-ancestors 'self'` | nginx config | SEC-12 (partly) |
| 10 | System Settings (tenant-a, tenant-b): `allow_error_traceback` 1→0, `encrypt_backup` 0→1, `session_expiry` 170:00→12:00, `enable_two_factor_auth` 0→1 | site settings | SEC-06, SEC-09, SEC-13, SEC-08 |
| 11 | 2FA required for System Manager, Accounts Manager, HR Manager. Role "All" set back to 0 (see §5) | Role settings | SEC-08 |
| 12 | HR Settings `prevent_self_leave_approval` 0→1 | site settings | SEC-04 |
| 13 | Outgoing Email Account "POC Local Mail Sink" → test-only SMTP catcher on 127.0.0.1:2525 (writes to a local file, relays nothing) | site settings | needed for 2FA enrolment |
| 14 | Backup encryption key copied to the separate secrets store (`/root/.mymark-poc/`, mode 600) | host | SEC-09 |
| 15 | (unproven-features phase) nginx serves `/assets/` (alias, trailing slashes to avoid the alias traversal pattern) and `/files/` (site's public folder, `$host` limited to the allow-list), falling back to the app. Headers moved to `deploy/hardened/nginx-myresoplan-headers.conf` so every location sends them | nginx config | UI-01 (Desk and HR app were blank: every asset 404) |
| 16 | `www-data` added to group `frappe` so nginx can read assets; `sites/*/private`, `logs`, `config` set to 700 so it still cannot read configs, private files or logs | file system | UI-01 without widening SEC-05 (proved by H8) |
| 17 | Test mail catcher moved into the repo: `scripts/mailsink.py` (127.0.0.1:2525, writes to `/var/log/mymark-poc/mailsink.mbox`) | repo | reproducible 2FA/email tests |

Before and after values: `poc/evidence/security/hardening-settings.json`.
Pre-hardening copies of every changed config file: `/root/.mymark-poc/pre-hardening/`, kept for rollback,
outside the repo.

The throwaway sites `ext-test` and `restore-test` got the file-permission and process changes, but not the
per-site settings (rows 10–13).

## 4. Findings register after hardening

| ID | Before | After | Evidence | Remaining risk |
|---|---|---|---|---|
| SEC-01 workflow bypass | Mitigated | Mitigated | Phase 3 C4a2 | Provisioning rule for every workflow DocType |
| SEC-02 dev server | Mitigated | Mitigated | Procfile.hardened | — |
| SEC-03 socket.io on all interfaces; Redis no password | Open | **Fixed** | C3, C6 | — |
| SEC-04 self leave approval | Open | **Fixed** | C8; HR regression 13/13 | — |
| SEC-05 world-readable secrets | Open | **Fixed (files)** | C1 (21 files) | Anyone with a shell as the `frappe` user still reads every tenant's secrets. Production: dedicated host/container, secrets manager |
| SEC-06 tracebacks to callers | Open | **Fixed** | S2 (anonymous), S4 (low-privilege), C7 | Throwaway `ext-test` site still has `allow_error_traceback=1` |
| SEC-07 lockout per shared IP | Open | **Fixed** | U6, U6b, U7, U8, U11 | (a) Per-user lockout lets an attacker lock one known account for 60 s (normal trade-off). (b) The nginx limit does not cover the `cmd=login` route (U11); the app lockout does |
| SEC-08 2FA off | Open | **Fixed for manager roles** | U9, U10, C4 | Enrolment needs working outgoing email. Production needs a real mail service; the POC uses a local catcher |
| SEC-09 backups unencrypted | Open | **Partly fixed** | C5, `backup-restore-hardened.json` | Key still also on the host (Frappe needs it). No off-host copy (no second host here). See SEC-15 |
| SEC-10 restore loses encryption key | Open | **Fixed (runbook tested)** | `backup-restore-hardened.json`: source API key 401 → 200 after key restore | Runbook step must be followed (§6) |
| SEC-11 dependency advisories | Open | Open | Phase 5 §8 | Needs upstream releases; re-audit each upgrade |
| SEC-12 security headers / CSP | Open | **Partly fixed** | H1, H5 | Full Content-Security-Policy not designed (Desk uses inline scripts) |
| SEC-13 cookie / session lifetime | Open | **Fixed** | U5 (HttpOnly, Secure, SameSite, Max-Age 43200 = 12 h) | — |
| SEC-14 76 guest endpoints | Open | Open | S3 | Needs a one-by-one review before public exposure |
| **SEC-15** (new) | — | **Open** | `backup-restore-hardened.json` | With `encrypt_backup=1` the config backup (`*-site_config_backup-enc.json`) is **plain JSON** with the DB password and encryption key, despite its name. Do not copy it off-host as-is; encrypt it separately or keep it in the secrets store |

Totals after hardening:

| Status | Count |
|---|---|
| Mitigated or fixed | 10 |
| Partly fixed | 2 |
| Open | 3 (SEC-11, SEC-14, SEC-15) |

## 5. Things learned that matter for production

1. **Never use `bench start` in production** (see §2). Use supervisor/systemd without `DEV_SERVER`.
2. **Turning on 2FA in System Settings also turns it on for role "All", meaning every user**
   (`frappe/core/doctype/system_settings/system_settings.py:154`). Set the roles explicitly afterwards.
3. **2FA ("OTP App") emails a setup link on first login.** Without outgoing email, users with 2FA cannot log
   in at all. API-key access is not affected.
4. **Password login can arrive as `cmd=login` on any URL** (`frappe/auth.py:135`), including inside a form
   body. A proxy cannot fully rate-limit it. Rely on the app lockout and monitor failed logins.
5. **Redis configs from bench load an ACL file, which overrides `requirepass`.** Put the password in the ACL
   file (hashed). Re-running `bench setup redis` regenerates these files and would undo this.
6. nginx must **overwrite** `X-Forwarded-For` (`$remote_addr`), never append. Frappe trusts the first entry
   (U8 proves spoofing fails).

## 6. Runbook (hardened POC)

**Start.** Run as root. After a container restart MariaDB is down too, and `/run` is cleared, so the socket
directory is recreated each time:

```bash
service mariadb start
```

```bash
mkdir -p /run/frappe && chown frappe:www-data /run/frappe && chmod 2750 /run/frappe
```

```bash
su - frappe -c 'cd ~/frappe-bench && export PATH=/home/frappe/.local/bin:$PATH && umask 027 && (setsid nohup /home/frappe/.local/share/uv/tools/frappe-bench/bin/honcho -f Procfile.hardened start > logs/bench-start.log 2>&1 &)'
```

```bash
nginx
```

Test mail catcher (needed for 2FA enrolment and booking-confirmation emails). It needs Python with `aiosmtpd`;
in this sandbox that is the scratchpad virtual environment:

```bash
(setsid nohup <python-with-aiosmtpd> /home/user/mymark-erp-poc/MyResoPlan/scripts/mailsink.py > /var/log/mymark-poc/mailsink.log 2>&1 &)
```

After installing a new app into the bench, restart honcho. Running workers do not pick up newly installed Python
packages. `ext-test` is not in the nginx allow-list on purpose; it is reached on 127.0.0.1:8000 with a Host header.

**Stop:**

```bash
pkill -TERM -u frappe -f "honcho -f Procfile.hardened"
```

```bash
nginx -s quit
```

**Restore a tenant backup into a new site** (tested 2026-12-19):
1. `bench new-site <new-site> --install-app erpnext --install-app hrms`.
2. `bench --site <new-site> restore <db-enc.sql.gz> --with-public-files <files-enc.tar> --with-private-files <private-files-enc.tar> --encryption-key <key from the secrets store>`.
3. Copy `encryption_key` from the source's `*-site_config_backup*.json` into the new site's `site_config.json`
   (otherwise API keys and encrypted passwords stop working; SEC-10).
4. `chmod 600` the new `site_config.json`.
5. Compare record counts and totals with the source.

**Roll back hardening:**
1. Restore the files from `/root/.mymark-poc/pre-hardening/`.
2. Start with `bench start`.
3. Remove `/etc/nginx/conf.d/myresoplan.conf`.
4. Undo the site settings listed in `hardening-settings.json`.

## 7. Still not done

- Real certificate, public DNS and firewall: the sandbox is local only.
- Off-host backups and a separate key-management service.
- Real outgoing mail service (the POC uses a local catcher).
- Full Content-Security-Policy.
- Review of the 76 guest endpoints.
- Dependency upgrades (need upstream releases).
- Supervisor/systemd units: the POC uses honcho with the same process list.
- Monitoring and alerting on failed logins.
- External penetration test.
- `ext-test` now also has frappe/webshop and frappe/payments (unproven-features phase). They are installed on that
  throwaway site only, and their guest endpoints are not part of the SEC-14 count or review.
