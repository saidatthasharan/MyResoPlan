"""Unproven-feature tests (after Phase 6): advanced manufacturing on tenant-a (ERPNext only).

M1 workstation + operation + routing costing in a BOM, M2 job cards + downtime, M3 production plan (MRP) -> material
request + work order, M3b master production schedule pulls demand from sales orders, M4 incoming quality inspection
blocks a bad receipt + non-conformance, M5 subcontracting (PO -> subcontracting order -> send materials -> receipt).
Synthetic data only; item codes carry the run id so reruns don't interfere.
"""

import json
import time


def why(err):
	b = err.body if isinstance(err.body, dict) else {}
	try:
		msgs = [json.loads(m).get("message", "") for m in json.loads(b.get("_server_messages", "[]"))]
	except Exception:
		msgs = []
	return (b.get("exception") or " | ".join(msgs) or str(err))[:160]

from common import SITES, TODAY, admin_client
from erpclient import ERPError, Results

DOMAIN = "fit-gap"
T = SITES["tenant-a"]
CO, AB = T["company"], T["abbr"]
c = admin_client(DOMAIN)
c.evidence_file = c.evidence_dir / "unproven_mfg_api_log.jsonl"
R = Results(DOMAIN)
RUN = time.strftime("%H%M%S")
STORES, WIP, FG = f"Stores - {AB}", f"Work In Progress - {AB}", f"Finished Goods - {AB}"


def item(code, name, stock=1, **extra):
	c.insert("Item", {"item_code": code, "item_name": f"{name} {RUN}", "item_group": "Products" if stock else "Services", "stock_uom": "Nos",
		"is_stock_item": stock, **extra})
	return code


def receive(rows):
	c.insert_and_submit("Stock Entry", {"stock_entry_type": "Material Receipt", "company": CO, "posting_date": TODAY,
		"items": [{"item_code": i, "qty": q, "t_warehouse": STORES, "basic_rate": r} for i, q, r in rows]})


def doc_method(doc, method, args=None):
	res = c.request("POST", "/api/method/run_doc_method", data={"docs": json.dumps(doc), "method": method, "args": json.dumps(args or {})})
	return res


TABLE, TOP, LEG = item(f"POC-TABLE-{RUN}", "POC Table"), item(f"POC-TOP-{RUN}", "POC Table Top"), item(f"POC-LEG-{RUN}", "POC Table Leg")
receive([(TOP, 20, 30), (LEG, 80, 5)])
c.ensure("Customer", "POC Mfg Customer", {"customer_name": "POC Mfg Customer", "customer_type": "Company"})
c.ensure("Supplier", "POC Mfg Supplier", {"supplier_name": "POC Mfg Supplier", "supplier_group": c.get_list("Supplier Group", filters=[["is_group", "=", 0]], fields=["name"], limit=1)[0]["name"]})

# M1 routing costing ------------------------------------------------------------------------------------------
bom = None
try:
	# CFG-03 (run 1 finding): v16 ships with operations/job cards switched OFF; BOMs "with operations" are refused until enabled
	c.update("Manufacturing Settings", "Manufacturing Settings", {"enable_operations_and_job_cards": 1})
	# v16: the hourly rate is the sum of the workstation's operating-cost components (run 2 finding: hour_rate_labour is gone)
	c.ensure("Workstation Operating Component", "POC Labour", {"component_name": "POC Labour"})
	for ws, rate in (("POC Cutting", 60), ("POC Assembly", 40)):
		costs = [{"operating_component": "POC Labour", "operating_cost": rate}]
		c.ensure("Workstation", ws, {"workstation_name": ws, "production_capacity": 1, "workstation_costs": costs})
		c.update("Workstation", ws, {"workstation_costs": costs})
	for op, ws in (("POC Cut", "POC Cutting"), ("POC Assemble", "POC Assembly")):
		c.ensure("Operation", op, {"name": op, "__newname": op, "workstation": ws})
	c.ensure("Routing", "POC Table Routing", {"routing_name": "POC Table Routing", "operations": [
		{"operation": "POC Cut", "workstation": "POC Cutting", "time_in_mins": 30},
		{"operation": "POC Assemble", "workstation": "POC Assembly", "time_in_mins": 15}]})
	bom = c.insert_and_submit("BOM", {"item": TABLE, "company": CO, "quantity": 1, "is_default": 1, "rm_cost_as_per": "Valuation Rate",
		"with_operations": 1, "routing": "POC Table Routing", "items": [{"item_code": TOP, "qty": 1}, {"item_code": LEG, "qty": 4}],
		"operations": [{"operation": "POC Cut", "workstation": "POC Cutting", "time_in_mins": 30},
			{"operation": "POC Assemble", "workstation": "POC Assembly", "time_in_mins": 15}]})
	ops = [(o["operation"], o["time_in_mins"], o["hour_rate"], o["operating_cost"]) for o in bom["operations"]]
	R.record("M1 Routing + workstation rates give the operating cost in the BOM",
		"Cut 30 min @60/h = 30 + Assemble 15 min @40/h = 10 -> operating 40; materials 30 + 4x5 = 50; total 90",
		f"{bom['name']} ops={ops} operating_cost={bom['operating_cost']} raw_material_cost={bom['raw_material_cost']} total_cost={bom['total_cost']}",
		bom["operating_cost"] == 40 and bom["raw_material_cost"] == 50 and bom["total_cost"] == 90)
except Exception as e:
	R.error("M1 Routing costing", "total 90", e)

# M2 job cards + downtime --------------------------------------------------------------------------------------
try:
	wo = c.insert_and_submit("Work Order", {"production_item": TABLE, "bom_no": bom["name"], "company": CO, "qty": 2, "source_warehouse": STORES,
		"wip_warehouse": WIP, "fg_warehouse": FG, "planned_start_date": f"{TODAY} 08:00:00"})
	jcs = c.get_list("Job Card", filters=[["work_order", "=", wo["name"]]], fields=["name", "operation", "for_quantity", "status"], order_by="sequence_id asc")
	jc = c.get_doc("Job Card", jcs[0]["name"])
	# a workstation can't be booked twice at once (run 3 finding: earlier run's job card held the same slot) -> run-unique slot
	import datetime as _dt
	secs = int(RUN[:2]) * 3600 + int(RUN[2:4]) * 60 + int(RUN[4:])
	start = _dt.datetime(2026, 6, 1) + _dt.timedelta(minutes=secs)
	fmt = lambda d: d.strftime("%Y-%m-%d %H:%M:%S")
	c.update("Job Card", jc["name"], {"time_logs": [{"from_time": fmt(start), "to_time": fmt(start + _dt.timedelta(minutes=35)), "completed_qty": 2}]})
	c.submit("Job Card", jc["name"])
	jc = c.get_doc("Job Card", jc["name"])
	wo_ops = {o["operation"]: (o["completed_qty"], o.get("actual_operation_time")) for o in c.get_doc("Work Order", wo["name"])["operations"]}
	op_emp = c.get_list("Employee", filters=[["company", "=", CO], ["status", "=", "Active"]], fields=["name"], limit=1)[0]["name"]
	dt = c.insert("Downtime Entry", {"workstation": "POC Cutting", "operator": op_emp, "from_time": fmt(start + _dt.timedelta(minutes=40)), "to_time": fmt(start + _dt.timedelta(minutes=60)),
		"stop_reason": "Machine malfunction", "remarks": "Synthetic: blade change"})
	R.record("M2 Job cards per operation, time booked, downtime logged",
		"WO for 2 tables -> 2 job cards (Cut, Assemble); Cut job card 35 min, 2 done, submitted -> WO operation shows 2 done; downtime 20 min recorded",
		f"{wo['name']} job cards={[(j['name'], j['operation'], j['for_quantity']) for j in jcs]}; {jc['name']} status={jc['status']} total_time={jc.get('total_time_in_mins')} "
		f"done={jc.get('total_completed_qty')}; WO ops={wo_ops}; {dt['name']} downtime={dt.get('downtime')} min reason={dt['stop_reason']}",
		len(jcs) == 2 and jc["docstatus"] == 1 and jc.get("total_time_in_mins") == 35 and wo_ops.get("POC Cut", (0,))[0] == 2 and round(float(dt.get("downtime") or 0), 2) == 20)
except Exception as e:
	R.error("M2 Job cards + downtime", "2 job cards, downtime 20", e)

# M3 production plan (MRP) --------------------------------------------------------------------------------------
try:
	# fresh raw materials with zero stock so the requirement is exact
	DESK, BOARD, FRAME = item(f"POC-DESK-{RUN}", "POC Desk"), item(f"POC-BOARD-{RUN}", "POC Desk Board"), item(f"POC-FRAME-{RUN}", "POC Desk Frame")
	receive([(BOARD, 2, 25)])  # 2 boards on hand
	dbom = c.insert_and_submit("BOM", {"item": DESK, "company": CO, "quantity": 1, "is_default": 1, "items": [{"item_code": BOARD, "qty": 1, "rate": 25},
		{"item_code": FRAME, "qty": 2, "rate": 15}]})
	pp = c.insert("Production Plan", {"company": CO, "posting_date": TODAY, "get_items_from": "", "for_warehouse": STORES,
		"po_items": [{"item_code": DESK, "bom_no": dbom["name"], "planned_qty": 5, "warehouse": FG, "planned_start_date": f"{TODAY} 09:00:00", "stock_uom": "Nos"}]})
	need = c.call("erpnext.manufacturing.doctype.production_plan.production_plan.get_items_for_material_requests",
		{"doc": json.dumps(pp), "warehouses": json.dumps([{"warehouse": STORES}])})
	req = {r["item_code"]: r["quantity"] for r in need}
	pp = c.update("Production Plan", pp["name"], {"mr_items": need})
	c.submit("Production Plan", pp["name"])
	pp = c.get_doc("Production Plan", pp["name"])
	doc_method(pp, "make_material_request")
	pp = c.get_doc("Production Plan", pp["name"])
	doc_method(pp, "make_work_order")
	wos = c.get_list("Work Order", filters=[["production_plan", "=", pp["name"]]], fields=["name", "qty", "production_item"])
	mrs = c.get_list("Material Request", filters=[["Material Request Item", "production_plan", "=", pp["name"]]], fields=["name", "material_request_type"])
	R.record("M3 Production plan (MRP): net material needs -> purchase request + work order",
		"Plan 5 desks; 2 boards on hand -> need 3 boards + 10 frames; plan raises material request(s) and a work order for 5",
		f"{pp['name']} requirement={req}; material requests={mrs}; work orders={wos}",
		req.get(BOARD) == 3 and req.get(FRAME) == 10 and len(mrs) >= 1 and len(wos) == 1 and wos[0]["qty"] == 5)
except Exception as e:
	R.error("M3 Production plan / MRP", "3 boards + 10 frames, WO 5", e)

# M3b master production schedule ---------------------------------------------------------------------------------
try:
	so = c.insert_and_submit("Sales Order", {"customer": "POC Mfg Customer", "company": CO, "transaction_date": TODAY, "delivery_date": "2027-01-15",
		"items": [{"item_code": TABLE, "qty": 3, "rate": 150, "delivery_date": "2027-01-15", "warehouse": FG}]})
	mps = c.insert("Master Production Schedule", {"company": CO, "posting_date": TODAY, "from_date": TODAY, "to_date": "2027-01-31", "parent_warehouse": f"All Warehouses - {AB}"})
	doc_method(mps, "fetch_sales_orders", {"from_date": TODAY, "to_date": "2027-01-31", "customer": "POC Mfg Customer"})
	mps = c.get_doc("Master Production Schedule", mps["name"])
	doc_method(mps, "get_actual_demand")
	mps = c.get_doc("Master Production Schedule", mps["name"])
	rows = [(i["item_code"], i.get("planned_qty") or i.get("qty"), i.get("delivery_date")) for i in mps.get("items", []) if i["item_code"] == TABLE]
	R.record("M3b Master production schedule captures sales-order demand",
		f"Sales order for 3 tables due 2027-01-15 appears in the MPS demand for {TABLE}",
		f"{so['name']}; {mps['name']} sales orders={[s['sales_order'] for s in mps.get('sales_orders', [])]}; MPS rows for table={rows}",
		so["name"] in [s["sales_order"] for s in mps.get("sales_orders", [])] and bool(rows) and float(rows[0][1] or 0) == 3)
except Exception as e:
	R.error("M3b Master production schedule", "demand 3", e)

# M4 quality inspection + non-conformance --------------------------------------------------------------------------
try:
	c.ensure("Quality Inspection Parameter", "POC Thickness mm", {"parameter": "POC Thickness mm"})
	c.ensure("Quality Inspection Template", "POC Board Incoming", {"quality_inspection_template_name": "POC Board Incoming",
		"item_quality_inspection_parameter": [{"specification": "POC Thickness mm", "numeric": 1, "min_value": 18, "max_value": 22}]})
	PLY = item(f"POC-PLY-{RUN}", "POC Plywood", inspection_required_before_purchase=1, quality_inspection_template="POC Board Incoming")
	pr = c.insert("Purchase Receipt", {"supplier": "POC Mfg Supplier", "company": CO, "posting_date": TODAY,
		"items": [{"item_code": PLY, "qty": 10, "rate": 12, "warehouse": STORES}]})
	try:
		c.submit("Purchase Receipt", pr["name"])
		blocked_no_qi = "submitted without inspection"
	except ERPError as e1:
		blocked_no_qi = "blocked: " + why(e1)

	def qi(reading):
		return c.insert_and_submit("Quality Inspection", {"inspection_type": "Incoming", "reference_type": "Purchase Receipt", "reference_name": pr["name"],
			"item_code": PLY, "sample_size": 2, "inspected_by": "Administrator", "quality_inspection_template": "POC Board Incoming",
			"readings": [{"specification": "POC Thickness mm", "numeric": 1, "min_value": 18, "max_value": 22, "reading_1": str(reading)}]})

	bad = qi(25)
	c.update("Purchase Receipt", pr["name"], {"items": [{**c.get_doc("Purchase Receipt", pr["name"])["items"][0], "quality_inspection": bad["name"]}]})
	try:
		c.submit("Purchase Receipt", pr["name"])
		blocked_bad = "submitted with rejected inspection"
	except ERPError as e2:
		blocked_bad = "blocked: " + why(e2)
	c.ensure("Quality Procedure", "POC Incoming Inspection", {"quality_procedure_name": "POC Incoming Inspection"})
	nc = c.insert("Non Conformance", {"subject": f"Plywood too thick {RUN}", "procedure": "POC Incoming Inspection", "status": "Open",
		"details": f"Synthetic: {bad['name']} reading 25 mm vs 18-22"})
	# one live inspection per receipt row (run 1 finding): the rejected one is cancelled before re-inspecting replaced goods
	c.call("frappe.client.cancel", {"doctype": "Quality Inspection", "name": bad["name"]})
	good = qi(20)
	c.update("Purchase Receipt", pr["name"], {"items": [{**c.get_doc("Purchase Receipt", pr["name"])["items"][0], "quality_inspection": good["name"]}]})
	c.submit("Purchase Receipt", pr["name"])
	pr_after = c.get_doc("Purchase Receipt", pr["name"])
	R.record("M4 Incoming quality inspection blocks bad goods; non-conformance logged",
		"Receipt blocked without inspection; 25 mm reading -> inspection Rejected and receipt still blocked; non-conformance opened; 20 mm -> Accepted, receipt posts",
		f"{pr['name']}: no QI -> {blocked_no_qi}; {bad['name']} status={bad['status']} -> {blocked_bad}; {nc['name']} status={nc['status']}; "
		f"{good['name']} status={good['status']}; receipt docstatus={pr_after['docstatus']}",
		blocked_no_qi.startswith("blocked") and bad["status"] == "Rejected" and blocked_bad.startswith("blocked") and good["status"] == "Accepted"
		and pr_after["docstatus"] == 1 and bool(nc.get("name")))
except Exception as e:
	R.error("M4 Quality inspection", "bad blocked, good posts", e)

# M5 subcontracting ------------------------------------------------------------------------------------------------
try:
	SUBWH = f"POC Subcontractor - {AB}"
	if not c.exists("Warehouse", SUBWH):
		c.insert("Warehouse", {"warehouse_name": "POC Subcontractor", "company": CO, "parent_warehouse": f"All Warehouses - {AB}"})
	PAINTED, PAINT = item(f"POC-PLEG-{RUN}", "POC Painted Leg", is_sub_contracted_item=1), item(f"POC-PAINT-{RUN}", "POC Paint", stock_uom="Litre")
	SERVICE = item(f"POC-PAINTING-{RUN}", "POC Painting Service", stock=0)
	receive([(PAINT, 5, 10)])
	c.insert_and_submit("BOM", {"item": PAINTED, "company": CO, "quantity": 1, "is_default": 1, "items": [{"item_code": LEG, "qty": 1}, {"item_code": PAINT, "qty": 0.1}]})
	po = c.insert_and_submit("Purchase Order", {"supplier": "POC Mfg Supplier", "company": CO, "transaction_date": TODAY, "schedule_date": TODAY,
		"is_subcontracted": 1, "supplier_warehouse": SUBWH, "set_warehouse": STORES,
		"items": [{"item_code": SERVICE, "qty": 10, "rate": 2, "fg_item": PAINTED, "fg_item_qty": 10, "schedule_date": TODAY, "warehouse": STORES}]})
	sco = c.call("erpnext.buying.doctype.purchase_order.purchase_order.make_subcontracting_order", {"source_name": po["name"]})
	sco = c.insert_and_submit("Subcontracting Order", {k: v for k, v in sco.items() if k not in ("name", "__islocal", "__unsaved")})
	supplied = [(s["rm_item_code"], s["required_qty"]) for s in sco.get("supplied_items", [])]
	se = c.call("erpnext.controllers.subcontracting_controller.make_rm_stock_entry", {"subcontract_order": sco["name"]})
	se = c.insert_and_submit("Stock Entry", {k: v for k, v in se.items() if k not in ("name", "__islocal", "__unsaved")})
	scr = c.call("erpnext.subcontracting.doctype.subcontracting_order.subcontracting_order.make_subcontracting_receipt", {"source_name": sco["name"]})
	scr = c.insert_and_submit("Subcontracting Receipt", {k: v for k, v in scr.items() if k not in ("name", "__islocal", "__unsaved")})
	fg_qty = c.get_list("Bin", filters=[["item_code", "=", PAINTED], ["warehouse", "=", STORES]], fields=["actual_qty"])
	sub_left = c.get_list("Bin", filters=[["item_code", "in", [LEG, PAINT]], ["warehouse", "=", SUBWH]], fields=["item_code", "actual_qty"])
	R.record("M5 Subcontracting: materials sent to supplier, finished goods received",
		"PO for painting 10 legs -> subcontracting order needs 10 legs + 1 L paint -> sent to supplier warehouse -> receipt brings 10 painted legs, supplier stock consumed",
		f"{po['name']} -> {sco['name']} supplied={supplied}; {se['name']} ({se.get('stock_entry_type') or se.get('purpose')}); {scr['name']} "
		f"total={scr.get('total')}; painted legs in Stores={fg_qty}; left at supplier={sub_left}",
		sorted(supplied) == sorted([(LEG, 10.0), (PAINT, 1.0)]) and fg_qty and fg_qty[0]["actual_qty"] == 10 and all(b["actual_qty"] == 0 for b in sub_left))
except Exception as e:
	R.error("M5 Subcontracting", "10 painted legs received", e)

out = c.evidence_dir / "unproven_mfg_results.json"
out.write_text(json.dumps(R.rows, indent=2, default=str))
print(f"\nunproven manufacturing: {sum(r['status'] == 'PASS' for r in R.rows)}/{len(R.rows)} passed -> {out}")
