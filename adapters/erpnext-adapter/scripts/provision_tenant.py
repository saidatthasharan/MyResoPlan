#!/usr/bin/env python3
"""Provision one ERPNext tenant site for the MyMark adapter, using only the ERPNext REST API.

Run by a MyMark operator with the site's admin API key (read from the secrets directory, outside git).
Idempotent: re-running reuses what exists. Writes new secrets ONLY to the secrets directory (mode 600).

What it does on the tenant site:
  1. Custom Field `mymark_ref` (Data, unique, read-only, no-copy) on Customer, Sales Order and Purchase Order:
     stores the caller's Idempotency-Key, so a retried create returns the same record.
  2. A dedicated API user mymark.adapter@<tenant>.example.com with only the roles the adapter needs,
     and an API key for it  ->  <secrets>/adapter/<tenant>-erp-api.json
  3. A webhook secret  ->  <secrets>/adapter/<tenant>-webhook-secret
     and signed Webhooks (Customer insert/update, Sales Order submit/cancel, Sales Invoice submit)
     pointing at the adapter's /erp/v1/webhooks/<tenant> endpoint.

Usage: provision_tenant.py <tenant> <adapter_webhook_base_url>
  e.g. provision_tenant.py tenant-a http://127.0.0.1:8790
No core ERPNext files are modified; everything is site configuration made through the API.
"""

from __future__ import annotations

import json
import os
import secrets
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parents[2] / "poc" / "tests"))  # reuse the POC's redacting REST client

from common import SECRETS, SITES, admin_client  # noqa: E402

# G3: one narrow custom role instead of Sales User + Stock User + Accounts User + Prepared Report User
# (Accounts User alone could create invoices and journal entries). Only what the adapter's operations need.
ADAPTER_ROLE = "MyMark Adapter"
ROLES = [ADAPTER_ROLE]
ROLE_PERMS = {
	"Customer": ["read", "create", "report"],
	# write: Frappe submits by saving with docstatus=1, so submit alone is refused (found in testing).
	"Sales Order": ["read", "create", "write", "submit", "report"],
	"Sales Invoice": ["read", "report"],
	"Supplier": ["read", "report"],
	# Purchase Order is draft-create only through this adapter; no submit or cancel permission.
	"Purchase Order": ["read", "create", "report"],
	"Company": ["read"],
	"Warehouse": ["read"],
	"UOM": ["read"],
	"Currency": ["read"],
	# read only: the Accounts Receivable Summary report reads journal entries (found in testing).
	"Journal Entry": ["read"],
	"Item": ["read"],
	"Prepared Report": ["read"],
	"Stock Ledger Entry": ["read", "report"],
}
ROLE_REPORTS = ["Stock Balance", "Accounts Receivable Summary"]
PM = "frappe.core.page.permission_manager.permission_manager"


def ensure_adapter_role(c) -> dict:
	"""Create the role and its permission rules through Frappe's own permission-manager API.

	permission_manager.add first copies a doctype's STANDARD rules into Custom DocPerm, so other roles keep
	exactly the rights they had. A report's Custom Role list REPLACES its standard role list, so the standard
	roles are copied in first and the adapter role is added to them.
	"""
	if not c.exists("Role", ADAPTER_ROLE):
		c.insert("Role", {"role_name": ADAPTER_ROLE, "desk_access": 1})
	for dt, ptypes in ROLE_PERMS.items():
		have = c.get_list("Custom DocPerm", filters=[["parent", "=", dt], ["role", "=", ADAPTER_ROLE], ["permlevel", "=", 0]], fields=["name"], limit=1)
		if not have:
			c.call(f"{PM}.add", {"parent": dt, "role": ADAPTER_ROLE, "permlevel": 0})
		for pt in ptypes:
			c.call(f"{PM}.update", {"doctype": dt, "role": ADAPTER_ROLE, "permlevel": 0, "ptype": pt, "value": 1})
	for rep in ROLE_REPORTS:
		existing = c.get_list("Custom Role", filters=[["report", "=", rep]], fields=["name"], limit=1)
		if existing:
			doc = c.get_doc("Custom Role", existing[0]["name"])
			roles = [r["role"] for r in doc.get("roles", [])]
			if ADAPTER_ROLE not in roles:
				c.update("Custom Role", doc["name"], {"roles": [{"role": r} for r in roles + [ADAPTER_ROLE]]})
		else:
			report = c.get_doc("Report", rep)
			standard = [r["role"] for r in report.get("roles", [])]
			c.insert("Custom Role", {"report": rep, "ref_doctype": report.get("ref_doctype"), "roles": [{"role": r} for r in standard + [ADAPTER_ROLE]]})
	return {"role": ADAPTER_ROLE, "doctype_perms": ROLE_PERMS, "reports": ROLE_REPORTS}
EVENTS = [
	# (doctype, docevent, MyMark event name)
	("Supplier", "after_insert", "supplier.created"),
	("Supplier", "on_update", "supplier.updated"),
	("Purchase Order", "on_submit", "purchase_order.submitted"),
	("Purchase Order", "on_cancel", "purchase_order.cancelled"),
	("Supplier", "after_insert", "supplier.created"),
	("Supplier", "on_update", "supplier.updated"),
	("Purchase Order", "on_submit", "purchase_order.submitted"),
	("Purchase Order", "on_cancel", "purchase_order.cancelled"),
	("Customer", "after_insert", "customer.created"),
	("Customer", "on_update", "customer.updated"),
	("Sales Order", "on_submit", "sales_order.submitted"),
	("Sales Order", "on_cancel", "sales_order.cancelled"),
	("Sales Invoice", "on_submit", "sales_invoice.submitted"),
]
REF_DOCTYPES = {"Customer": "customer_type", "Sales Order": "customer", "Purchase Order": "supplier"}


def write_secret(path: Path, text: str) -> None:
	path.parent.mkdir(mode=0o700, exist_ok=True)
	old = os.umask(0o077)
	try:
		path.write_text(text)
	finally:
		os.umask(old)


def main(tenant: str, adapter_base: str) -> None:
	if tenant not in SITES:
		raise SystemExit(f"unknown tenant {tenant}; known: {', '.join(SITES)}")
	c = admin_client("adapter-provision", tenant)
	out = SECRETS / "adapter"
	report: dict[str, object] = {"tenant": tenant, "site": SITES[tenant]["site"]}

	# 1. mymark_ref custom fields
	for dt, after in REF_DOCTYPES.items():
		name = f"{dt}-mymark_ref"
		if not c.exists("Custom Field", name):
			c.insert("Custom Field", {"dt": dt, "fieldname": "mymark_ref", "label": "MyMark Reference", "fieldtype": "Data",
				"unique": 1, "no_copy": 1, "read_only": 1, "insert_after": after, "length": 140,
				"description": "Set by the MyMark ERP adapter (Idempotency-Key of the request that created this record)."})
		report[f"custom_field:{dt}"] = "present"

	# 2. least-privilege adapter role, user + API key
	report["adapter_role"] = ensure_adapter_role(c)
	email = f"mymark.adapter@{tenant}.example.com"
	if not c.exists("User", email):
		c.insert("User", {"email": email, "first_name": "MyMark Adapter", "user_type": "System User", "send_welcome_email": 0,
			"roles": [{"role": r} for r in ROLES]})
	else:
		c.update("User", email, {"roles": [{"role": r} for r in ROLES], "enabled": 1})
	cred_file = out / f"{tenant}-erp-api.json"
	if not cred_file.exists():
		creds = c.call("frappe.core.doctype.user.user.generate_keys", {"user": email})
		write_secret(cred_file, json.dumps({"api_key": creds["api_key"], "api_secret": creds["api_secret"]}))
	report["adapter_user"] = email
	report["roles"] = ROLES

	# 3. webhook secret + signed webhooks
	secret_file = out / f"{tenant}-webhook-secret"
	if not secret_file.exists():
		write_secret(secret_file, secrets.token_urlsafe(32))
	wh_secret = secret_file.read_text().strip()
	url = f"{adapter_base.rstrip('/')}/erp/v1/webhooks/{tenant}"
	hooks = []
	for dt, docevent, event in EVENTS:
		name = f"MyMark Adapter {dt} {docevent}"
		body = {"webhook_doctype": dt, "webhook_docevent": docevent, "enabled": 1, "request_url": url, "request_method": "POST",
			"request_structure": "JSON", "enable_security": 1, "webhook_secret": wh_secret,
			# Frappe sends no Content-Type of its own (webhook.py get_webhook_headers); the adapter requires JSON.
			"webhook_headers": [{"key": "Content-Type", "value": "application/json"}],
			"webhook_json": json.dumps({"event": event, "doctype": dt, "name": "{{ doc.name }}", "modified": "{{ doc.modified }}",
				"mymark_ref": "{{ doc.mymark_ref or '' }}"})}
		if c.exists("Webhook", name):
			c.update("Webhook", name, body)
		else:
			c.insert("Webhook", {"name": name, "__newname": name, **body})
		hooks.append(name)
	report["webhooks"] = hooks
	report["webhook_url"] = url
	print(json.dumps(report, indent=1))


if __name__ == "__main__":
	if len(sys.argv) != 3:
		raise SystemExit(__doc__)
	main(sys.argv[1], sys.argv[2])
