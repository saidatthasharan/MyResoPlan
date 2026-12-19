"""Unproven-feature tests (after Phase 6): hotels on ext-test (frappe/hospitality develop + ERPNext).

H1 guest folio -> invoice. The hospitality app has NO folio DocType; its "Create Invoice" button (hotel_room_reservation.js
make_invoice) only pre-fills an unsaved Sales Invoice in the browser from the reservation lines. This test does the same
through the API, adds an extra in-stay charge by hand, submits, and checks the ledger. It records what is missing.
H2 recipe / dish costing. The app has NO recipe DocType; this tests ERPNext's standard BOM used as a recipe.
Reuses setup from test_extensions.py (rooms POC-101/102, package POC-ROOM-STD, customer POC Walk-in Guest). Synthetic data.
"""

import json
import time

from common import SECRETS
from erpclient import ERPClient, Results

DOMAIN = "fit-gap"
creds = json.loads((SECRETS / "ext-test-admin-api.json").read_text())
c = ERPClient(DOMAIN, site="ext-test.localhost", key=creds["api_key"], secret=creds["api_secret"], label="ext-test:admin")
c.evidence_file = c.evidence_dir / "unproven_hotel_api_log.jsonl"
R = Results(DOMAIN)
RUN = time.strftime("%H%M%S")
CO, AB = "Ext Test Co", "ETC"

# H1 folio -> invoice -----------------------------------------------------------------------------------------
try:
	c.ensure("Item", "POC-MINIBAR", {"item_code": "POC-MINIBAR", "item_name": "POC Minibar", "item_group": "Services", "stock_uom": "Nos", "is_stock_item": 0})
	c.ensure("Hotel Room Pricing", "POC Spring 2027", {"name": "POC Spring 2027", "__newname": "POC Spring 2027", "enabled": 1, "currency": "USD",
		"from_date": "2027-02-01", "to_date": "2027-03-31", "items": [{"item": "POC-ROOM-STD", "rate": 120}]})
	day = 1 + int(RUN) % 50  # 2 rooms exist; spread runs over Feb/Mar so earlier runs don't fill the dates
	f = f"2027-02-{day:02d}" if day <= 26 else f"2027-03-{day - 26:02d}"
	t = time.strftime("%Y-%m-%d", time.gmtime(time.mktime(time.strptime(f, "%Y-%m-%d")) + 2 * 86400 + 7200))
	res = c.insert_and_submit("Hotel Room Reservation", {"guest_name": f"Synthetic Guest {RUN}", "customer": "POC Walk-in Guest", "from_date": f,
		"to_date": t, "status": "Booked", "items": [{"item": "POC-ROOM-STD", "qty": 1}]})
	# same steps as the app's make_invoice button, done server-side; minibar is added by hand (no folio to collect it)
	inv_items = [{"item_code": d["item"], "qty": d["qty"], "rate": d["rate"]} for d in res["items"]] + [{"item_code": "POC-MINIBAR", "qty": 3, "rate": 5}]
	inv = c.insert_and_submit("Sales Invoice", {"customer": res["customer"], "company": CO, "posting_date": time.strftime("%Y-%m-%d"),
		"due_date": time.strftime("%Y-%m-%d"), "items": inv_items, "remarks": f"Hotel stay {res['name']}"})
	gl = c.get_list("GL Entry", filters=[["voucher_no", "=", inv["name"]], ["is_cancelled", "=", 0]], fields=["account", "debit", "credit"])
	dr = sum(g["debit"] for g in gl)
	meta = c.get_doc("DocType", "Sales Invoice Item")
	link_fields = [fd["fieldname"] for fd in meta["fields"] if fd.get("options") == "Hotel Room Reservation"]
	res_after = c.get_doc("Hotel Room Reservation", res["name"])
	R.record("H1 Hotel stay invoiced (room nights + extra charge)",
		"2 nights x 120 = 240 + minibar 3 x 5 = 15 -> invoice 255 submitted, GL balanced",
		f"{res['name']} net_total={res['net_total']}; {inv['name']} grand_total={inv['grand_total']}; GL debit={dr} credit={sum(g['credit'] for g in gl)}; "
		f"GAPS: no folio DocType, invoice fields linking to reservation={link_fields or 'none'}, reservation status after invoicing={res_after['status']}",
		res["net_total"] == 240 and inv["grand_total"] == 255 and dr == 255)
except Exception as e:
	R.error("H1 Hotel stay invoice", "255 invoiced", e)

# H2 recipe / dish costing with a BOM -------------------------------------------------------------------------
try:
	c.ensure("UOM", "Kg", {"uom_name": "Kg"})
	ingredients = (("POC-ING-PASTA", "POC Dry Pasta", "Kg", 5.0), ("POC-ING-EGG", "POC Egg", "Nos", 0.25), ("POC-ING-CHEESE", "POC Hard Cheese", "Kg", 20.0))
	for code, name, uom, rate in ingredients:
		c.ensure("Item", code, {"item_code": code, "item_name": name, "item_group": "Raw Material", "stock_uom": uom, "is_stock_item": 1, "valuation_rate": rate})
		c.update("Item", code, {"valuation_rate": rate})
	c.ensure("Item", "POC-DISH-CARBONARA", {"item_code": "POC-DISH-CARBONARA", "item_name": "POC Carbonara", "item_group": "Products",
		"stock_uom": "Nos", "is_stock_item": 1})
	bom = c.insert_and_submit("BOM", {"item": "POC-DISH-CARBONARA", "company": CO, "quantity": 1, "rm_cost_as_per": "Valuation Rate", "is_default": 1,
		"items": [{"item_code": "POC-ING-PASTA", "qty": 0.2}, {"item_code": "POC-ING-EGG", "qty": 2}, {"item_code": "POC-ING-CHEESE", "qty": 0.05}]})
	lines = [(i["item_code"], i["qty"], i["rate"], i["amount"]) for i in bom["items"]]
	R.record("H2 Dish recipe costed from ingredient prices (BOM)", "0.2 kg x 5 + 2 x 0.25 + 0.05 kg x 20 = 2.50 per dish",
		f"{bom['name']} raw_material_cost={bom['raw_material_cost']} total_cost={bom['total_cost']}; lines={lines}",
		abs(bom["total_cost"] - 2.5) < 0.001)
except Exception as e:
	R.error("H2 Dish costing", "2.50", e)

out = c.evidence_dir / "unproven_hotel_results.json"
out.write_text(json.dumps(R.rows, indent=2, default=str))
print(f"\nunproven hotel: {sum(r['status'] == 'PASS' for r in R.rows)}/{len(R.rows)} passed -> {out}")
