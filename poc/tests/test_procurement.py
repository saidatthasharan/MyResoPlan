"""POC domain C: Procurement (tenant-a). Run: python3 test_procurement.py

Flow: suppliers -> RFQ -> 2 supplier quotations -> PO from cheapest quote ->
approval workflow (buyer submits, manager approves, buyer cannot self-approve) ->
purchase receipt (Stock User) -> purchase invoice (Accounts User) -> reconcile + audit trail.
"""

import time

from common import SITES, TODAY, admin_client, ensure_api_user, expect_denied
from erpclient import Results

DOMAIN = "procurement"
T = SITES["tenant-a"]
CO, AB = T["company"], T["abbr"]
R = Results(DOMAIN)
c = admin_client(DOMAIN)
buyer = ensure_api_user(c, DOMAIN, "poc.buyer@tenant-a.example.com", ["Purchase User"])
manager = ensure_api_user(c, DOMAIN, "poc.purchase.manager@tenant-a.example.com", ["Purchase User", "Purchase Manager"])
stock_user = ensure_api_user(c, DOMAIN, "poc.stock@tenant-a.example.com", ["Stock User"])
acc_user = ensure_api_user(c, DOMAIN, "poc.accounts@tenant-a.example.com", ["Accounts User"])

RUN = time.strftime("%H%M%S")
ITEM = f"POC-RM-BOLT-{RUN}"
WH = f"Stores - {AB}"
S1, S2 = "POC Supplier Alpha", "POC Supplier Beta"

# setup: item, approval workflow ---------------------------------------------------
c.insert("Item", {"item_code": ITEM, "item_name": f"POC Bolt {RUN}", "item_group": "Raw Material",
	"stock_uom": "Nos", "is_stock_item": 1})
for st in ["Draft", "Pending Approval", "Approved", "Rejected"]:
	c.ensure("Workflow State", st, {"workflow_state_name": st})
for ac in ["Submit for Approval", "Approve", "Reject"]:
	c.ensure("Workflow Action Master", ac, {"workflow_action_name": ac})
WF = "POC Purchase Order Approval"
c.ensure("Workflow", WF, {
	"workflow_name": WF, "document_type": "Purchase Order", "is_active": 1, "send_email_alert": 0,
	"workflow_state_field": "workflow_state",
	"states": [
		{"state": "Draft", "doc_status": "0", "allow_edit": "Purchase User", "send_email": 0},
		{"state": "Pending Approval", "doc_status": "0", "allow_edit": "Purchase Manager", "send_email": 0},
		{"state": "Approved", "doc_status": "1", "allow_edit": "Purchase Manager", "send_email": 0},
		{"state": "Rejected", "doc_status": "0", "allow_edit": "Purchase Manager", "send_email": 0},
	],
	"transitions": [
		{"state": "Draft", "action": "Submit for Approval", "next_state": "Pending Approval", "allowed": "Purchase User", "allow_self_approval": 1},
		{"state": "Pending Approval", "action": "Approve", "next_state": "Approved", "allowed": "Purchase Manager", "allow_self_approval": 0},
		{"state": "Pending Approval", "action": "Reject", "next_state": "Rejected", "allowed": "Purchase Manager", "allow_self_approval": 0},
	],
})

# HARDENING (finding SEC-01): with ERPNext default permissions, Purchase User has Submit on
# Purchase Order, and frappe.client.submit moves a Draft PO straight to the first docstatus-1
# workflow state ("Approved"), bypassing approval (reproduced in results-run2.json). A workflow
# does NOT replace role permissions: only the approver role may hold Submit/Cancel.
PM = "frappe.core.page.permission_manager.permission_manager"
perms = c.call(f"{PM}.get_permissions", {"doctype": "Purchase Order"})
for p in perms:
	if p["role"] == "Purchase User" and p.get("permlevel", 0) == 0 and (p.get("submit") or p.get("cancel")):
		c.call(f"{PM}.update", {"doctype": "Purchase Order", "role": "Purchase User", "permlevel": 0, "ptype": "submit", "value": 0})
		c.call(f"{PM}.update", {"doctype": "Purchase Order", "role": "Purchase User", "permlevel": 0, "ptype": "cancel", "value": 0})
perms = c.call(f"{PM}.get_permissions", {"doctype": "Purchase Order"})
pu = [p for p in perms if p["role"] == "Purchase User" and p.get("permlevel", 0) == 0]
R.record("C0 Hardening applied: Purchase User has no Submit/Cancel on PO", "submit=0 and cancel=0 for Purchase User",
	f"{[{k: p.get(k) for k in ('role', 'create', 'write', 'submit', 'cancel')} for p in pu]}",
	bool(pu) and all(not p.get("submit") and not p.get("cancel") for p in pu))

# C1 suppliers ---------------------------------------------------------------------------
try:
	for s in (S1, S2):
		c.ensure("Supplier", s, {"supplier_name": s, "supplier_type": "Company"})
	got = buyer.get_list("Supplier", filters=[["name", "in", [S1, S2]]], fields=["name", "supplier_type"])
	R.record("C1 Supplier management via API", "2 suppliers exist and are readable by the buyer's key",
		f"buyer sees {[g['name'] for g in got]}", len(got) == 2)
except Exception as e:
	R.error("C1 Supplier management", "2 suppliers", e)

# C2 RFQ -------------------------------------------------------------------------------------
rfq = None
try:
	rfq_draft = buyer.insert("Request for Quotation", {
		"company": CO, "transaction_date": TODAY, "schedule_date": TODAY,
		"message_for_supplier": "POC RFQ: please quote for 100 bolts.",
		"suppliers": [{"supplier": S1, "send_email": 0}, {"supplier": S2, "send_email": 0}],
		"items": [{"item_code": ITEM, "qty": 100, "uom": "Nos", "conversion_factor": 1, "warehouse": WH, "schedule_date": TODAY}],
	})
	denied, detail = expect_denied(lambda: buyer.submit("Request for Quotation", rfq_draft["name"]))
	R.record("C2a Buyer drafts RFQ but cannot submit it", "Draft created; submit by Purchase User refused (ERPNext grants RFQ submit to Purchase Manager)",
		f"{rfq_draft['name']} created; submit -> {detail}", denied)
	rfq = manager.submit("Request for Quotation", rfq_draft["name"])
	R.record("C2b Manager submits RFQ", "RFQ for 100 units to 2 suppliers, submitted",
		f"{rfq['name']} docstatus={rfq['docstatus']} suppliers={len(rfq['suppliers'])}", rfq["docstatus"] == 1 and len(rfq["suppliers"]) == 2)
except Exception as e:
	R.error("C2 Request for quotation", "RFQ submitted", e)

# C3 supplier quotations ------------------------------------------------------------------
sqs = {}
try:
	for sup, rate in ((S1, 9.0), (S2, 8.5)):
		sq = buyer.call("erpnext.buying.doctype.request_for_quotation.request_for_quotation.make_supplier_quotation_from_rfq",
			{"source_name": rfq["name"], "for_supplier": sup})
		for it in sq["items"]:
			it["rate"] = rate
		sqs[sup] = buyer.insert_and_submit("Supplier Quotation", sq)
	ok = sqs[S1]["grand_total"] == 900 and sqs[S2]["grand_total"] == 850 and all(
		s["items"][0].get("request_for_quotation") == rfq["name"] for s in sqs.values())
	R.record("C3 Supplier quotations linked to RFQ", "Alpha 900, Beta 850, both linked to the RFQ",
		f"{sqs[S1]['name']}={sqs[S1]['grand_total']}, {sqs[S2]['name']}={sqs[S2]['grand_total']}", ok)
except Exception as e:
	R.error("C3 Supplier quotations", "two quotes", e)

# C4 PO from cheapest quote + approval workflow ---------------------------------------------
po = None
try:
	best = min(sqs.values(), key=lambda s: s["grand_total"])
	po_draft = buyer.call("erpnext.buying.doctype.supplier_quotation.supplier_quotation.make_purchase_order", {"source_name": best["name"]})
	po_draft["schedule_date"] = TODAY
	for it in po_draft["items"]:
		it["schedule_date"] = TODAY
		it["warehouse"] = WH
	po = buyer.insert("Purchase Order", po_draft)
	R.record("C4a Purchase order from cheapest quotation", f"PO to {S2} for 850, workflow state Draft",
		f"{po['name']} supplier={po['supplier']} total={po['grand_total']} state={po.get('workflow_state')}",
		po["supplier"] == S2 and po["grand_total"] == 850 and po.get("workflow_state") == "Draft")

	denied, detail = expect_denied(lambda: buyer.submit("Purchase Order", po["name"]))
	R.record("C4a2 Buyer cannot bypass workflow with direct submit", "frappe.client.submit on PO refused while workflow is active", detail, denied)

	po = buyer.call("frappe.model.workflow.apply_workflow", {"doc": buyer.get_doc("Purchase Order", po["name"]), "action": "Submit for Approval"})
	denied, detail = expect_denied(lambda: buyer.call("frappe.model.workflow.apply_workflow",
		{"doc": buyer.get_doc("Purchase Order", po["name"]), "action": "Approve"}))
	state_after = c.get_doc("Purchase Order", po["name"]).get("workflow_state")
	R.record("C4b Buyer cannot approve own PO", "Approve by Purchase User refused; PO stays Pending Approval",
		f"{detail}; state after attempt={state_after}", denied and state_after == "Pending Approval")

	po = manager.call("frappe.model.workflow.apply_workflow", {"doc": manager.get_doc("Purchase Order", po["name"]), "action": "Approve"})
	R.record("C4c Manager approves PO -> submitted", "workflow_state Approved, docstatus 1",
		f"state={po.get('workflow_state')} docstatus={po['docstatus']}", po.get("workflow_state") == "Approved" and po["docstatus"] == 1)
except Exception as e:
	R.error("C4 PO approval workflow", "approved PO", e)

# C5 purchase receipt (Stock User) ---------------------------------------------------------
pr = None
try:
	prd = stock_user.call("erpnext.buying.doctype.purchase_order.purchase_order.make_purchase_receipt", {"source_name": po["name"]})
	pr = stock_user.insert_and_submit("Purchase Receipt", prd)
	po_now = c.get_doc("Purchase Order", po["name"])
	bins = c.get_list("Bin", filters=[["item_code", "=", ITEM], ["warehouse", "=", WH]], fields=["actual_qty"])
	ok = pr["docstatus"] == 1 and po_now["per_received"] == 100 and bins and bins[0]["actual_qty"] == 100
	R.record("C5 Purchase receipt against PO (Stock User)", "100 received; PO 100% received; stock 100",
		f"{pr['name']}; PO per_received={po_now['per_received']}; stock qty={bins[0]['actual_qty'] if bins else None}", ok)
except Exception as e:
	R.error("C5 Purchase receipt", "received", e)

# C6 purchase invoice (Accounts User) + reconciliation ----------------------------------------
pi = None
try:
	pid = acc_user.call("erpnext.stock.doctype.purchase_receipt.purchase_receipt.make_purchase_invoice", {"source_name": pr["name"]})
	pid["bill_no"] = f"POC-{RUN}"
	pi = acc_user.insert_and_submit("Purchase Invoice", pid)
	po_now = c.get_doc("Purchase Order", po["name"])
	links_ok = all(i.get("purchase_order") == po["name"] and i.get("purchase_receipt") == pr["name"] for i in pi["items"])
	ok = pi["grand_total"] == po_now["grand_total"] == pr["grand_total"] == 850 and po_now["per_billed"] == 100 and links_ok
	R.record("C6 PO, receipt and invoice reconcile", "PO = PR = PI = 850; PO 100% billed; invoice lines link PO and PR",
		f"PO={po_now['grand_total']} PR={pr['grand_total']} PI={pi['grand_total']} ({pi['name']}); per_billed={po_now['per_billed']}; links_ok={links_ok}", ok)
except Exception as e:
	R.error("C6 Reconciliation", "850 everywhere", e)

# C7 API access to purchasing records -------------------------------------------------------
try:
	rows = buyer.get_list("Purchase Order", filters=[["name", "=", po["name"]]], fields=["name", "supplier", "grand_total", "status", "workflow_state"])
	R.record("C7 Purchasing records via API (buyer key)", "PO readable with status and workflow state",
		f"{rows}", bool(rows) and rows[0]["workflow_state"] == "Approved")
except Exception as e:
	R.error("C7 API access", "PO readable", e)

# C8 auditability -----------------------------------------------------------------------------
try:
	po_doc = c.get_doc("Purchase Order", po["name"])
	versions = c.get_list("Version", filters=[["ref_doctype", "=", "Purchase Order"], ["docname", "=", po["name"]]],
		fields=["owner", "creation", "data"], order_by="creation asc", limit=50)
	actors = [v["owner"] for v in versions]
	state_changes = [v["owner"] for v in versions if "workflow_state" in (v.get("data") or "")]
	ok = po_doc["owner"] == buyer_email if (buyer_email := "poc.buyer@tenant-a.example.com") else False
	ok = ok and "poc.purchase.manager@tenant-a.example.com" in state_changes and buyer_email in state_changes
	R.record("C8 Audit trail of PO changes", "Creator = buyer; Version log records workflow changes by buyer and manager",
		f"owner={po_doc['owner']}; {len(versions)} versions; workflow changes by {state_changes}", ok)
except Exception as e:
	R.error("C8 Auditability", "version history", e)

R.save()
