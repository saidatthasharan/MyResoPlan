# Hardened POC deployment files

Used for the Phase 5 security hardening. Details, reasons and the runbook: [`docs/phase-5/hardening.md`](../../docs/phase-5/hardening.md).

| File | Installed as | Purpose |
|---|---|---|
| `Procfile.hardened` | `~frappe/frappe-bench/Procfile.hardened` (started with honcho, not `bench start`) | No `DEV_SERVER`, proxy-aware gunicorn on 127.0.0.1, socket.io on a Unix socket, `umask 027` |
| `nginx-myresoplan.conf` | `/etc/nginx/conf.d/myresoplan.conf` | HTTPS edge: tenant host allow-list, forwarded-header overwrite, login rate limit, security headers, static `/assets` and `/files` serving |
| `nginx-myresoplan-headers.conf` | `/etc/nginx/snippets/myresoplan-headers.conf` | Security headers, included by every location (nginx drops inherited `add_header` lines when a location adds its own) |

No secrets are stored here. The following stay outside the repository:
- Redis passwords: `/root/.mymark-poc/`, plus the bench's `common_site_config.json` and `config/redis_*.acl`.
- The TLS key: `/etc/nginx/ssl/`.
- The backup encryption key: `/root/.mymark-poc/`.

Static serving needs `www-data` in group `frappe`, with `sites/*/private`, `logs` and `config` at mode 700 (see hardening.md rows 15–16).

The self-signed certificate and the 127.0.0.1 bindings are for the sandbox only.
