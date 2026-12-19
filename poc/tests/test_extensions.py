"""Phase 4 smoke test of extension apps on a separate throwaway site (ext-test.localhost).

- frappe/education  version-16 @ 322c01dc (official, v16 branch)
- frappe/hospitality develop   @ 2003ff8d (last commit 2023-02-16, no v16 branch)

A smoke test shows the main records can be created and core logic runs on ERPNext v16.
It is NOT a full functional validation of either app. Synthetic data only.
"""

import json
import time
from pathlib import Path

from common import SECRETS, by_account, gl_for
from erpclient import ERPClient, ERPError, Results

DOMAIN = "fit-gap"
creds = json.loads((SECRETS / "ext-test-admin-api.json").read_text())
c = ERPClient(DOMAIN, site="ext-test.localhost", key=creds["api_key"], secret=creds["api_secret"], label="ext-test:admin")
c.evidence_file = c.evidence_dir / "extensions_api_log.jsonl"
R = Results(DOMAIN)
R_out = Path(c.evidence_dir) / "extensions_results.json"
CO, AB = "Ext Test Co", "ETC"
RUN = time.strftime("%H%M%S")

# ----------------------------------------------------------------------------- Education
try:
	c.ensure("Academic Year", "POC 2026-27", {"academic_year_name": "POC 2026-27", "year_start_date": "2026-06-01", "year_end_date": "2027-05-31"})
	c.ensure("Program", "POC Grade 5", {"program_name": "POC Grade 5"})
	stu = c.insert("Student", {"first_name": "Synthetic", "last_name": f"Student {RUN}", "student_email_id": f"student.{RUN}@school.example.com",
		"date_of_birth": "2015-01-01"})
	enr = c.insert_and_submit("Program Enrollment", {"student": stu["name"], "program": "POC Grade 5", "academic_year": "POC 2026-27",
		"enrollment_date": "2026-06-01"})
	R.record("X1 Education: student + program enrollment", "Student created and enrolled (submitted)",
		f"{stu['name']}; {enr['name']} docstatus={enr['docstatus']}", enr["docstatus"] == 1)
except Exception as e:
	R.error("X1 Education: student + program enrollment", "enrolled", e)

try:
	c.ensure("Fee Category", "POC Tuition", {"category_name": "POC Tuition"})
	fs = c.insert_and_submit("Fee Structure", {"program": "POC Grade 5", "academic_year": "POC 2026-27", "company": CO,
		"receivable_account": f"Debtors - {AB}", "income_account": f"Service - {AB}", "cost_center": f"Main - {AB}",
		"components": [{"fees_category": "POC Tuition", "amount": 1000}]})
	fee = c.insert_and_submit("Fees", {"student": stu["name"], "company": CO, "posting_date": "2026-12-19", "due_date": "2026-12-31",
		"program_enrollment": enr["name"], "program": "POC Grade 5", "academic_year": "POC 2026-27", "fee_structure": fs["name"],
		"receivable_account": f"Debtors - {AB}", "income_account": f"Service - {AB}", "cost_center": f"Main - {AB}",
		"components": [{"fees_category": "POC Tuition", "amount": 1000}]})
	ba = by_account(gl_for(c, "Fees", fee["name"]))
	R.record("X2 Education: fee posting to accounts", "Fees 1,000 submitted; GL Dr Debtors 1,000 / Cr Service 1,000",
		f"{fee['name']} grand_total={fee.get('grand_total')} outstanding={fee.get('outstanding_amount')}; GL {ba}",
		ba.get(f"Debtors - {AB}") == 1000 and ba.get(f"Service - {AB}") == -1000)
except Exception as e:
	R.error("X2 Education: fee posting to accounts", "GL 1,000", e)

try:
	# Education requires a company default holiday list (run 2) and a Student Group or Course Schedule (run 1)
	if not c.exists("Holiday List", "POC School Holidays 2026"):
		c.insert("Holiday List", {"holiday_list_name": "POC School Holidays 2026", "from_date": "2026-01-01", "to_date": "2026-12-31",
			"holidays": [{"holiday_date": "2026-12-25", "description": "Christmas"}]})
	c.update("Company", CO, {"default_holiday_list": "POC School Holidays 2026"})
	sg = c.insert("Student Group", {"student_group_name": f"POC Grade 5 Batch {RUN}", "group_based_on": "Batch", "program": "POC Grade 5",
		"academic_year": "POC 2026-27", "students": [{"student": stu["name"], "active": 1}]})
	att = c.insert_and_submit("Student Attendance", {"student": stu["name"], "student_group": sg["name"], "date": "2026-12-18", "status": "Present"})
	R.record("X3 Education: student attendance (via student group)", "Attendance submitted", f"{att['name']} status={att['status']}", att["docstatus"] == 1)
except Exception as e:
	R.error("X3 Education: student attendance", "attendance", e)

# ----------------------------------------------------------------------------- Hospitality: hotel
# The app creates its custom fields (e.g. Price List.restaurant_menu) only when the "Hospitality" domain is
# activated in Domain Settings; its after_install hook is commented out (run 1 finding).
ds = c.get_doc("Domain Settings", "Domain Settings")
if "Hospitality" not in [d["domain"] for d in ds.get("active_domains", [])]:
	c.update("Domain Settings", "Domain Settings", {"active_domains": [{"domain": "Hospitality"}]})
try:
	c.ensure("Customer", "POC Walk-in Guest", {"customer_name": "POC Walk-in Guest", "customer_type": "Individual"})
	c.update("Hotel Settings", "Hotel Settings", {"default_customer": "POC Walk-in Guest"})
	for code, name in (("POC-ROOM-STD", "POC Standard Room Night"), ("POC-AMEN-WIFI", "POC Wi-Fi")):
		c.ensure("Item", code, {"item_code": code, "item_name": name, "item_group": "Services", "stock_uom": "Nos", "is_stock_item": 0})
	c.ensure("Hotel Room Type", "POC Standard", {"name": "POC Standard", "__newname": "POC Standard", "amenities": [{"item": "POC-AMEN-WIFI", "billable": 0}]})
	for rn in ("POC-101", "POC-102"):
		c.ensure("Hotel Room", rn, {"name": rn, "__newname": rn, "hotel_room_type": "POC Standard", "capacity": 2})
	# keep exactly one package per room item: the room-count query joins packages to rooms, so a second
	# package for the same item double-counts rooms (run 2 finding: test data from run 1)
	if c.exists("Hotel Room Package", "POC Std Package"):
		c.request("DELETE", "/api/resource/Hotel%20Room%20Package/POC%20Std%20Package")
	# availability check looks the package up by NAME = item code (run 1 finding), so name it after the item
	c.ensure("Hotel Room Package", "POC-ROOM-STD", {"name": "POC-ROOM-STD", "__newname": "POC-ROOM-STD", "hotel_room_type": "POC Standard",
		"item": "POC-ROOM-STD", "amenities": [{"item": "POC-AMEN-WIFI", "billable": 0}]})
	c.ensure("Hotel Room Pricing", "POC Winter 2026", {"name": "POC Winter 2026", "__newname": "POC Winter 2026", "enabled": 1, "currency": "USD",
		"from_date": "2026-12-01", "to_date": "2027-01-31", "items": [{"item": "POC-ROOM-STD", "rate": 100}]})
	# Pick a January window that no SUBMITTED reservation overlaps, so availability math is exact.
	# (Earlier runs left their bookings in place and a run-number-based day could land on them:
	# "rooms unavailable on 01-04-2027", 2026-12-19. Runs now also cancel their own bookings below.)
	held = c.get_list("Hotel Room Reservation", filters=[["docstatus", "=", 1], ["from_date", "<=", "2027-01-31"]],
		fields=["from_date", "to_date"], limit=500)
	day = next(d for d in range(1, 29) if not any(r["from_date"] <= f"2027-01-{d + 2:02d}" and r["to_date"] >= f"2027-01-{d:02d}" for r in held))
	f, t = f"2027-01-{day:02d}", f"2027-01-{day + 2:02d}"
	# only SUBMITTED reservations hold rooms (docstatus = 1 in get_rooms_booked; run 3 finding)
	res1 = c.insert_and_submit("Hotel Room Reservation", {"guest_name": "Synthetic Guest 1", "customer": "POC Walk-in Guest", "from_date": f, "to_date": t,
		"status": "Booked", "items": [{"item": "POC-ROOM-STD", "qty": 1}]})
	R.record("X4 Hospitality: hotel reservation priced", "2 nights x 100 = 200", f"{res1['name']} net_total={res1.get('net_total')}", res1.get("net_total") == 200)
	res2 = c.insert_and_submit("Hotel Room Reservation", {"guest_name": "Synthetic Guest 2", "customer": "POC Walk-in Guest", "from_date": f, "to_date": t,
		"status": "Booked", "items": [{"item": "POC-ROOM-STD", "qty": 1}]})
	try:
		c.insert("Hotel Room Reservation", {"guest_name": "Synthetic Guest 3", "customer": "POC Walk-in Guest", "from_date": f, "to_date": t,
			"status": "Booked", "items": [{"item": "POC-ROOM-STD", "qty": 1}]})
		blocked, detail = False, "third booking accepted"
	except ERPError as e3:
		blocked, detail = True, str(e3.body.get("exception", ""))[:160] if isinstance(e3.body, dict) else str(e3)[:160]
	R.record("X5 Hospitality: overbooking prevented", "2 rooms: 2 submitted bookings accepted, 3rd refused for the same dates", f"{res2['name']} ok; 3rd -> {detail}", blocked)
	for r in (res1, res2):  # free the rooms again so later runs find open dates
		c.call("frappe.client.cancel", {"doctype": "Hotel Room Reservation", "name": r["name"]})
except Exception as e:
	R.error("X4/X5 Hospitality: hotel", "reservation", e)

# ----------------------------------------------------------------------------- Hospitality: restaurant
try:
	c.ensure("Item", "POC-DISH-PASTA", {"item_code": "POC-DISH-PASTA", "item_name": "POC Pasta", "item_group": "Products", "stock_uom": "Nos", "is_stock_item": 0})
	c.ensure("Restaurant", "POC Bistro", {"name": "POC Bistro", "__newname": "POC Bistro", "company": CO, "default_customer": "POC Walk-in Guest",
		"invoice_series_prefix": "BIS-"})
	menu = c.ensure("Restaurant Menu", "POC Bistro Menu", {"name": "POC Bistro Menu", "__newname": "POC Bistro Menu", "restaurant": "POC Bistro",
		"items": [{"item": "POC-DISH-PASTA", "rate": 12}]})
	tables = c.get_list("Restaurant Table", filters=[["restaurant", "=", "POC Bistro"]], fields=["name"])
	table = tables[0]["name"] if tables else c.insert("Restaurant Table", {"restaurant": "POC Bistro", "no_of_seats": 4, "minimum_seating": 1})["name"]
	c.update("Restaurant", "POC Bistro", {"active_menu": "POC Bistro Menu"})
	rr = c.insert("Restaurant Reservation", {"restaurant": "POC Bistro", "no_of_people": 2, "reservation_time": "2027-01-05 19:00:00",
		"customer_name": "Synthetic Diner", "table": table})
	R.record("X6 Hospitality: table + reservation", "Restaurant table and reservation created", f"table={table}; {rr['name']}", bool(rr.get("name")))
	inv = c.call("hospitality.restaurant.doctype.restaurant_order_entry.restaurant_order_entry.sync",
		{"table": table, "items": json.dumps([{"item": "POC-DISH-PASTA", "qty": 2}])})
	R.record("X7 Hospitality: table order -> POS invoice draft", "Order of 2 pasta @12 creates draft POS Sales Invoice of 24 on the table",
		f"{inv.get('name')} is_pos={inv.get('is_pos')} total={inv.get('grand_total')} table={inv.get('restaurant_table')}",
		inv.get("grand_total") == 24 and inv.get("restaurant_table") == table)
except Exception as e:
	R.error("X6/X7 Hospitality: restaurant", "order", e)

# save to a separate results file
import erpclient as _e
_rows = R.rows
R_out.write_text(json.dumps(_rows, indent=2, default=str))
print(f"\nextensions: {sum(r['status'] == 'PASS' for r in _rows)}/{len(_rows)} passed -> {R_out}")
