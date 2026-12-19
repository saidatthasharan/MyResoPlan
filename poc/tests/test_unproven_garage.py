"""Unproven-feature tests (after Phase 6): garage / service-centre features on tenant-b (ERPNext + HRMS only).

G1 appointment booking: staff booking for a known customer (agent assigned + calendar event), public slot list hides the
   taken slot, public (guest) booking form creates an unverified appointment and queues a confirmation email.
G2 technician timesheet: labour hours costed and billed to the customer from the timesheet.
G3 service reminders: Maintenance Schedule generates quarterly visits and calendar events; a visit is raised from it.
Synthetic data only.
"""

import json
import time

from common import SITES, TODAY, admin_client
from erpclient import ERPClient, ERPError, Results

DOMAIN = "fit-gap"
T = SITES["tenant-b"]
CO, AB = T["company"], T["abbr"]
c = admin_client(DOMAIN, tenant="tenant-b")
c.evidence_file = c.evidence_dir / "unproven_garage_api_log.jsonl"
guest = ERPClient(DOMAIN, site=T["site"], key=None, secret=None, label="tenant-b:guest")
guest.key = guest.secret = None
guest.evidence_file = c.evidence_file
R = Results(DOMAIN)
RUN = time.strftime("%H%M%S")
n = int(RUN)

c.ensure("Customer", "POC Garage Customer", {"customer_name": "POC Garage Customer", "customer_type": "Individual"})
for code, name in (("POC-LABOUR", "POC Workshop Labour"), ("POC-CAR-SERVICE", "POC Car Service Plan")):
	c.ensure("Item", code, {"item_code": code, "item_name": name, "item_group": "Services", "stock_uom": "Nos", "is_stock_item": 0})

# G1 appointment booking --------------------------------------------------------------------------------------
try:
	agent = "poc.service.advisor@tenant-b.example.com"
	if not c.exists("User", agent):
		c.insert("User", {"email": agent, "first_name": "POC Service Advisor", "send_welcome_email": 0, "roles": [{"role": "Sales User"}]})
	c.ensure("Holiday List", "POC Garage Holidays 2027", {"holiday_list_name": "POC Garage Holidays 2027", "from_date": "2026-12-01", "to_date": "2027-12-31"})
	c.update("Appointment Booking Settings", "Appointment Booking Settings", {"enable_scheduling": 1, "enable_appointment_portal": 1,
		"holiday_list": "POC Garage Holidays 2027", "appointment_duration": 60, "number_of_agents": 1, "advance_booking_days": 60,
		"agent_list": [{"user": agent}], "availability_of_slots": [{"day_of_week": "Monday", "from_time": "08:00:00", "to_time": "18:00:00"}]})
	monday = ["2027-01-04", "2027-01-11", "2027-01-18", "2027-01-25", "2027-02-01", "2027-02-08"][n % 6]
	hour = 8 + (n // 6) % 9  # staff slot; the guest books the next hour
	staff = c.insert("Appointment", {"scheduled_time": f"{monday} {hour:02d}:00:00", "customer_name": "POC Garage Customer",
		"customer_email": f"garage.customer.{RUN}@example.com", "appointment_with": "Customer", "party": "POC Garage Customer",
		"customer_details": "Synthetic: 10,000 km service", "status": "Open"})
	staff = c.get_doc("Appointment", staff["name"])
	# _assign is not returned by the REST API; the assignment is the ToDo that assign_to creates
	assigned = [t["allocated_to"] for t in c.get_list("ToDo", filters=[["reference_type", "=", "Appointment"], ["reference_name", "=", staff["name"]]],
		fields=["allocated_to"])]
	TZ = c.get_doc("System Settings", "System Settings")["time_zone"]  # run 1: asked in UTC on a New York site -> slots shifted 5 h
	slots = guest.call("erpnext.www.book_appointment.index.get_appointment_slots", {"date": monday, "timezone": TZ})
	avail = {s["time"][11:16]: s["availability"] for s in slots}
	g = guest.call("erpnext.www.book_appointment.index.create_appointment", {"date": monday, "time": f"{hour + 1:02d}:00:00", "tz": TZ,
		"contact": json.dumps({"name": f"Synthetic Driver {RUN}", "email": f"driver.{RUN}@example.com", "number": "+10000000000", "notes": "Synthetic: brakes"})})
	mails = c.get_list("Email Queue Recipient", filters=[["recipient", "=", f"driver.{RUN}@example.com"]], fields=["parent", "status"])
	R.record("G1 Service appointment booking (staff + public form)",
		f"Staff booking {hour:02d}:00 -> agent assigned + calendar event; public slot list shows {hour:02d}:00 taken; guest books {hour + 1:02d}:00 -> appointment + confirmation email queued",
		f"{staff['name']} status={staff['status']} assigned={assigned} event={staff.get('calendar_event')}; slots {monday}: {hour:02d}:00={avail.get(f'{hour:02d}:00')} "
		f"{hour + 1:02d}:00(before guest)={avail.get(f'{hour + 1:02d}:00')}; guest {g.get('name')} status={g.get('status')} portal={g.get('created_through_portal')}; email queue={mails}",
		assigned == [agent] and bool(staff.get("calendar_event")) and avail.get(f"{hour:02d}:00") is False and avail.get(f"{hour + 1:02d}:00") is True
		and bool(g.get("name")) and len(mails) >= 1)
except Exception as e:
	R.error("G1 Appointment booking", "booked + slot hidden", e)

# G2 technician timesheet -> invoice ----------------------------------------------------------------------------
try:
	c.ensure("Activity Type", "POC Repair Labour", {"activity_type": "POC Repair Labour", "billing_rate": 50, "costing_rate": 20})
	tech = c.insert("Employee", {"first_name": "Synthetic", "last_name": f"Technician {RUN}", "gender": "Prefer not to say", "date_of_birth": "1990-01-01",
		"date_of_joining": "2026-01-01", "company": CO, "status": "Active"})
	proj = c.insert("Project", {"project_name": f"POC Job Card Car {RUN}", "company": CO, "customer": "POC Garage Customer"})
	ts = c.insert_and_submit("Timesheet", {"company": CO, "employee": tech["name"], "customer": "POC Garage Customer", "parent_project": proj["name"],
		"time_logs": [{"activity_type": "POC Repair Labour", "from_time": f"{TODAY} 09:00:00", "hours": 2, "project": proj["name"], "is_billable": 1,
			"billing_hours": 2, "description": "Brake pads"},
		{"activity_type": "POC Repair Labour", "from_time": f"{TODAY} 13:00:00", "hours": 1.5, "project": proj["name"], "is_billable": 1,
			"billing_hours": 1, "description": "Diagnostics (0.5 h goodwill)"}]})
	inv = c.call("erpnext.projects.doctype.timesheet.timesheet.make_sales_invoice", {"source_name": ts["name"], "item_code": "POC-LABOUR",
		"customer": "POC Garage Customer"})
	inv.update({"due_date": TODAY, "posting_date": TODAY, "set_posting_time": 1})
	inv = c.insert_and_submit("Sales Invoice", {k: v for k, v in inv.items() if k not in ("name", "__islocal", "__unsaved")})
	ts_after = c.get_doc("Timesheet", ts["name"])
	R.record("G2 Technician hours costed and billed from timesheet",
		"3.5 h worked x cost 20 = 70.00; 3 billable h x 50 = 150.00; invoice from timesheet 150.00; timesheet marked Billed",
		f"{tech['name']} {ts['name']} hours={ts['total_hours']} costing={ts['total_costing_amount']} billable={ts['total_billable_amount']}; "
		f"{inv['name']} total={inv['grand_total']}; timesheet status={ts_after['status']} billed={ts_after.get('total_billed_amount')}",
		ts["total_hours"] == 3.5 and ts["total_costing_amount"] == 70 and ts["total_billable_amount"] == 150 and inv["grand_total"] == 150
		and ts_after["status"] == "Billed")
except Exception as e:
	R.error("G2 Technician timesheet", "150 billed", e)

# G3 service reminders: maintenance schedule ----------------------------------------------------------------------
try:
	c.ensure("Sales Person", "POC Service Advisor", {"sales_person_name": "POC Service Advisor", "parent_sales_person": "Sales Team", "is_group": 0})
	ms = c.insert("Maintenance Schedule", {"customer": "POC Garage Customer", "company": CO, "transaction_date": TODAY,
		"items": [{"item_code": "POC-CAR-SERVICE", "start_date": "2027-01-01", "end_date": "2027-12-31", "periodicity": "Quarterly", "no_of_visits": 4,
			"sales_person": "POC Service Advisor"}]})
	gen = c.request("POST", "/api/method/run_doc_method", data={"docs": json.dumps(ms), "method": "generate_schedule"})
	ms = c.update("Maintenance Schedule", ms["name"], {"schedules": gen["docs"][0]["schedules"]})
	c.submit("Maintenance Schedule", ms["name"])
	ms = c.get_doc("Maintenance Schedule", ms["name"])
	dates = [s["scheduled_date"] for s in ms["schedules"]]
	ev = c.get_list("Event Participants", filters=[["reference_doctype", "=", "Maintenance Schedule"], ["reference_docname", "=", ms["name"]]],
		fields=["parent"])
	visit = c.call("erpnext.maintenance.doctype.maintenance_schedule.maintenance_schedule.make_maintenance_visit", {"source_name": ms["name"],
		"item_name": "POC-CAR-SERVICE", "s_id": ms["schedules"][0]["name"]})
	visit.update({"mntc_date": dates[0], "completion_status": "Fully Completed", "maintenance_type": "Scheduled"})
	for p in visit.get("purposes", []):
		p.update({"service_person": "POC Service Advisor", "work_done": "Synthetic: oil + filter"})
	mv = c.insert_and_submit("Maintenance Visit", {k: v for k, v in visit.items() if k not in ("name", "__islocal", "__unsaved")})
	R.record("G3 Service reminders from a maintenance schedule",
		"Yearly plan, quarterly -> 4 visit dates + 4 calendar events for staff; first visit recorded from the schedule",
		f"{ms['name']} status={ms['status']} dates={dates}; events={len(ev)}; visit {mv['name']} status={mv.get('completion_status')} docstatus={mv['docstatus']}. "
		f"NOTE: events are staff calendar entries; no built-in reminder message to the vehicle owner",
		len(dates) == 4 and len(ev) == 4 and mv["docstatus"] == 1)
except Exception as e:
	R.error("G3 Maintenance schedule", "4 visits + events", e)

out = c.evidence_dir / "unproven_garage_results.json"
out.write_text(json.dumps(R.rows, indent=2, default=str))
print(f"\nunproven garage: {sum(r['status'] == 'PASS' for r in R.rows)}/{len(R.rows)} passed -> {out}")
