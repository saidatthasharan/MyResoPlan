"""Shared helpers for the POC domain tests.

Secrets are read from a directory OUTSIDE the repository
(env MYMARK_POC_SECRETS, default /root/.mymark-poc), never from git.
"""

from __future__ import annotations

import datetime as _dt
import json
import os
from pathlib import Path

from erpclient import ERPClient, ERPError

SECRETS = Path(os.environ.get("MYMARK_POC_SECRETS", "/root/.mymark-poc"))
TODAY = _dt.date.today().isoformat()

SITES = {
	"tenant-a": {"site": "tenant-a.localhost", "company": "Tenant A Manufacturing Ltd", "abbr": "TAM"},
	"tenant-b": {"site": "tenant-b.localhost", "company": "Tenant B Retail Ltd", "abbr": "TBR"},
}


def admin_client(domain: str, tenant: str = "tenant-a") -> ERPClient:
	creds = json.loads((SECRETS / f"{tenant}-admin-api.json").read_text())
	return ERPClient(
		domain, site=SITES[tenant]["site"], key=creds["api_key"], secret=creds["api_secret"], label=f"{tenant}:admin"
	)


def ensure_api_user(admin: ERPClient, domain: str, email: str, roles: list[str], tenant="tenant-a") -> ERPClient:
	"""Create (or reuse) a System User with exactly `roles` and return a client using its own API key.

	Key material is cached in the secrets dir (outside git) so reruns reuse it.
	"""
	if not admin.exists("User", email):
		admin.insert(
			"User",
			{
				"email": email,
				"first_name": email.split("@")[0].replace(".", " ").title(),
				"user_type": "System User",
				"send_welcome_email": 0,
				"roles": [{"role": r} for r in roles],
			},
		)
	else:
		admin.update("User", email, {"roles": [{"role": r} for r in roles]})
	cache = SECRETS / f"{tenant}-user-{email}.json"
	if cache.exists():
		creds = json.loads(cache.read_text())
	else:
		creds = admin.call("frappe.core.doctype.user.user.generate_keys", {"user": email})
		old = os.umask(0o077)
		try:
			cache.write_text(json.dumps(creds))
		finally:
			os.umask(old)
	return ERPClient(
		domain, site=admin.site, key=creds["api_key"], secret=creds["api_secret"], label=f"{tenant}:{email}"
	)


def expect_denied(fn) -> tuple[bool, str]:
	"""Run fn; return (True, detail) if ERPNext refused it (403 PermissionError or a workflow refusal)."""
	try:
		fn()
		return False, "request succeeded (not denied)"
	except ERPError as e:
		body = e.body if isinstance(e.body, dict) else {}
		exc_type = body.get("exc_type", "")
		denied = e.status == 403 or exc_type in ("PermissionError", "WorkflowTransitionError", "WorkflowPermissionError")
		return denied, f"HTTP {e.status} {exc_type}".strip()


def gl_for(client: ERPClient, voucher_type: str, voucher_no: str):
	return client.get_list(
		"GL Entry",
		filters=[["voucher_type", "=", voucher_type], ["voucher_no", "=", voucher_no], ["is_cancelled", "=", 0]],
		fields=["account", "debit", "credit", "party", "voucher_type", "voucher_no"],
		limit=500,
	)


def totals(rows):
	return round(sum(r["debit"] for r in rows), 2), round(sum(r["credit"] for r in rows), 2)


def by_account(rows):
	out: dict[str, float] = {}
	for r in rows:
		out[r["account"]] = round(out.get(r["account"], 0) + r["debit"] - r["credit"], 2)
	return out


def run_report(client: ERPClient, report: str, filters: dict, ignore_prepared_report: bool = False):
	"""Run a query report. Heavy reports (e.g. Stock Balance) are 'prepared reports' that ERPNext
	queues in the background by default; ignore_prepared_report=True runs them synchronously."""
	return client.call("frappe.desk.query_report.run", {"report_name": report, "filters": filters,
		"ignore_prepared_report": ignore_prepared_report})
