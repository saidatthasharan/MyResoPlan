"""Minimal ERPNext REST client for the MyResoPlan POC tests.

Standard library only. Every request/response is appended to an evidence
JSONL file with the Authorization header redacted. Credentials come from
environment variables and are never written to evidence.

Env vars:
  ERP_BASE_URL   e.g. http://127.0.0.1:8000
  ERP_SITE       site name sent as Host header, e.g. tenant-a.localhost
  ERP_API_KEY / ERP_API_SECRET
"""

from __future__ import annotations

import datetime as _dt
import json
import os
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

EVIDENCE_ROOT = Path(__file__).resolve().parent.parent / "evidence"


class ERPError(Exception):
	def __init__(self, status: int, body):
		self.status = status
		self.body = body
		super().__init__(f"HTTP {status}: {str(body)[:500]}")


class ERPClient:
	def __init__(self, domain: str, *, site=None, key=None, secret=None, base_url=None, label=""):
		self.base_url = (base_url or os.environ.get("ERP_BASE_URL", "http://127.0.0.1:8000")).rstrip("/")
		self.site = site or os.environ["ERP_SITE"]
		self.key = key or os.environ.get("ERP_API_KEY")
		self.secret = secret or os.environ.get("ERP_API_SECRET")
		self.label = label or "api"
		self.evidence_dir = EVIDENCE_ROOT / domain
		self.evidence_dir.mkdir(parents=True, exist_ok=True)
		self.evidence_file = self.evidence_dir / "api_log.jsonl"

	# ---- low level -------------------------------------------------------
	def request(self, method: str, path: str, data=None, params=None, extra_headers=None):
		url = self.base_url + path
		if params:
			url += "?" + urllib.parse.urlencode(
				{k: (json.dumps(v) if isinstance(v, (list, dict)) else v) for k, v in params.items()}
			)
		headers = {"Host": self.site, "Accept": "application/json"}
		if self.key and self.secret:
			headers["Authorization"] = f"token {self.key}:{self.secret}"
		if extra_headers:
			headers.update(extra_headers)
		body = None
		if data is not None:
			body = json.dumps(data).encode()
			headers["Content-Type"] = "application/json"
		req = urllib.request.Request(url, data=body, method=method, headers=headers)
		status, payload = None, None
		try:
			with urllib.request.urlopen(req, timeout=120) as resp:
				status = resp.status
				payload = json.loads(resp.read() or b"{}")
		except urllib.error.HTTPError as e:
			status = e.code
			raw = e.read()
			try:
				payload = json.loads(raw)
			except Exception:
				payload = raw.decode(errors="replace")[:2000]
		self._log(method, path, params, data, status, payload, headers)
		if status >= 400:
			raise ERPError(status, payload)
		return payload

	def _log(self, method, path, params, data, status, payload, headers):
		safe_headers = {k: ("<redacted>" if k.lower() == "authorization" else v) for k, v in headers.items()}
		rec = {
			"ts": _dt.datetime.now(_dt.UTC).isoformat(timespec="seconds"),
			"client": self.label,
			"request": {"method": method, "path": path, "params": params, "headers": safe_headers, "body": redact(data)},
			"response": {"status": status, "body": _trim(payload)},
		}
		with self.evidence_file.open("a") as f:
			f.write(json.dumps(rec, default=str) + "\n")

	# ---- helpers ---------------------------------------------------------
	def get_list(self, doctype, filters=None, fields=None, limit=100, order_by=None):
		params = {"limit_page_length": limit}
		if filters is not None:
			params["filters"] = filters
		if fields:
			params["fields"] = fields
		if order_by:
			params["order_by"] = order_by
		return self.request("GET", f"/api/resource/{urllib.parse.quote(doctype)}", params=params)["data"]

	def get_doc(self, doctype, name):
		return self.request(
			"GET", f"/api/resource/{urllib.parse.quote(doctype)}/{urllib.parse.quote(str(name), safe='')}"
		)["data"]

	def insert(self, doctype, doc: dict):
		return self.request("POST", f"/api/resource/{urllib.parse.quote(doctype)}", data=doc)["data"]

	def update(self, doctype, name, values: dict):
		return self.request(
			"PUT", f"/api/resource/{urllib.parse.quote(doctype)}/{urllib.parse.quote(str(name), safe='')}",
			data=values,
		)["data"]

	def submit(self, doctype, name):
		"""Submit an existing draft through the standard whitelisted client method."""
		doc = self.get_doc(doctype, name)
		return self.call("frappe.client.submit", {"doc": doc})

	def insert_and_submit(self, doctype, doc: dict):
		d = self.insert(doctype, doc)
		return self.submit(doctype, d["name"])

	def run_method(self, doctype, name, method, data=None):
		"""Call a whitelisted controller method on a document (POST /api/resource/<dt>/<name>/)."""
		body = dict(data or {})
		body["run_method"] = method
		res = self.request(
			"POST", f"/api/resource/{urllib.parse.quote(doctype)}/{urllib.parse.quote(str(name), safe='')}/", data=body
		)
		return res.get("message", res)

	def call(self, method, data=None):
		res = self.request("POST", f"/api/method/{method}", data=data or {})
		return res.get("message", res)

	def exists(self, doctype, name):
		return bool(self.get_list(doctype, filters={"name": name}, fields=["name"], limit=1))

	def ensure(self, doctype, name, doc: dict):
		"""Insert master data only if missing (re-runnable tests)."""
		if not self.exists(doctype, name):
			return self.insert(doctype, doc)
		return self.get_doc(doctype, name)


SENSITIVE_KEYS = {"api_key", "api_secret", "password", "new_password", "old_password", "pwd", "secret", "token", "webhook_secret",
	# Phase 7 history audit: ERPNext's public booking endpoint returns this (a hash) to guests (SEC-16); keep it out of evidence
	"verification_token"}


def redact(obj):
	"""Recursively blank out credential-like fields before anything is written to evidence."""
	if isinstance(obj, dict):
		return {k: ("<redacted>" if str(k).lower() in SENSITIVE_KEYS else redact(v)) for k, v in obj.items()}
	if isinstance(obj, list):
		return [redact(v) for v in obj]
	return obj


def _trim(payload, limit=6000):
	payload = redact(payload)
	s = json.dumps(payload, default=str)
	if len(s) <= limit:
		return payload
	return {"_truncated": True, "preview": s[:limit]}


class Results:
	"""Collect scenario results; a test is PASS only if its check ran and held."""

	def __init__(self, domain: str):
		self.domain = domain
		self.rows = []

	def record(self, scenario, expected, actual, passed: bool, evidence=""):
		self.rows.append(
			{
				"scenario": scenario,
				"expected": expected,
				"actual": actual,
				"status": "PASS" if passed else "FAIL",
				"evidence": evidence,
			}
		)
		print(f"[{'PASS' if passed else 'FAIL'}] {scenario}: {actual}")

	def error(self, scenario, expected, exc):
		self.rows.append(
			{"scenario": scenario, "expected": expected, "actual": f"ERROR: {exc}", "status": "FAIL", "evidence": ""}
		)
		print(f"[FAIL] {scenario}: ERROR {exc}")

	def save(self):
		out = EVIDENCE_ROOT / self.domain / "results.json"
		out.parent.mkdir(parents=True, exist_ok=True)
		out.write_text(json.dumps(self.rows, indent=2, default=str))
		passed = sum(r["status"] == "PASS" for r in self.rows)
		print(f"\n{self.domain}: {passed}/{len(self.rows)} passed -> {out}")
		return passed, len(self.rows)
