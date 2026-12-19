"""Phase 4 native smoke tests for retail (supermarket) and garage-relevant ERPNext features, on tenant-b.

Smoke level only: confirms the native feature runs end to end on v16 with synthetic data.
"""

import time

from common import SITES, TODAY, admin_client, by_account, gl_for
from erpclient import Results

DOMAIN = "fit-gap"
T = SITES["tenant-b"]
CO, AB = T["company"], T["abbr"]
c = admin_client(DOMAIN, tenant="tenant-b")
c.evidence_file = c.evidence_dir / "native_api_log.jsonl"
R = Results(DOMAIN)
RUN = time.strftime("%H%M%S")
STORES = f"Stores - {AB}"
BARCODE = f"20{int(time.time()) % 10**10:010d}"  # synthetic 12-digit code, unique per run

# v16 ships with serial/batch tracking OFF (Stock Settings.enable_serial_and_batch_no_for_item = 0; run 1 finding)
c.update("Stock Settings", "Stock Settings", {"enable_serial_and_batch_no_for_item": 1})
c.ensure("Customer", "POC Retail Walk-in", {"customer_name": "POC Retail Walk-in", "customer_type": "Individual"})

# N1 barcode lookup ------------------------------------------------------------------------
MILK = f"POC-MILK-{RUN}"
try:
	c.insert("Item", {"item_code": MILK, "item_name": f"POC Milk 1L {RUN}", "item_group": "Products", "stock_uom": "Nos",
		"is_stock_item": 1, "has_batch_no": 1, "create_new_batch": 0, "has_expiry_date": 1, "shelf_life_in_days": 10,
		"barcodes": [{"barcode": BARCODE, "barcode_type": ""}], "standard_rate": 2.0})
	hit = c.call("erpnext.stock.utils.scan_barcode", {"search_value": BARCODE})
	R.record("N1 Retail: barcode scan resolves item", f"scan_barcode({BARCODE}) returns {MILK}", f"{hit}", (hit or {}).get("item_code") == MILK)
except Exception as e:
	R.error("N1 Retail: barcode scan", "item found", e)

# N2 batch + expiry stock ---------------------------------------------------------------------
try:
	batch = c.insert("Batch", {"batch_id": f"POC-B-{RUN}", "item": MILK, "manufacturing_date": TODAY, "expiry_date": "2026-12-29"})
	se = c.insert_and_submit("Stock Entry", {"stock_entry_type": "Material Receipt", "company": CO, "posting_date": TODAY,
		"items": [{"item_code": MILK, "qty": 50, "t_warehouse": STORES, "basic_rate": 1.2, "batch_no": batch["name"], "use_serial_batch_fields": 1}]})
	qty = c.call("erpnext.stock.doctype.batch.batch.get_batch_qty", {"batch_no": batch["name"], "warehouse": STORES})
	R.record("N2 Retail: batch with expiry received", "Batch with expiry 2026-12-29 holds 50 in Stores",
		f"{batch['name']} expiry={batch.get('expiry_date')}; {se['name']}; batch qty={qty}", float(qty or 0) == 50)
except Exception as e:
	R.error("N2 Retail: batch with expiry", "50 in batch", e)

# N3 pricing rule promotion ---------------------------------------------------------------------
try:
	# Item Price 2.00 in "Standard Selling" was auto-created from standard_rate on the Item (run 2 finding)
	ip = c.get_list("Item Price", filters=[["item_code", "=", MILK], ["price_list", "=", "Standard Selling"]], fields=["price_list_rate"])
	assert ip and ip[0]["price_list_rate"] == 2.0, ip
	c.insert("Pricing Rule", {"title": f"POC 10% milk {RUN}", "apply_on": "Item Code", "items": [{"item_code": MILK}], "selling": 1,
		"price_or_product_discount": "Price", "rate_or_discount": "Discount Percentage", "discount_percentage": 10, "currency": "USD",
		"company": CO, "valid_from": TODAY})
	si = c.insert("Sales Invoice", {"company": CO, "customer": "POC Retail Walk-in", "posting_date": TODAY, "due_date": TODAY,
		"selling_price_list": "Standard Selling", "update_stock": 0, "items": [{"item_code": MILK, "qty": 5}]})
	it = si["items"][0]
	R.record("N3 Retail: pricing rule discount applied", "List 2.00 less 10% = 1.80 per unit; 5 units = 9.00",
		f"{si['name']} price_list_rate={it['price_list_rate']} rate={it['rate']} pricing_rules={it.get('pricing_rules')} total={si['grand_total']}",
		round(it["rate"], 2) == 1.8 and round(si["grand_total"], 2) == 9.0)
except Exception as e:
	R.error("N3 Retail: pricing rule", "1.80", e)

# N4 POS sale (profile + opening + POS sales invoice updating stock) ------------------------------
try:
	PROFILE = "POC Till 1"
	c.ensure("POS Profile", PROFILE, {"name": PROFILE, "__newname": PROFILE, "company": CO, "currency": "USD", "warehouse": STORES,
		"customer": "POC Retail Walk-in", "selling_price_list": "Standard Selling", "update_stock": 1,
		"write_off_account": f"Write Off - {AB}", "write_off_cost_center": f"Main - {AB}", "write_off_limit": 0,
		"payments": [{"mode_of_payment": "Cash", "default": 1}]})
	if not c.get_list("POS Opening Entry", filters=[["pos_profile", "=", PROFILE], ["status", "=", "Open"], ["docstatus", "=", 1]], fields=["name"]):
		c.insert_and_submit("POS Opening Entry", {"company": CO, "pos_profile": PROFILE, "user": "Administrator", "period_start_date": f"{TODAY} 08:00:00",
			"posting_date": TODAY, "balance_details": [{"mode_of_payment": "Cash", "opening_amount": 100}]})
	pos = c.insert_and_submit("Sales Invoice", {"company": CO, "customer": "POC Retail Walk-in", "is_pos": 1, "pos_profile": PROFILE,
		"posting_date": TODAY, "update_stock": 1, "set_warehouse": STORES,
		"items": [{"item_code": MILK, "qty": 3, "warehouse": STORES, "batch_no": f"POC-B-{RUN}", "use_serial_batch_fields": 1}],
		"payments": [{"mode_of_payment": "Cash", "amount": 5.40}]})
	qty_after = c.call("erpnext.stock.doctype.batch.batch.get_batch_qty", {"batch_no": f"POC-B-{RUN}", "warehouse": STORES})
	ba = by_account(gl_for(c, "Sales Invoice", pos["name"]))
	R.record("N4 Retail: POS sale updates stock and accounts", "3 units at 1.80 = 5.40 paid in cash; batch 50 -> 47; GL posted",
		f"{pos['name']} total={pos['grand_total']} paid={pos.get('paid_amount')} status={pos.get('status')}; batch qty={qty_after}; GL accounts={sorted(ba)}",
		round(pos["grand_total"], 2) == 5.4 and float(qty_after or 0) == 47 and bool(ba))
except Exception as e:
	R.error("N4 Retail: POS sale", "stock + GL", e)

# N5 garage-style service visit + N6 warranty claim -------------------------------------------------
try:
	c.ensure("Sales Person", "POC Technician", {"sales_person_name": "POC Technician", "parent_sales_person": "Sales Team", "is_group": 0})
	c.ensure("Item", "POC-SVC-OILCHANGE", {"item_code": "POC-SVC-OILCHANGE", "item_name": "POC Oil Change Service", "item_group": "Services",
		"stock_uom": "Nos", "is_stock_item": 0})
	mv = c.insert_and_submit("Maintenance Visit", {"customer": "POC Retail Walk-in", "company": CO, "mntc_date": TODAY,
		"maintenance_type": "Unscheduled", "completion_status": "Fully Completed", "status": "Draft",
		"purposes": [{"item_code": "POC-SVC-OILCHANGE", "service_person": "POC Technician", "work_done": "Synthetic: oil and filter replaced",
			"description": "Vehicle reg SYN-0001 (synthetic)"}]})
	R.record("N5 Garage-style: service visit recorded", "Maintenance Visit with technician and work done, submitted",
		f"{mv['name']} docstatus={mv['docstatus']} status={mv.get('status')}", mv["docstatus"] == 1)
	wc = c.insert("Warranty Claim", {"customer": "POC Retail Walk-in", "company": CO, "complaint_date": TODAY, "status": "Open",
		"complaint": "Synthetic: noise after service", "item_code": "POC-SVC-OILCHANGE"})
	R.record("N6 Garage-style: warranty/complaint claim", "Warranty Claim created, status Open", f"{wc['name']} status={wc['status']}", wc["status"] == "Open")
except Exception as e:
	R.error("N5/N6 Garage-style service", "visit + claim", e)

import json as _j
out = c.evidence_dir / "native_results.json"
out.write_text(_j.dumps(R.rows, indent=2, default=str))
print(f"\nnative verticals: {sum(r['status'] == 'PASS' for r in R.rows)}/{len(R.rows)} passed -> {out}")
