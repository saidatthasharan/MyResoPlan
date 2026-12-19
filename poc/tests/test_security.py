"""Phase 5 security tests: tenant isolation, authentication, API access control, sensitive data, configuration.

Run as root on the POC host (reads site DB credentials from site_config.json for the DB-isolation test;
those values are never printed or logged). Synthetic data only.
"""

import base64
import json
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
out = subprocess.run(["redis-cli", "-p", "13000", "--scan"], capture_output=True, text=True).stdout.splitlines()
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

# password policy + lockout on a throwaway user
email = f"poc.lockout.{RUN}@tenant-a.example.com"
A.insert("User", {"email": email, "first_name": "Lockout Test", "user_type": "System User", "send_welcome_email": 0, "roles": [{"role": "Stock User"}]})
weak_denied, detail = False, ""
try:
	A.update("User", email, {"new_password": "12345"})
	detail = "weak password accepted"
except ERPError as e:
	weak_denied, detail = True, (e.body.get("exc_type") if isinstance(e.body, dict) else str(e))
R.record("U4 Password policy rejects weak password", "'12345' refused", str(detail), weak_denied)

good = "Syn-" + secrets.token_urlsafe(18)
A.update("User", email, {"new_password": good})


def login(pwd):
	data = json.dumps({"usr": email, "pwd": pwd}).encode()
	return raw("/api/method/login", "tenant-a.localhost", {"Content-Type": "application/json"}, "POST", data)


st_ok, _, hdrs = login(good)
cookie = hdrs.get("Set-Cookie", "")
sid_flags = {"HttpOnly": "httponly" in cookie.lower(), "Secure": "secure" in cookie.lower(), "SameSite": "samesite" in cookie.lower()}
R.record("U5 Session cookie flags (HTTP POC)", "sid cookie HttpOnly + SameSite; Secure expected only behind HTTPS",
	f"login HTTP {st_ok}; flags={sid_flags}", st_ok == 200 and sid_flags["HttpOnly"] and sid_flags["SameSite"])
email2 = f"poc.lockout2.{RUN}@tenant-a.example.com"
A.insert("User", {"email": email2, "first_name": "Lockout Bystander", "user_type": "System User", "send_welcome_email": 0, "roles": [{"role": "Stock User"}]})
good2 = "Syn-" + secrets.token_urlsafe(18)
A.update("User", email2, {"new_password": good2})
fails = [login("wrong-" + secrets.token_hex(3))[0] for _ in range(11)]
st_after, body_after, _ = login(good)
R.record("U6 Brute-force lockout", "After repeated failures, even the correct password is refused (default: 10 attempts, 60 s)",
	f"failed attempts statuses={sorted(set(fails))}; correct password right after -> HTTP {st_after}", st_after != 200)
log("U6", {"fails": fails, "after": st_after, "body": body_after[:200]})
st_by, body_by, _ = raw("/api/method/login", "tenant-a.localhost", {"Content-Type": "application/json"}, "POST",
	json.dumps({"usr": email2, "pwd": good2}).encode())
log("U7", {"status": st_by, "body": body_by[:200]})
R.record("U7 Lockout is also per IP address (other users from the same IP)",
	"Observation: a different user with the correct password, from the same IP, during the lockout window",
	f"HTTP {st_by}; {'locked' if 'locked' in body_by else 'not locked'} -> per-IP lockout {'CONFIRMED (one attacker behind a shared proxy IP can lock out everyone)' if st_by != 200 else 'not observed'}",
	st_by == 200)

# ============================================================ 3. API access control / sensitive data
u = A.get_doc("User", "poc.accounts@tenant-a.example.com")
leak = {k: u.get(k) for k in ("api_secret", "password", "new_password") if u.get(k) not in (None, "", "*" * len(str(u.get(k))))}
R.record("S1 API never returns password or API secret values", "api_secret/password absent or masked in User read",
	f"fields with real-looking values: {list(leak)}; api_secret shown as {str(u.get('api_secret'))[:3]}...", not leak)

st, body, _ = raw("/api/method/frappe.core.doctype.user.user.sign_up", "tenant-a.localhost", {"Content-Type": "application/json"}, "POST",
	json.dumps({"email": f"guest.{RUN}@example.com", "full_name": "Guest Signup", "redirect_to": ""}).encode())
created = A.exists("User", f"guest.{RUN}@example.com")
R.record("S2 Anonymous self sign-up disabled", "Guest sign_up does not create a user", f"HTTP {st}; user created={created}; body={body[:120]}", not created)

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
sc = {p.parent.name: oct(p.stat().st_mode & 0o777) for p in BENCH.glob("sites/*/site_config.json")}
home_mode = oct(Path("/home/frappe").stat().st_mode & 0o777)
R.record("C1 site_config.json (DB password, encryption key) not world-readable", "mode 600/640",
	f"{sc}; parent /home/frappe mode {home_mode}", all(m in ("0o600", "0o640") for m in sc.values()))
common = json.loads((BENCH / "sites/common_site_config.json").read_text())
R.record("C2 Developer mode off", "developer_mode absent or 0", f"developer_mode={common.get('developer_mode', 'absent')}",
	not common.get("developer_mode"))
R.record("C3 Redis authentication enabled", "use_redis_auth true", f"use_redis_auth={common.get('use_redis_auth')}", bool(common.get("use_redis_auth")))
ss = A.get_doc("System Settings", "System Settings")
R.record("C4 Two-factor authentication enabled", "enable_two_factor_auth = 1", f"enable_two_factor_auth={ss.get('enable_two_factor_auth')}",
	bool(ss.get("enable_two_factor_auth")))
R.record("C5 Backup encryption enabled", "encrypt_backup = 1", f"encrypt_backup={ss.get('encrypt_backup')}", bool(ss.get("encrypt_backup")))
listen = subprocess.run(["ss", "-ltnH"], capture_output=True, text=True).stdout.split("\n")
# port 2024 = the cloud sandbox's own control process (PID 1 /process_api), not part of the ERP stack
public = sorted({l.split()[3] for l in listen if l.strip() and l.split()[3].startswith(("0.0.0.0", "*", "[::]"))} - {"0.0.0.0:2024"})
R.record("C6 No service listens on all interfaces", "All ERP services bound to 127.0.0.1", f"listening on all interfaces: {public}", not public)

R.save()
