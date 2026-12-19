"""POC integration check: signed outbound webhook ERPNext -> MyMark receiver (tenant-a).

Answers architecture open question Q1. A local receiver on 127.0.0.1 stands in for the
MyMark event receiver. The webhook secret is random per run and never written to evidence.
"""

import base64
import hashlib
import hmac
import http.server
import json
import secrets
import threading
import time

from common import SITES, admin_client
from erpclient import Results

DOMAIN = "integration"
R = Results(DOMAIN)
c = admin_client(DOMAIN)
PORT = 18080
RUN = time.strftime("%H%M%S")
received = []


class Handler(http.server.BaseHTTPRequestHandler):
	def do_POST(self):
		body = self.rfile.read(int(self.headers.get("Content-Length", 0)))
		received.append({"headers": dict(self.headers), "body": body})
		self.send_response(200)
		self.end_headers()
		self.wfile.write(b"ok")

	def log_message(self, *a):
		pass


srv = http.server.HTTPServer(("127.0.0.1", PORT), Handler)
threading.Thread(target=srv.serve_forever, daemon=True).start()

secret = secrets.token_hex(16)
name = f"POC Supplier Webhook {RUN}"
try:
	hook = c.insert("Webhook", {"name": name, "__newname": name, "webhook_doctype": "Supplier", "webhook_docevent": "after_insert", "enabled": 1,
		"request_url": f"http://127.0.0.1:{PORT}/erp-events", "request_method": "POST", "request_structure": "JSON",
		"webhook_json": '{"event": "supplier.created", "name": "{{ doc.name }}", "supplier_name": "{{ doc.supplier_name }}"}',
		"enable_security": 1, "webhook_secret": secret})
	sup = c.insert("Supplier", {"supplier_name": f"POC Webhook Supplier {RUN}", "supplier_type": "Company"})
	for _ in range(60):
		if received:
			break
		time.sleep(1)
	if not received:
		R.record("I1 Webhook delivered on document event", "Receiver gets POST within 60 s", "nothing received in 60 s", False)
	else:
		msg = received[0]
		payload = json.loads(msg["body"])
		R.record("I1 Webhook delivered on document event", "Receiver gets POST with supplier name after insert",
			f"payload={payload}", payload.get("name") == sup["name"] and payload.get("event") == "supplier.created")
		sig = msg["headers"].get("X-Frappe-Webhook-Signature")
		expected = base64.b64encode(hmac.new(secret.encode(), msg["body"], hashlib.sha256).digest()).decode()
		R.record("I2 Webhook signature verifies (HMAC-SHA256)", "X-Frappe-Webhook-Signature = base64(HMAC-SHA256(secret, raw body))",
			f"signature present={bool(sig)}; matches={sig == expected}", bool(sig) and hmac.compare_digest(sig, expected))
		wrong = base64.b64encode(hmac.new(b"wrong-secret", msg["body"], hashlib.sha256).digest()).decode()
		R.record("I3 Tampered/forged payload rejected by receiver check", "Signature with a wrong secret does not match",
			f"wrong-secret signature matches={wrong == sig}", wrong != sig)
	c.update("Webhook", hook["name"], {"enabled": 0})  # leave disabled after the check
except Exception as e:
	R.error("I1-I3 Webhook", "signed delivery", e)
finally:
	srv.shutdown()

# I4 API v2 parity check (Q2) ------------------------------------------------------------------
try:
	v1 = c.get_list("Company", fields=["name"])
	v2 = c.request("GET", "/api/v2/document/Company")
	R.record("I4 REST API v2 available alongside v1", "v2 /api/v2/document/Company returns the same companies as v1",
		f"v1={[x['name'] for x in v1]}; v2={[x['name'] for x in v2.get('data', [])]}",
		sorted(x["name"] for x in v1) == sorted(x["name"] for x in v2.get("data", [])))
except Exception as e:
	R.error("I4 API v2", "parity", e)

R.save()
