"""POC domain E: Manufacturing (tenant-a). Run: python3 test_manufacturing.py

Chair = 2 wood (@5) + 8 screws (@0.25) -> material cost 12.00 per chair.
Work order for 10 chairs -> consumes 20 wood + 80 screws (120.00) plus 30.00 labour added on the
manufacture entry -> 10 chairs worth 150.00 (15.00 each). The labour posts to the GL
(Dr Stock In Hand 30 / Cr Expenses Included In Valuation 30).
Fresh item codes each run keep expected quantities exact.
"""

import time

from common import SITES, TODAY, admin_client, by_account, ensure_api_user, gl_for, totals
from erpclient import Results

DOMAIN = "manufacturing"
T = SITES["tenant-a"]
CO, AB = T["company"], T["abbr"]
R = Results(DOMAIN)
c = admin_client(DOMAIN)
mfg = ensure_api_user(c, DOMAIN, "poc.manufacturing@tenant-a.example.com", ["Manufacturing User", "Stock User"])

RUN = time.strftime("%H%M%S")
WOOD, SCREW, CHAIR = f"POC-MFG-WOOD-{RUN}", f"POC-MFG-SCREW-{RUN}", f"POC-MFG-CHAIR-{RUN}"
STORES, WIP, FG = f"Stores - {AB}", f"Work In Progress - {AB}", f"Finished Goods - {AB}"
STOCK_ACCT = f"Stock In Hand - {AB}"
LABOUR_ACCT = f"Expenses Included In Valuation - {AB}"


def bin_of(item, wh):
	b = c.get_list("Bin", filters=[["item_code", "=", item], ["warehouse", "=", wh]], fields=["actual_qty", "stock_value", "valuation_rate"])
	return b[0] if b else {"actual_qty": 0, "stock_value": 0, "valuation_rate": 0}


# setup: items + raw material stock ------------------------------------------------------
for code, name, group in ((WOOD, "POC Wood Plank", "Raw Material"), (SCREW, "POC Screw", "Raw Material"), (CHAIR, "POC Chair", "Products")):
	c.insert("Item", {"item_code": code, "item_name": f"{name} {RUN}", "item_group": group, "stock_uom": "Nos",
		"is_stock_item": 1, "valuation_method": "FIFO"})
c.insert_and_submit("Stock Entry", {"stock_entry_type": "Material Receipt", "company": CO, "posting_date": TODAY,
	"items": [{"item_code": WOOD, "qty": 100, "t_warehouse": STORES, "basic_rate": 5},
		{"item_code": SCREW, "qty": 1000, "t_warehouse": STORES, "basic_rate": 0.25}]})

# E1 BOM -------------------------------------------------------------------------------------
bom = None
try:
	bom = c.insert_and_submit("BOM", {"item": CHAIR, "company": CO, "quantity": 1, "is_active": 1, "is_default": 1,
		"rm_cost_as_per": "Valuation Rate",
		"items": [{"item_code": WOOD, "qty": 2}, {"item_code": SCREW, "qty": 8}]})
	ok = bom["docstatus"] == 1 and round(bom["raw_material_cost"], 2) == 12 and round(bom["total_cost"], 2) == 12
	R.record("E1 Bill of Materials", "BOM for 1 chair = 2 wood + 8 screws; material cost 12.00",
		f"{bom['name']} raw_material_cost={bom['raw_material_cost']} total_cost={bom['total_cost']} lines={len(bom['items'])}", ok)
except Exception as e:
	R.error("E1 Bill of Materials", "BOM cost 12", e)

# E2 work order + material requirements -----------------------------------------------------------
wo = None
try:
	wo = mfg.insert_and_submit("Work Order", {"production_item": CHAIR, "bom_no": bom["name"], "company": CO, "qty": 10,
		"source_warehouse": STORES, "wip_warehouse": WIP, "fg_warehouse": FG, "planned_start_date": f"{TODAY} 09:00:00"})
	req = {r["item_code"]: r["required_qty"] for r in wo["required_items"]}
	R.record("E2 Work order (Manufacturing User key)", "WO for 10 chairs submitted", f"{wo['name']} status={wo['status']} qty={wo['qty']}",
		wo["docstatus"] == 1 and wo["qty"] == 10)
	R.record("E3 Material requirements", "Required: 20 wood, 80 screws", f"{req}", req.get(WOOD) == 20 and req.get(SCREW) == 80)
except Exception as e:
	R.error("E2/E3 Work order + requirements", "WO with requirements", e)

# E4 transfer materials to WIP ---------------------------------------------------------------------
se_t = None
try:
	d = mfg.call("erpnext.manufacturing.doctype.work_order.work_order.make_stock_entry",
		{"work_order_id": wo["name"], "purpose": "Material Transfer for Manufacture", "qty": 10})
	se_t = mfg.insert_and_submit("Stock Entry", d)
	wo_now = c.get_doc("Work Order", wo["name"])
	ok = wo_now["material_transferred_for_manufacturing"] == 10 and bin_of(WOOD, WIP)["actual_qty"] == 20 and bin_of(SCREW, WIP)["actual_qty"] == 80
	R.record("E4 Materials transferred to WIP", "20 wood + 80 screws in WIP; WO transferred qty 10",
		f"{se_t['name']}; WO transferred={wo_now['material_transferred_for_manufacturing']}; WIP wood={bin_of(WOOD, WIP)['actual_qty']} screws={bin_of(SCREW, WIP)['actual_qty']}", ok)
except Exception as e:
	R.error("E4 Material transfer", "WIP stocked", e)

# E5 manufacture -> material consumption + finished goods --------------------------------------------
se_m = None
try:
	d = mfg.call("erpnext.manufacturing.doctype.work_order.work_order.make_stock_entry",
		{"work_order_id": wo["name"], "purpose": "Manufacture", "qty": 10})
	d["additional_costs"] = [{"expense_account": LABOUR_ACCT, "description": "POC labour", "amount": 30}]
	se_m = mfg.insert_and_submit("Stock Entry", d)
	wo_now = c.get_doc("Work Order", wo["name"])
	consumed = {i["item_code"]: i["qty"] for i in se_m["items"] if i.get("s_warehouse")}
	produced = [i for i in se_m["items"] if i.get("t_warehouse") and i["item_code"] == CHAIR]
	ok = wo_now["produced_qty"] == 10 and wo_now["status"] == "Completed" and consumed == {WOOD: 20, SCREW: 80} and produced and produced[0]["qty"] == 10
	R.record("E5 Manufacture entry: consumption + finished goods", "Consumes 20 wood + 80 screws from WIP; produces 10 chairs; WO Completed",
		f"{se_m['name']}; consumed={consumed}; produced={produced[0]['qty'] if produced else None}; WO produced={wo_now['produced_qty']} status={wo_now['status']}", ok)
except Exception as e:
	R.error("E5 Manufacture", "completed", e)

# E6 quantities reconcile ---------------------------------------------------------------------------
try:
	q = {"chair FG": bin_of(CHAIR, FG)["actual_qty"], "wood Stores": bin_of(WOOD, STORES)["actual_qty"], "screw Stores": bin_of(SCREW, STORES)["actual_qty"],
		"wood WIP": bin_of(WOOD, WIP)["actual_qty"], "screw WIP": bin_of(SCREW, WIP)["actual_qty"]}
	ok = q == {"chair FG": 10, "wood Stores": 80, "screw Stores": 920, "wood WIP": 0, "screw WIP": 0}
	R.record("E6 Finished goods and raw material quantities reconcile", "FG 10; Stores wood 80, screws 920; WIP empty", f"{q}", ok)
except Exception as e:
	R.error("E6 Quantity reconcile", "quantities", e)

# E7 costing -------------------------------------------------------------------------------------------
try:
	b = bin_of(CHAIR, FG)
	ok = round(b["valuation_rate"], 2) == 15 and round(b["stock_value"], 2) == 150 and round(se_m["total_outgoing_value"], 2) == 120 and round(se_m["total_incoming_value"], 2) == 150
	R.record("E7 Manufacturing costing", "Materials 120.00 + labour 30.00 -> 10 chairs = 150.00 (15.00 each)",
		f"FG rate={b['valuation_rate']} value={b['stock_value']}; entry outgoing={se_m['total_outgoing_value']} incoming={se_m['total_incoming_value']}", ok)
except Exception as e:
	R.error("E7 Costing", "12 per chair", e)

# E8 traceability of material consumption ---------------------------------------------------------------
try:
	sle = c.get_list("Stock Ledger Entry", filters=[["item_code", "=", WOOD], ["is_cancelled", "=", 0]],
		fields=["voucher_no", "warehouse", "actual_qty"], order_by="creation asc", limit=20)
	trail = [(r["voucher_no"], r["warehouse"], r["actual_qty"]) for r in sle]
	cons = [r for r in sle if r["voucher_no"] == se_m["name"]]
	ok = len(sle) == 4 and cons and cons[0]["warehouse"] == WIP and cons[0]["actual_qty"] == -20
	sw = c.get_doc("Stock Entry", se_m["name"])
	ok = ok and sw.get("work_order") == wo["name"]
	R.record("E8 Material consumption traceable", "Wood ledger: receipt +100, transfer -20/+20, consumption -20 from WIP on the Manufacture entry linked to the WO",
		f"{trail}; manufacture entry work_order={sw.get('work_order')}", ok)
except Exception as e:
	R.error("E8 Traceability", "SLE trail", e)

# E9 accounting: manufacturing GL + company-wide stock vs ledger -------------------------------------------
try:
	gl = gl_for(c, "Stock Entry", se_m["name"])
	d, cr = totals(gl)
	bins = c.get_list("Bin", fields=["warehouse", "stock_value"], filters=[["warehouse", "like", f"% - {AB}"]], limit=10000)
	stock_total = round(sum(b["stock_value"] for b in bins), 2)
	all_gl = c.get_list("GL Entry", filters=[["company", "=", CO], ["account", "=", STOCK_ACCT], ["is_cancelled", "=", 0]],
		fields=["account", "debit", "credit"], limit=100000)
	gl_stock = round(by_account(all_gl).get(STOCK_ACCT, 0), 2)
	ba = by_account(gl)
	ok = len(gl) > 0 and d == cr == 30 and ba.get(STOCK_ACCT) == 30 and ba.get(LABOUR_ACCT) == -30 and stock_total == gl_stock
	R.record("E9 Manufacturing reflected in accounting", "Manufacture GL: Dr Stock In Hand 30 / Cr Expenses Included In Valuation 30; total stock value (all bins) = Stock In Hand GL balance",
		f"manufacture GL {ba} (debit={d} credit={cr}, {len(gl)} rows); stock value all warehouses={stock_total}; Stock In Hand GL={gl_stock}", ok)
except Exception as e:
	R.error("E9 Accounting reflection", "stock = GL", e)

R.save()
