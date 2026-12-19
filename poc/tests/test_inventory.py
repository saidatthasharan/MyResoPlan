"""POC domain D: Inventory (tenant-a). Run: python3 test_inventory.py

Uses a fresh item code per run so expected quantities/values are exact.
FIFO expectation: receive 100 @ 10 and 50 @ 12, issue 120
  -> issue cost 100*10 + 20*12 = 1,240; remaining 30 @ 12 = 360
Transfer 10 to Stores -> Main 20 (240), Stores 10 (120).
"""

import time

from common import SITES, TODAY, admin_client, by_account, ensure_api_user, expect_denied, gl_for, run_report
from erpclient import Results

DOMAIN = "inventory"
T = SITES["tenant-a"]
CO, AB = T["company"], T["abbr"]
R = Results(DOMAIN)
c = admin_client(DOMAIN)
stock_user = ensure_api_user(c, DOMAIN, "poc.stock@tenant-a.example.com", ["Stock User"])
acc_user = ensure_api_user(c, DOMAIN, "poc.accounts@tenant-a.example.com", ["Accounts User"])

RUN = time.strftime("%H%M%S")
ITEM = f"POC-RM-STEEL-{RUN}"
MAIN = f"POC Main Store - {AB}"
STORES = f"Stores - {AB}"
STOCK_ACCT = f"Stock In Hand - {AB}"

# D1 item + D2 warehouse --------------------------------------------------------
try:
	it = c.insert("Item", {"item_code": ITEM, "item_name": f"POC Steel Sheet {RUN}", "item_group": "Raw Material",
		"stock_uom": "Nos", "is_stock_item": 1, "valuation_method": "FIFO"})
	R.record("D1 Stock item created via API", "Stock item with FIFO valuation",
		f"{it['name']} is_stock_item={it['is_stock_item']} valuation={it['valuation_method']}",
		it["is_stock_item"] == 1 and it["valuation_method"] == "FIFO")
except Exception as e:
	R.error("D1 Stock item created via API", "item", e)

try:
	wh = c.ensure("Warehouse", MAIN, {"warehouse_name": "POC Main Store", "company": CO})
	R.record("D2 Warehouse created via API", f"Warehouse {MAIN} in {CO}", f"{wh['name']} company={wh['company']}",
		wh["name"] == MAIN and wh["company"] == CO)
except Exception as e:
	R.error("D2 Warehouse created via API", "warehouse", e)


def se(client, purpose, rows):
	return client.insert_and_submit("Stock Entry", {"stock_entry_type": purpose, "company": CO, "posting_date": TODAY,
		"set_posting_time": 0, "items": rows})


# D3 receipts (posted by the least-privilege Stock User key) ------------------------
entries = {}
try:
	entries["r1"] = se(stock_user, "Material Receipt", [{"item_code": ITEM, "qty": 100, "t_warehouse": MAIN, "basic_rate": 10}])
	entries["r2"] = se(stock_user, "Material Receipt", [{"item_code": ITEM, "qty": 50, "t_warehouse": MAIN, "basic_rate": 12}])
	ok = entries["r1"]["docstatus"] == 1 and entries["r2"]["docstatus"] == 1 and entries["r1"]["total_incoming_value"] == 1000 and entries["r2"]["total_incoming_value"] == 600
	R.record("D3 Stock receipts (by Stock User API key)", "Receipts 100@10 (1,000) and 50@12 (600) submitted",
		f"{entries['r1']['name']} value={entries['r1']['total_incoming_value']}; {entries['r2']['name']} value={entries['r2']['total_incoming_value']}", ok)
except Exception as e:
	R.error("D3 Stock receipts", "two receipts", e)

# D4 issue -> FIFO valuation ---------------------------------------------------------
try:
	entries["iss"] = se(stock_user, "Material Issue", [{"item_code": ITEM, "qty": 120, "s_warehouse": MAIN}])
	val = entries["iss"]["total_outgoing_value"]
	R.record("D4 Stock issue valued FIFO", "Issue 120 costs 1,240 (100@10 + 20@12)",
		f"{entries['iss']['name']} outgoing value={val}", round(val, 2) == 1240)
except Exception as e:
	R.error("D4 Stock issue valued FIFO", "1,240", e)

# D5 transfer -------------------------------------------------------------------------
try:
	entries["tr"] = se(stock_user, "Material Transfer", [{"item_code": ITEM, "qty": 10, "s_warehouse": MAIN, "t_warehouse": STORES}])
	R.record("D5 Stock transfer between warehouses", "Transfer 10 Main -> Stores at 12 (value 120)",
		f"{entries['tr']['name']} value={entries['tr']['total_outgoing_value']}", round(entries["tr"]["total_outgoing_value"], 2) == 120)
except Exception as e:
	R.error("D5 Stock transfer", "transfer", e)

# D6 quantities + valuation reconcile ---------------------------------------------------
try:
	bins = {b["warehouse"]: b for b in c.get_list("Bin", filters=[["item_code", "=", ITEM]],
		fields=["warehouse", "actual_qty", "stock_value", "valuation_rate"])}
	m, s = bins.get(MAIN, {}), bins.get(STORES, {})
	ok = m.get("actual_qty") == 20 and s.get("actual_qty") == 10 and round(m.get("stock_value", 0), 2) == 240 and round(s.get("stock_value", 0), 2) == 120
	R.record("D6 Stock quantities and valuation reconcile", "Main 20 qty / 240; Stores 10 qty / 120",
		f"Main qty={m.get('actual_qty')} value={m.get('stock_value')}; Stores qty={s.get('actual_qty')} value={s.get('stock_value')}", ok)
except Exception as e:
	R.error("D6 Stock reconcile", "bins", e)

# D7 traceability via Stock Ledger Entries ------------------------------------------------
try:
	sle = c.get_list("Stock Ledger Entry", filters=[["item_code", "=", ITEM], ["is_cancelled", "=", 0]],
		fields=["voucher_no", "warehouse", "actual_qty", "qty_after_transaction", "stock_value_difference"],
		order_by="creation asc", limit=50)
	vouchers = {e["name"] for e in entries.values()}
	traced = {r["voucher_no"] for r in sle}
	net_qty = sum(r["actual_qty"] for r in sle)
	net_val = round(sum(r["stock_value_difference"] for r in sle), 2)
	ok = len(sle) == 5 and traced == vouchers and net_qty == 30 and net_val == 360
	R.record("D7 Inventory movements traceable", "5 ledger entries linked to the 4 vouchers; net qty 30, value 360",
		f"{len(sle)} SLE rows; vouchers match={traced == vouchers}; net qty={net_qty} value={net_val}", ok)
except Exception as e:
	R.error("D7 Traceability", "SLE", e)

# D8 perpetual inventory: stock ledger = general ledger -----------------------------------
try:
	stock_gl = 0.0
	for e in entries.values():
		stock_gl += by_account(gl_for(c, "Stock Entry", e["name"])).get(STOCK_ACCT, 0)
	R.record("D8 Inventory reflected in accounting", f"Net GL movement on {STOCK_ACCT} = stock value 360",
		f"GL net on {STOCK_ACCT} for these entries={round(stock_gl, 2)}", round(stock_gl, 2) == 360)
except Exception as e:
	R.error("D8 Inventory in GL", "360", e)

# D9 inventory report --------------------------------------------------------------------
try:
	sb = run_report(c, "Stock Balance", {"company": CO, "from_date": "2026-01-01", "to_date": TODAY, "item_code": [ITEM]}, ignore_prepared_report=True)  # MultiSelectList filter expects a list
	rows = [r for r in sb["result"] if isinstance(r, dict) and r.get("item_code") == ITEM]
	qty = round(sum(r.get("bal_qty", 0) for r in rows), 3)
	val = round(sum(r.get("bal_val", 0) for r in rows), 2)
	R.record("D9 Stock Balance report", "Total balance qty 30, value 360 across warehouses",
		f"{len(rows)} rows; bal_qty={qty} bal_val={val}", qty == 30 and val == 360)
except Exception as e:
	R.error("D9 Stock Balance report", "30 / 360", e)

# D10 role check: Accounts User may not post stock movements ----------------------------
try:
	denied, detail = expect_denied(lambda: acc_user.insert("Stock Entry", {"stock_entry_type": "Material Receipt",
		"company": CO, "items": [{"item_code": ITEM, "qty": 1, "t_warehouse": MAIN, "basic_rate": 1}]}))
	R.record("D10 Accounts User cannot create Stock Entry", "403 / PermissionError", detail, denied)
except Exception as e:
	R.error("D10 Role check", "denied", e)

R.save()
