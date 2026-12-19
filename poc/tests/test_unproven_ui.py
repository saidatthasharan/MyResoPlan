"""Unproven-feature test P8: Frappe HR self-service app in a real (headless) browser, tenant-a, via nginx/HTTPS."""

import json
import os
import secrets
import subprocess
import time
from pathlib import Path

from common import SITES, admin_client
from erpclient import Results

DOMAIN = "fit-gap"
CO = SITES["tenant-a"]["company"]
c = admin_client(DOMAIN, "tenant-a")
c.evidence_file = c.evidence_dir / "unproven_ui_api_log.jsonl"
R = Results(DOMAIN)
RUN = time.strftime("%H%M%S")
shots = c.evidence_dir / "screenshots"
shots.mkdir(exist_ok=True)

first = f"Selfserv{RUN}"
email = f"selfservice.{RUN}@tenant-a.example.com"
pwd = "Syn-" + secrets.token_urlsafe(18)  # never written to disk
c.insert("User", {"email": email, "first_name": first, "user_type": "System User", "send_welcome_email": 0, "roles": [{"role": "Employee"}]})
c.update("User", email, {"new_password": pwd})
emp = c.insert("Employee", {"first_name": first, "last_name": "Synthetic", "gender": "Prefer not to say", "date_of_birth": "1991-03-03",
	"date_of_joining": "2026-01-01", "company": CO, "status": "Active", "user_id": email})

env = {**os.environ, "EMP_USER": email, "EMP_PASS": pwd, "EMP_FIRST": first, "SHOT_DIR": str(shots), "NODE_PATH": "/opt/node22/lib/node_modules"}
p = subprocess.run(["node", str(Path(__file__).parent / "ui" / "hr_selfservice.js")], capture_output=True, text=True, env=env, timeout=300)
try:
	out = json.loads(p.stdout.strip().splitlines()[-1])
except Exception:
	out = {"error": (p.stderr or p.stdout)[-400:]}
(c.evidence_dir / "unproven_ui_browser.json").write_text(json.dumps(out, indent=1))
steps = {s["step"]: s for s in out.get("steps", [])}
ok = ("error" not in out and steps.get("after login", {}).get("shows_first_name") and "/hrms" in steps.get("after login", {}).get("url", "")
	and steps.get("leave applications", {}).get("mentions_leave"))
R.record("P8 Employee self-service app works in a phone-size browser",
	"Employee logs in at /hrms over HTTPS, home shows their name, leave screen opens (screenshots saved)",
	f"employee {emp['name']}; steps={out.get('steps')}; error={out.get('error')}; page_errors={len(out.get('page_errors', []))}", bool(ok))

(c.evidence_dir / "unproven_ui_results.json").write_text(json.dumps(R.rows, indent=2, default=str))
print(f"\nunproven UI: {sum(r['status'] == 'PASS' for r in R.rows)}/{len(R.rows)}")
