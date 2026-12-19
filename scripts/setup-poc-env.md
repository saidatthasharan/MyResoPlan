# POC environment setup: commands as executed (2026-12-19)

These are the commands that built the POC environment, in order, on Ubuntu 24.04 as root.
They ran successfully one by one in this session. They have **not** been re-run end to end as a
single script, so treat this as a runbook, not an installer. No secrets appear here: passwords are
generated into `/root/.mymark-poc/` (mode 600).

## 1. System packages and MariaDB

```bash
apt-get update && apt-get install -y mariadb-server mariadb-client libmariadb-dev pkg-config build-essential libffi-dev libssl-dev cron xvfb libfontconfig1
```

```bash
cat > /etc/mysql/mariadb.conf.d/99-frappe.cnf <<'EOF'
[mysqld]
character-set-client-handshake = FALSE
character-set-server = utf8mb4
collation-server = utf8mb4_unicode_ci
bind-address = 127.0.0.1
[mysql]
default-character-set = utf8mb4
EOF
mkdir -p /run/mysqld && chown mysql:mysql /run/mysqld && (mysqld_safe >/dev/null 2>&1 &)
```

```bash
umask 077; mkdir -p /root/.mymark-poc; openssl rand -hex 16 > /root/.mymark-poc/db_root_password
P=$(cat /root/.mymark-poc/db_root_password); mariadb -e "ALTER USER 'root'@'localhost' IDENTIFIED VIA mysql_native_password USING PASSWORD('$P') OR unix_socket; FLUSH PRIVILEGES;"
```

## 2. Node 24 (checksum-verified) and the frappe user

```bash
V=v24.24.0; cd /tmp && curl -sSfO https://nodejs.org/dist/$V/node-$V-linux-x64.tar.xz && curl -sSf https://nodejs.org/dist/$V/SHASUMS256.txt | grep "node-$V-linux-x64.tar.xz" | sha256sum -c - && mkdir -p /opt/node24 && tar -xJf node-$V-linux-x64.tar.xz -C /opt/node24 --strip-components=1 && PATH=/opt/node24/bin:$PATH npm i -g yarn@1.22.22
```

```bash
useradd -m -s /bin/bash frappe
install -m 755 "$(command -v uv)" /usr/local/bin/uv
```

In this sandbox, proxy/CA variables were copied into `/home/frappe/.poc-env` (sourced from `.bashrc`) and
`/opt/node24/bin` was added to PATH. A normal environment only needs the PATH line.

## 3. Python 3.14, bench, pinned upstream, bench init (as frappe)

```bash
su - frappe -c 'uv python install 3.14 && uv tool install --python 3.14 frappe-bench'
su - frappe -c 'bash /path/to/MyResoPlan/scripts/fetch-upstream.sh /home/frappe/upstream'
su - frappe -c 'cd ~ && bench init frappe-bench --frappe-path /home/frappe/upstream/frappe --python "$(uv python find 3.14)"'
```

Sandbox only (deviation E2 in `docs/phase-3/poc-report.md`): GitHub tarball downloads were blocked, so
`frappe-ui@85de151a` was cloned with git into `~/vendor/frappe-ui` and referenced as `file:` in the bench copy of
`apps/frappe/island-toolchain/package.json` (and later `apps/hrms/islands/package.json`), with its `yarn.lock` entry removed.
Then:

```bash
su - frappe -c 'cd ~/frappe-bench/apps/frappe/island-toolchain && yarn install --production=false && cd ~/frappe-bench && bench build'
```

## 4. Apps

```bash
su - frappe -c 'cd ~/frappe-bench && bench get-app /home/frappe/upstream/erpnext'
su - frappe -c 'cd ~/frappe-bench && bench get-app --skip-assets /home/frappe/upstream/hrms'
# (sandbox: apply the frappe-ui file: fix to apps/hrms/islands, then)
su - frappe -c 'cd ~/frappe-bench && bench setup requirements hrms && bench build'
printf "frappe\nerpnext\nhrms\n" > /home/frappe/frappe-bench/sites/apps.txt
```

## 5. Services (web on localhost only)

```bash
cd /home/frappe/frappe-bench
sed -i 's#^web: bench serve  --port 8000#web: cd sites \&\& ../env/bin/gunicorn -b 127.0.0.1:8000 -w 2 --timeout 120 frappe.app:application#; s/^watch:/#watch:/' Procfile
su - frappe -c 'cd ~/frappe-bench && (setsid nohup bench start > logs/bench-start.log 2>&1 &)'
```

## 6. Tenant sites, company setup, API keys

```bash
umask 077; for s in tenant-a tenant-b; do openssl rand -hex 16 > /root/.mymark-poc/$s-admin-password; done
for s in tenant-a tenant-b; do
  DBP=$(cat /root/.mymark-poc/db_root_password) AP=$(cat /root/.mymark-poc/$s-admin-password) \
  su frappe -c 'export PATH=/opt/node24/bin:/home/frappe/.local/bin:$PATH; cd ~frappe/frappe-bench && bench new-site '$s'.localhost --db-root-username root --db-root-password "$DBP" --admin-password "$AP" --mariadb-user-host-login-scope=localhost --install-app erpnext --install-app hrms'
done
```

Company setup per site uses `deploy/poc-sites.json`:

```bash
bench --site tenant-a.localhost execute frappe.db.set_single_value --args '["System Settings", "enable_telemetry", 0]'
bench --site tenant-a.localhost execute frappe.desk.page.setup_wizard.setup_wizard.setup_complete --kwargs '{"args": <tenant-a block of deploy/poc-sites.json>}'
bench --site tenant-a.localhost execute frappe.core.doctype.user.user.generate_keys --args '["Administrator"]'   # output saved to /root/.mymark-poc/tenant-a-admin-api.json
```

(repeat for tenant-b)

## 7. Tests

```bash
cd MyResoPlan/poc/tests && ./run_all.sh && python3 test_webhook.py
```

## Hardened mode (Phase 5 follow-up)

After hardening, the stack is no longer started with `bench start`. It runs with honcho and
`deploy/hardened/Procfile.hardened`, behind nginx/HTTPS. Commands, changes and rollback are in
[`docs/phase-5/hardening.md`](../docs/phase-5/hardening.md) §3 and §6.
