"""Phase 5 security tests: tenant isolation, authentication, API access control, sensitive data, configuration.

Version 2 (hardening re-test): login, cookie, lockout, header and TLS checks go through the hardened edge
(nginx + HTTPS on 127.0.0.1:443, deploy/hardened/). Tenant isolation and API checks still call gunicorn directly
on 127.0.0.1:8000, which tests the application itself. Baseline results before hardening:
poc/evidence/security/results-baseline-before-hardening.json.

Run as root on the POC host (reads site DB credentials from site_config.json for the DB-isolation test;
those values are never printed or logged). Synthetic data only.
"""

import base64
import http.client
import json
import re
import socket
import ssl
import secrets
import subprocess
import time
import urllib.error
import urllib.request
from pathlib import Path

from common import SITES, SECRETS, admin_client, ensure_api_user, expect_denied
from erpclient import ERPClient, ERPError, Results

DOMAIN = "security"
R = Results(DOMAIN)
A = admin_client(DOMAIN, "tenant-a")
B = admin_client(DOMAIN, "tenant-b")
credsA = json.loads((SECRETS / "tenant-a-admin-api.json").read_text())
BENCH = Path("/home/frappe/frappe-bench")
RUN = time.strftime("%H%M%S")


def raw(path, host, headers=None, method="GET", data=None):
	"""Minimal request without the client wrapper, returning (status, body_text)."""
	h = {"Host": host, **(headers or {})}
	req = urllib.request.Request("http://127.0.0.1:8000" + path, method=method, headers=h, data=data)
	try:
		with urllib.request.urlopen(req, timeout=60) as r:
			return r.status, r.read().decode(errors="replace"), dict(r.headers)
	except urllib.error.HTTPError as e:
		return e.code, e.read().decode(errors="replace"), dict(e.headers)


CTX = ssl.create_default_context(cafile="/etc/mymark-poc/myresoplan-poc.crt")


NOVERIFY = ssl._create_unverified_context()  # only for H2: lets the test reach nginx with a name the certificate does not cover


def edge(path, host, headers=None, method="GET", data=None, src="127.0.0.1", ctx=None):
	"""Request through nginx/HTTPS from a chosen loopback source IP. Returns (status|None, body, headers)."""
	ctx = ctx or CTX
	try:
		sock = socket.create_connection(("127.0.0.1", 443), timeout=60, source_address=(src, 0))
		conn = http.client.HTTPSConnection(host, 443, context=ctx, timeout=60)
		conn.sock = ctx.wrap_socket(sock, server_hostname=host)
		conn.request(method, path, body=data, headers={"Host": host, **(headers or {})})
		r = conn.getresponse()
		hdrs = {}
		for k, v in r.getheaders():
			hdrs[k.lower()] = (hdrs[k.lower()] + "\n" + v) if k.lower() in hdrs else v
		return r.status, r.read().decode(errors="replace"), hdrs
	except Exception as e:  # e.g. nginx closes the connection (444) for unknown hosts
		return None, f"{type(e).__name__}", {}


def tokA():
	return {"Authorization": f"token {credsA['api_key']}:{credsA['api_secret']}"}


def log(name, detail):
	with (A.evidence_dir / "raw_requests.jsonl").open("a") as f:
		f.write(json.dumps({"test": name, "detail": detail}) + "\n")


# ============================================================ 1. Tenant isolation
# T1: A's key sent to B's host
st, body, _ = raw("/api/resource/Company", SITES["tenant-b"]["site"], tokA())
log("T1", {"status": st, "body": body[:200]})
R.record("T1 Tenant A API key rejected on tenant B host", "401/403, no tenant B data",
	f"HTTP {st}; tenant B company in body={'Tenant B' in body}", st in (401, 403) and "Tenant B" not in body)

# T2: A's key on A's host but X-Frappe-Site-Name pointing to B (header overrides host in frappe/app.py)
st, body, _ = raw("/api/resource/Company", SITES["tenant-a"]["site"], {**tokA(), "X-Frappe-Site-Name": SITES["tenant-b"]["site"]})
log("T2", {"status": st, "body": body[:200]})
R.record("T2 Site-name header cannot carry A's key into B", "401/403, no tenant B data",
	f"HTTP {st}; tenant B company in body={'Tenant B' in body}", st in (401, 403) and "Tenant B" not in body)

# T3: each admin key sees only its own company
ca = [c["name"] for c in A.get_list("Company", fields=["name"])]
cb = [c["name"] for c in B.get_list("Company", fields=["name"])]
R.record("T3 Each tenant sees only its own data", "A sees only Tenant A company; B only Tenant B",
	f"A sees {ca}; B sees {cb}", ca == [SITES["tenant-a"]["company"]] and cb == [SITES["tenant-b"]["company"]])

# T4: unknown site and path-traversal site names must not resolve to a tenant
results = {}
for label, host, hdr in (("unknown host", "tenant-c.localhost", {}),
		("traversal header", "tenant-a.localhost", {"X-Frappe-Site-Name": "../tenant-b.localhost"}),
		("traversal header 2", "tenant-a.localhost", {"X-Frappe-Site-Name": "tenant-b.localhost/../tenant-a.localhost"})):
	st, body, _ = raw("/api/resource/Company", host, {**tokA(), **hdr})
	results[label] = (st, "Tenant A" in body or "Tenant B" in body)
log("T4", results)
R.record("T4 Unknown / traversal site names do not reach a tenant", "Non-2xx and no company data for every variant",
	f"{results}", all(s >= 400 and not leak for s, leak in results.values()))

# T5: DB isolation: tenant A's DB user cannot read tenant B's database
cfgA = json.loads((BENCH / "sites/tenant-a.localhost/site_config.json").read_text())
cfgB = json.loads((BENCH / "sites/tenant-b.localhost/site_config.json").read_text())
p = subprocess.run(["mariadb", "-h127.0.0.1", f"-u{cfgA['db_user']}", f"-p{cfgA['db_password']}", "-N", "-e",
	f"SELECT name FROM `{cfgB['db_name']}`.`tabCompany`"], capture_output=True, text=True)
own = subprocess.run(["mariadb", "-h127.0.0.1", f"-u{cfgA['db_user']}", f"-p{cfgA['db_password']}", "-N", "-e",
	f"SELECT name FROM `{cfgA['db_name']}`.`tabCompany`"], capture_output=True, text=True)
denied = p.returncode != 0 and ("denied" in p.stderr.lower())
log("T5", {"cross_db_rc": p.returncode, "cross_db_err": p.stderr.strip()[:120].replace(cfgA["db_user"], "<userA>").replace(cfgB["db_name"], "<dbB>"),
	"own_db_rows": own.stdout.strip()})
R.record("T5 Tenant A DB user cannot read tenant B database", "Access denied on B; own DB readable",
	f"cross-DB rc={p.returncode} denied={denied}; own DB returns '{own.stdout.strip()}'", denied and "Tenant A" in own.stdout)

# T6: private files are per site
fname = f"poc-secret-{RUN}.txt"
fdoc = B.insert("File", {"file_name": fname, "is_private": 1, "content": base64.b64encode(b"tenant B private synthetic").decode(), "decode": 1})
url = fdoc["file_url"]
credsB = json.loads((SECRETS / "tenant-b-admin-api.json").read_text())
tokB = {"Authorization": f"token {credsB['api_key']}:{credsB['api_secret']}"}
chk = {
	"B key on B": raw(url, "tenant-b.localhost", tokB)[0],
	"A key on A host": raw(url, "tenant-a.localhost", tokA())[0],
	"A key on B host": raw(url, "tenant-b.localhost", tokA())[0],
	"no auth on B host": raw(url, "tenant-b.localhost")[0],
}
log("T6", chk)
R.record("T6 Private files isolated per tenant", "Only B's key on B's host gets 200; all others non-200",
	f"{url}: {chk}", chk["B key on B"] == 200 and all(v != 200 for k, v in chk.items() if k != "B key on B"))

# T7: shared Redis: cache keys are namespaced per site DB
import os
_redis_env = {**os.environ, "REDISCLI_AUTH": (SECRETS / "redis-cache-password").read_text().strip()}  # password via env, not argv
out = subprocess.run(["redis-cli", "-p", "13000", "--scan"], capture_output=True, text=True, env=_redis_env).stdout.splitlines()
prefixes = {k.split("|")[0] for k in out if "|" in k}
nsA, nsB = cfgA["db_name"] in prefixes, cfgB["db_name"] in prefixes
unprefixed = [k for k in out if "|" not in k]
log("T7", {"keys": len(out), "prefix_count": len(prefixes), "has_A": nsA, "has_B": nsB, "unprefixed_sample": unprefixed[:10]})
R.record("T7 Shared Redis cache namespaced per site", "Keys prefixed with each site's DB name",
	f"{len(out)} keys; A namespace present={nsA}; B namespace present={nsB}; unprefixed keys={len(unprefixed)} {unprefixed[:5]}", nsA and nsB)

# ============================================================ 2. Authentication
st, body, _ = raw("/api/resource/Sales%20Invoice", "tenant-a.localhost")
R.record("U1 No credentials -> protected data refused", "403", f"HTTP {st}", st == 403)
st, body, _ = raw("/api/resource/Company", "tenant-a.localhost", {"Authorization": f"token {credsA['api_key']}:wrong{secrets.token_hex(4)}"})
R.record("U2 Wrong API secret refused", "401", f"HTTP {st}", st == 401)

acc = ensure_api_user(A, DOMAIN, "poc.accounts@tenant-a.example.com", ["Accounts User"])
A.update("User", "poc.accounts@tenant-a.example.com", {"enabled": 0})
try:
	denied, detail = expect_denied(lambda: acc.get_list("Company", fields=["name"]))
	if not denied:
		try:
			acc.get_list("Company", fields=["name"])
		except ERPError as e:
			denied, detail = e.status == 401, f"HTTP {e.status}"
	R.record("U3 Disabled user's API key refused", "401/403", detail, denied or "401" in detail)
finally:
	A.update("User", "poc.accounts@tenant-a.example.com", {"enabled": 1})

# password policy + login tests on throwaway users (all logins go through the hardened edge)
def new_user(prefix, role):
	e = f"{prefix}.{RUN}@tenant-a.example.com"
	A.insert("User", {"email": e, "first_name": prefix.replace("poc.", "").title(), "user_type": "System User", "send_welcome_email": 0, "roles": [{"role": role}]})
	return e


email = new_user("poc.lockout", "Stock User")
weak_denied, detail = False, ""
try:
	A.update("User", email, {"new_password": "12345"})
	detail = "weak password accepted"
except ERPError as e:
	weak_denied, detail = True, (e.body.get("exc_type") if isinstance(e.body, dict) else str(e))
R.record("U4 Password policy rejects weak password", "'12345' refused", str(detail), weak_denied)

good = "Syn-" + secrets.token_urlsafe(18)
A.update("User", email, {"new_password": good})
email2 = new_user("poc.bystander", "Stock User")
good2 = "Syn-" + secrets.token_urlsafe(18)
A.update("User", email2, {"new_password": good2})


def login(usr, pwd, src="127.0.0.1", extra=None):
	return edge("/api/method/login", "tenant-a.localhost", {"Content-Type": "application/json", **(extra or {})}, "POST",
		json.dumps({"usr": usr, "pwd": pwd}).encode(), src)


st_ok, _, hdrs = login(email, good)
sid = next((c for c in hdrs.get("set-cookie", "").split("\n") if c.lower().startswith("sid=")), "")
flags = {f: f.lower() in sid.lower() for f in ("HttpOnly", "Secure", "SameSite")}
m = re.search(r"Max-Age=(\d+)", sid)
max_age = int(m.group(1)) if m else None
R.record("U5 Session cookie over HTTPS", "sid cookie HttpOnly + Secure + SameSite; lifetime <= 12 h",
	f"login HTTP {st_ok}; flags={flags}; Max-Age={max_age}", st_ok == 200 and all(flags.values()) and max_age is not None and max_age <= 43200 + 60)

codes = [login(email, "wrong-" + secrets.token_hex(3), src="127.0.0.4")[0] for _ in range(12)]
R.record("U6 Edge rate-limits login attempts per client", "12 rapid failed logins from one client -> HTTP 429 after the burst",
	f"statuses in order: {codes}", 429 in codes)

# Attacker 127.0.0.2: 11 failed logins that reach Frappe (waiting out the edge rate limit), then the correct password.
statuses, reached, t0 = [], 0, time.time()
while reached < 11 and time.time() - t0 < 180:
	sc_ = login(email, "wrong-" + secrets.token_hex(3), src="127.0.0.2")[0]
	statuses.append(sc_)
	if sc_ == 429:
		time.sleep(6.5)
		continue
	reached += 1
time.sleep(7)
st_lock, body_lock, _ = login(email, good, src="127.0.0.2")
log("U6b", {"attacker_statuses": statuses, "after": st_lock, "body": body_lock[:160]})
R.record("U6b Application lockout after repeated failures", "Correct password refused for the attacked account (10 attempts, 60 s)",
	f"{reached} failures reached Frappe; correct password -> HTTP {st_lock}; locked message={'locked' in body_lock}", st_lock != 200 and "locked" in body_lock)
st_by, body_by, _ = login(email2, good2, src="127.0.0.3")
log("U7", {"status": st_by, "body": body_by[:160]})
R.record("U7 Lockout does not spread to other clients (real client IP used)",
	"Another user from a different client IP logs in during the attacker's lockout window",
	f"bystander from 127.0.0.3 -> HTTP {st_by}", st_by == 200)

st_sp, _, _ = login(email2, good2, src="127.0.0.5", extra={"X-Forwarded-For": "10.9.9.9", "X-Real-IP": "10.9.9.9"})
time.sleep(2)
al = A.get_list("Activity Log", filters={"user": email2, "operation": "Login", "status": "Success"}, fields=["ip_address", "creation"],
	order_by="creation desc", limit=1)
ip_seen = al[0]["ip_address"] if al else None
R.record("U8 Client cannot spoof its IP address through the edge", "Login with forged X-Forwarded-For is recorded with the real client IP",
	f"login HTTP {st_sp}; Activity Log ip_address={ip_seen} (forged 10.9.9.9, real 127.0.0.5)", st_sp == 200 and ip_seen == "127.0.0.5")

email3 = new_user("poc.twofactor", "Accounts Manager")
good3 = "Syn-" + secrets.token_urlsafe(18)
A.update("User", email3, {"new_password": good3})
st_2f, body_2f, h2f = login(email3, good3, src="127.0.0.6")
try:
	keys_2f = sorted(json.loads(body_2f).keys())
except ValueError:
	keys_2f = []
logged_in = "system_user=yes" in h2f.get("set-cookie", "")
tmp_id = json.loads(body_2f).get("tmp_id") if keys_2f else None
st_otp, body_otp, h_otp = edge("/api/method/login", "tenant-a.localhost", {"Content-Type": "application/json"}, "POST",
	json.dumps({"tmp_id": tmp_id, "otp": "000000"}).encode(), src="127.0.0.6")
otp_logged_in = "system_user=yes" in h_otp.get("set-cookie", "")
import mailbox
mails = [m for m in mailbox.mbox("/var/log/mymark-poc/mailsink.mbox") if email3 in str(m.get("To", ""))] if Path("/var/log/mymark-poc/mailsink.mbox").exists() else []
log("U9", {"status": st_2f, "keys": keys_2f, "wrong_otp_status": st_otp, "wrong_otp_body": body_otp[:120], "setup_emails_to_user": len(mails)})
R.record("U9 Two-factor authentication required for privileged roles",
	"Accounts Manager password login stops at a verification step (no session); a wrong code is refused; setup email sent",
	f"HTTP {st_2f}; keys={keys_2f}; session={logged_in}; wrong OTP -> HTTP {st_otp}, session={otp_logged_in}; setup emails captured={len(mails)}",
	"verification" in keys_2f and not logged_in and st_otp != 200 and not otp_logged_in and len(mails) >= 1)
st_nf, _, h_nf = login(email2, good2, src="127.0.0.8")
R.record("U10 Non-privileged users log in without 2FA", "Stock User password login creates a session (2FA limited to manager roles)",
	f"HTTP {st_nf}; session={'sid=' in h_nf.get('set-cookie', '')}", st_nf == 200)

# U11: Frappe also accepts a password login as a `cmd=login` field on ANY path (frappe/auth.py:135), including in a
# form body that nginx cannot inspect, so the edge rate limit does not cover it. The app-level lockout must.
email4 = new_user("poc.cmdlogin", "Stock User")
good4 = "Syn-" + secrets.token_urlsafe(18)
A.update("User", email4, {"new_password": good4})
import urllib.parse


def form_login(usr, pwd, src):
	return edge("/", "tenant-a.localhost", {"Content-Type": "application/x-www-form-urlencoded"}, "POST",
		urllib.parse.urlencode({"cmd": "login", "usr": usr, "pwd": pwd}).encode(), src)


st_before = form_login(email4, good4, "127.0.0.11")[0]
cmd_codes = [form_login(email4, "wrong-" + secrets.token_hex(3), "127.0.0.11")[0] for _ in range(11)]
st_c, body_c, _ = form_login(email4, good4, "127.0.0.11")
time.sleep(62)  # lock interval is 60 s
st_later = form_login(email4, good4, "127.0.0.11")[0]
log("U11", {"before": st_before, "codes": cmd_codes, "right_after": st_c, "after_62s": st_later})
R.record("U11 App lockout also covers the cmd=login route (not rate-limited by nginx)",
	"Correct password works; after 11 failed `POST / cmd=login` (no edge 429) it is refused; works again after the 60 s lock",
	f"before={st_before}; failures={sorted(set(cmd_codes))} (no 429 = edge limit bypassed); right after={st_c} (generic error page); after 62 s={st_later}",
	st_before == 200 and 429 not in cmd_codes and st_c != 200 and st_later == 200)

# ============================================================ 3. API access control / sensitive data
u = A.get_doc("User", "poc.accounts@tenant-a.example.com")
leak = {k: u.get(k) for k in ("api_secret", "password", "new_password") if u.get(k) not in (None, "", "*" * len(str(u.get(k))))}
R.record("S1 API never returns password or API secret values", "api_secret/password absent or masked in User read",
	f"fields with real-looking values: {list(leak)}; api_secret shown as {str(u.get('api_secret'))[:3]}...", not leak)

st, body, _ = edge("/api/method/frappe.core.doctype.user.user.sign_up", "tenant-a.localhost", {"Content-Type": "application/json"}, "POST",
	json.dumps({"email": f"guest.{RUN}@example.com", "full_name": "Guest Signup", "redirect_to": ""}).encode(), src="127.0.0.7")
created = A.exists("User", f"guest.{RUN}@example.com")
R.record("S2 Anonymous self sign-up disabled, no traceback to anonymous caller", "Guest sign_up does not create a user; response has no stack trace",
	f"HTTP {st}; user created={created}; traceback in body={'Traceback' in body}; body={body[:120]}", not created and "Traceback" not in body)

guest_methods = subprocess.run(["grep", "-rhoE", r"@frappe\.whitelist\([^)]*allow_guest\s*=\s*True",
	"--include=*.py", str(BENCH / "apps/frappe/frappe"), str(BENCH / "apps/erpnext/erpnext"), str(BENCH / "apps/hrms/hrms")],
	capture_output=True, text=True).stdout.splitlines()
log("S3", {"guest_whitelisted_count": len(guest_methods)})
R.record("S3 Guest-callable API surface inventoried", "Count of allow_guest=True endpoints in frappe/erpnext/hrms source (for review)",
	f"{len(guest_methods)} decorators with allow_guest=True", True)

# error detail disclosure to an authenticated low-privilege client
stock = ensure_api_user(A, DOMAIN, "poc.stock@tenant-a.example.com", ["Stock User"])
try:
	stock.call("frappe.desk.query_report.run", {"report_name": "Stock Balance", "filters": {"company": SITES["tenant-a"]["company"], "item_code": "X"},
		"ignore_prepared_report": True})
	R.record("S4 Server errors do not expose tracebacks", "500 body without stack trace", "no error raised", True)
except ERPError as e:
	has_tb = isinstance(e.body, dict) and "Traceback" in str(e.body.get("exc", ""))
	R.record("S4 Server errors do not expose tracebacks", "500 body without stack trace / file paths",
		f"HTTP {e.status}; traceback with file paths in response={has_tb}", not has_tb)

# ============================================================ 4. Configuration
secret_files = [BENCH / "sites/common_site_config.json", *BENCH.glob("sites/*/site_config.json"), *BENCH.glob("config/redis_*.acl"),
	*BENCH.glob("sites/*/private/backups/*")]
loose = {str(p.relative_to(BENCH)): oct(p.stat().st_mode & 0o777) for p in secret_files if p.is_file() and p.stat().st_mode & 0o007}
R.record("C1 Config files and backups not readable by other users", "No world permission bits on site configs, common config, Redis ACLs, backups",
	f"{len(secret_files)} files checked; with world bits: {loose or 'none'}", not loose)
common = json.loads((BENCH / "sites/common_site_config.json").read_text())
R.record("C2 Developer mode off", "developer_mode absent or 0", f"developer_mode={common.get('developer_mode', 'absent')}",
	not common.get("developer_mode"))
noauth = {port: subprocess.run(["redis-cli", "-p", port, "ping"], capture_output=True, text=True).stdout.strip() for port in ("11000", "13000")}
R.record("C3 Redis requires authentication", "Unauthenticated PING refused on queue (11000) and cache (13000)",
	f"{noauth}", all("NOAUTH" in v for v in noauth.values()))
ss = A.get_doc("System Settings", "System Settings")
roles2fa = {r: A.get_doc("Role", r).get("two_factor_auth") for r in ("System Manager", "Accounts Manager", "HR Manager")}
R.record("C4 Two-factor authentication enabled for privileged roles", "enable_two_factor_auth = 1 and set on System/Accounts/HR Manager (behaviour: U9)",
	f"enable_two_factor_auth={ss.get('enable_two_factor_auth')}; roles={roles2fa}", bool(ss.get("enable_two_factor_auth")) and all(roles2fa.values()))
dbs = sorted(BENCH.glob("sites/tenant-a.localhost/private/backups/*database*"), key=lambda p: p.stat().st_mtime)
newest = dbs[-1] if dbs else None
ftype = subprocess.run(["file", "-b", str(newest)], capture_output=True, text=True).stdout.strip() if newest else "no backup"
R.record("C5 Backups encrypted", "encrypt_backup = 1 and the newest tenant-a database backup is encrypted",
	f"encrypt_backup={ss.get('encrypt_backup')}; {newest.name if newest else None}: {ftype[:50]}", bool(ss.get("encrypt_backup")) and "encrypted" in ftype)
listen = subprocess.run(["ss", "-ltnH"], capture_output=True, text=True).stdout.split("\n")
# port 2024 = the cloud sandbox's own control process (PID 1 /process_api), not part of the ERP stack
public = sorted({l.split()[3] for l in listen if l.strip() and l.split()[3].startswith(("0.0.0.0", "*", "[::]"))} - {"0.0.0.0:2024"})
R.record("C6 No service listens on all interfaces", "All ERP services bound to 127.0.0.1 or a Unix socket", f"listening on all interfaces: {public}", not public)
R.record("C7 Error tracebacks disabled for system users", "System Settings allow_error_traceback = 0", f"allow_error_traceback={ss.get('allow_error_traceback')}",
	not ss.get("allow_error_traceback"))
hr = A.get_doc("HR Settings", "HR Settings")
R.record("C8 Self leave approval prevented", "HR Settings prevent_self_leave_approval = 1", f"prevent_self_leave_approval={hr.get('prevent_self_leave_approval')}",
	bool(hr.get("prevent_self_leave_approval")))

# ============================================================ 5. Edge (nginx / HTTPS)
st, _, h = edge("/login", "tenant-a.localhost")
want = ("x-frame-options", "strict-transport-security", "x-content-type-options", "referrer-policy", "content-security-policy")
missing = [k for k in want if k not in h]
R.record("H1 Security headers on HTTPS responses", "X-Frame-Options, HSTS, X-Content-Type-Options, Referrer-Policy, CSP (frame-ancestors)",
	f"HTTP {st}; missing={missing or 'none'}; server={h.get('server')}", st == 200 and not missing)
st, body, _ = edge("/api/resource/Company", "tenant-c.localhost", tokA(), ctx=NOVERIFY)
R.record("H2 Unknown host name refused at the edge", "nginx closes the connection without an HTTP response (444), even with certificate checks off",
	f"status={st}; {body[:40]}", st is None and "SSL" not in body)
p = subprocess.run(["curl", "-s", "-o", "/dev/null", "-w", "%{http_code} %{redirect_url}", "-H", "Host: tenant-a.localhost", "http://127.0.0.1/login"],
	capture_output=True, text=True).stdout
R.record("H3 Plain HTTP redirected to HTTPS", "301 to https://", p, p.startswith("301 https://"))
tls = {}
for v in ("-tls1_1", "-tls1_2"):
	q = subprocess.run(["openssl", "s_client", v, "-connect", "127.0.0.1:443", "-servername", "tenant-a.localhost"], input="", capture_output=True, text=True, timeout=30)
	tls[v] = "handshake ok" if "BEGIN CERTIFICATE" in q.stdout or "Cipher is" in q.stdout and "(NONE)" not in q.stdout else "refused"
R.record("H4 Old TLS versions refused", "TLS 1.1 refused, TLS 1.2 accepted", f"{tls}", tls["-tls1_1"] == "refused" and tls["-tls1_2"] == "handshake ok")

# H5-H8 added with the static-asset fix (unproven-features phase): nginx now serves /assets and /files itself
import os as _os
js = sorted(f for f in _os.listdir("/home/frappe/frappe-bench/sites/assets/frappe/dist/js") if f.endswith(".js"))[0]
st, _, h = edge(f"/assets/frappe/dist/js/{js}", "tenant-a.localhost")
R.record("H5 Static assets served by nginx with security headers", "200, JavaScript content type, nosniff + HSTS present",
	f"/assets/frappe/dist/js/{js}: HTTP {st} type={h.get('content-type')} nosniff={'x-content-type-options' in h} hsts={'strict-transport-security' in h}",
	st == 200 and "javascript" in (h.get("content-type") or "") and "x-content-type-options" in h and "strict-transport-security" in h)
probes = ["/assets../apps.txt", "/assets/../apps.txt", "/assets/%2e%2e/common_site_config.json", "/assets/..%2fcommon_site_config.json",
	"/files/../site_config.json", "/files/%2e%2e/site_config.json"]
res = {}
for pth in probes:
	st, body, _ = edge(pth, "tenant-a.localhost")
	res[pth] = (st, "LEAK" if ("redis" in body or "db_password" in body or "db_name" in body) else "clean")
R.record("H6 Path traversal through /assets and /files refused", "No probe returns 200 or any config content",
	f"{res}", all(v[0] != 200 and v[1] == "clean" for v in res.values()))
st, _, _ = edge("/private/files/poc-restore-check.txt", "tenant-a.localhost")
R.record("H7 Private file needs a login", "Anonymous request for a private file is refused (403)", f"HTTP {st}", st == 403)
www = {}
for label, path in (("asset", f"/home/frappe/frappe-bench/sites/assets/frappe/dist/js/{js}"), ("common_site_config", "/home/frappe/frappe-bench/sites/common_site_config.json"),
		("site_config", "/home/frappe/frappe-bench/sites/tenant-a.localhost/site_config.json"), ("private dir", "/home/frappe/frappe-bench/sites/tenant-a.localhost/private/files/poc-restore-check.txt"),
		("logs", "/home/frappe/frappe-bench/logs/bench-start.log")):
	www[label] = "readable" if subprocess.run(["su", "-s", "/bin/sh", "www-data", "-c", f"test -r '{path}'"]).returncode == 0 else "denied"
R.record("H8 Web server account can read assets but not configs, private files or logs", "asset readable; every other path denied",
	f"{www}", www["asset"] == "readable" and all(v == "denied" for k, v in www.items() if k != "asset"))
st, body, _ = edge("/api/resource/Company", "tenant-a.localhost", {**tokA(), "X-Frappe-Site-Name": "tenant-b.localhost"})
R.record("T8 Client-supplied site header overwritten at the edge", "Request to tenant-a host with header naming tenant-b is served as tenant-a",
	f"HTTP {st}; body={body[:80]}", st == 200 and "Tenant A" in body)

R.save()
