"""POC domain B: HR with Frappe HR (tenant-a). Run: python3 test_hr.py

SYNTHETIC DATA ONLY: names like "Synthetic Employee", example.com e-mails, made-up dates.
Payroll expectation (December 2026, no unpaid leave):
  base 50,000 -> Basic 50% = 25,000, HRA 20% = 10,000, Special 30% = 15,000 -> gross 50,000
  deduction: Professional Tax 200 -> net pay 49,800
  accrual JE: Dr Salary 50,000 / Cr Payroll Payable 49,800 / Cr POC Professional Tax Payable 200
"""

import datetime as dt
import time

from common import SITES, TODAY, admin_client, by_account, ensure_api_user, expect_denied, gl_for
from erpclient import Results

DOMAIN = "hr"
T = SITES["tenant-a"]
CO, AB = T["company"], T["abbr"]
R = Results(DOMAIN)
c = admin_client(DOMAIN)
hr = ensure_api_user(c, DOMAIN, "poc.hr.manager@tenant-a.example.com", ["HR Manager", "HR User"])
stock_user = ensure_api_user(c, DOMAIN, "poc.stock@tenant-a.example.com", ["Stock User"])
RUN = time.strftime("%H%M%S")

# POC settings: no outgoing e-mail in this sandbox
c.update("HR Settings", "HR Settings", {"send_leave_notification": 0})
c.update("Payroll Settings", "Payroll Settings", {"email_salary_slip_to_employee": 0})

# Holiday list 2026 (all Sundays + 25 Dec), set as company default
HL = "POC Holidays 2026"
if not c.exists("Holiday List", HL):
	d0 = dt.date(2026, 1, 1)
	days = [d0 + dt.timedelta(days=i) for i in range(365)]
	hol = [{"holiday_date": d.isoformat(), "description": "Sunday", "weekly_off": 1} for d in days if d.weekday() == 6]
	hol.append({"holiday_date": "2026-12-25", "description": "Christmas"})
	c.insert("Holiday List", {"holiday_list_name": HL, "from_date": "2026-01-01", "to_date": "2026-12-31", "holidays": hol})
c.update("Company", CO, {"default_holiday_list": HL})
# Frappe HR v16 resolves holidays through Holiday List Assignment (company default alone is not enough)
if not c.get_list("Holiday List Assignment", filters=[["applicable_for", "=", "Company"], ["assigned_to", "=", CO], ["docstatus", "=", 1]], fields=["name"]):
	c.insert_and_submit("Holiday List Assignment", {"applicable_for": "Company", "assigned_to": CO, "holiday_list": HL, "from_date": "2026-01-01"})
# Payroll requires account_type "Payable" on the payroll payable account; the standard US chart leaves it blank
if c.get_doc("Account", f"Payroll Payable - {AB}").get("account_type") != "Payable":
	c.update("Account", f"Payroll Payable - {AB}", {"account_type": "Payable"})


def new_employee(tag, designation):
	return hr.insert("Employee", {"first_name": "Synthetic", "last_name": f"Employee {tag}-{RUN}", "gender": "Prefer not to say",
		"date_of_birth": "1990-01-01", "date_of_joining": "2026-01-01", "company": CO, "status": "Active",
		"designation": designation})


# B1 employee creation (HR Manager key) ---------------------------------------------------
emp1 = emp2 = emp3 = None
try:
	emp1 = new_employee("A", "Engineer")
	emp2 = new_employee("B", "Analyst")
	emp3 = new_employee("C", "Associate")
	R.record("B1 Employee creation via API (HR Manager key)", "3 synthetic employees created, Active",
		f"{emp1['name']}, {emp2['name']}, {emp3['name']} status={emp1['status']}", all(e["status"] == "Active" for e in (emp1, emp2, emp3)))
except Exception as e:
	R.error("B1 Employee creation", "3 employees", e)

# B2 lifecycle: promotion + separation -----------------------------------------------------
try:
	promo = hr.insert_and_submit("Employee Promotion", {"employee": emp1["name"], "company": CO, "promotion_date": TODAY,
		"promotion_details": [{"property": "Designation", "fieldname": "designation", "current": "Engineer", "new": "Manager"}]})
	after = c.get_doc("Employee", emp1["name"])
	R.record("B2a Lifecycle: promotion updates employee", "Designation Engineer -> Manager after submitted promotion",
		f"{promo['name']} docstatus={promo['docstatus']}; designation now {after['designation']}", after["designation"] == "Manager")
	sep = hr.update("Employee", emp3["name"], {"status": "Left", "relieving_date": TODAY})
	R.record("B2b Lifecycle: separation", "Employee C status Left with relieving date",
		f"{sep['name']} status={sep['status']} relieving_date={sep['relieving_date']}", sep["status"] == "Left" and sep["relieving_date"] == TODAY)
except Exception as e:
	R.error("B2 Lifecycle", "promotion + separation", e)

# B3 leave management ---------------------------------------------------------------------------
try:
	alloc = hr.insert_and_submit("Leave Allocation", {"employee": emp1["name"], "leave_type": "Casual Leave",
		"from_date": "2026-01-01", "to_date": "2026-12-31", "new_leaves_allocated": 10})
	la = hr.insert_and_submit("Leave Application", {"employee": emp1["name"], "leave_type": "Casual Leave", "company": CO,
		"from_date": "2026-12-21", "to_date": "2026-12-22", "status": "Approved", "posting_date": TODAY,
		"description": "POC synthetic leave"})
	bal = hr.call("hrms.hr.doctype.leave_application.leave_application.get_leave_balance_on",
		{"employee": emp1["name"], "leave_type": "Casual Leave", "date": "2026-12-31"})
	R.record("B3 Leave allocation, application and balance", "10 allocated, 2 days approved (Mon 21 + Tue 22 Dec) -> balance 8",
		f"{alloc['name']}; {la['name']} days={la['total_leave_days']} status={la['status']}; balance={bal}",
		la["total_leave_days"] == 2 and float(bal) == 8)
except Exception as e:
	R.error("B3 Leave management", "balance 8", e)

# B4 attendance -------------------------------------------------------------------------------------
try:
	att = hr.insert_and_submit("Attendance", {"employee": emp1["name"], "attendance_date": "2026-12-18", "status": "Present", "company": CO})
	dup_denied, detail = False, ""
	try:
		hr.insert_and_submit("Attendance", {"employee": emp1["name"], "attendance_date": "2026-12-18", "status": "Present", "company": CO})
		detail = "duplicate accepted"
	except Exception as e2:
		dup_denied, detail = True, str(getattr(e2, "body", {}).get("exc_type", e2))[:120]
	on_leave = c.get_list("Attendance", filters=[["employee", "=", emp1["name"]], ["status", "=", "On Leave"], ["docstatus", "=", 1]],
		fields=["attendance_date", "leave_type"])
	ok = att["docstatus"] == 1 and dup_denied and len(on_leave) == 2
	R.record("B4 Attendance", "Present marked for 18 Dec; duplicate refused; approved leave created 2 'On Leave' records",
		f"{att['name']} {att['status']}; duplicate -> {detail}; on-leave records={[(r['attendance_date'], r['leave_type']) for r in on_leave]}", ok)
except Exception as e:
	R.error("B4 Attendance", "attendance rules", e)

# B5 payroll ------------------------------------------------------------------------------------------
pe = slip = None
try:
	# "Duties and Taxes" is a GROUP account; payroll JEs need a ledger, so create one under it.
	# (ERPNext accepted the group account in the component mapping and only failed at posting: see results-run2.json)
	c.ensure("Account", f"POC Professional Tax Payable - {AB}", {"account_name": "POC Professional Tax Payable",
		"parent_account": f"Duties and Taxes - {AB}", "company": CO, "account_type": "Tax", "is_group": 0})
	for name, abbr, typ, acct in (("POC Basic", "PB", "Earning", "Salary"), ("POC HRA", "PH", "Earning", "Salary"),
			("POC Special Allowance", "PSA", "Earning", "Salary"), ("POC Professional Tax", "PPT", "Deduction", "POC Professional Tax Payable")):
		c.ensure("Salary Component", name, {"salary_component": name, "salary_component_abbr": abbr, "type": typ,
			"accounts": [{"company": CO, "account": f"{acct} - {AB}"}]})
		comp = c.get_doc("Salary Component", name)
		if [a["account"] for a in comp.get("accounts", []) if a["company"] == CO] != [f"{acct} - {AB}"]:
			c.update("Salary Component", name, {"accounts": [{"company": CO, "account": f"{acct} - {AB}"}]})
	ss = c.insert_and_submit("Salary Structure", {"name": f"POC Structure {RUN}", "__newname": f"POC Structure {RUN}",
		"company": CO, "payroll_frequency": "Monthly", "currency": "USD", "is_active": "Yes",
		"earnings": [
			{"salary_component": "POC Basic", "abbr": "PB", "amount_based_on_formula": 1, "formula": "base * 0.5"},
			{"salary_component": "POC HRA", "abbr": "PH", "amount_based_on_formula": 1, "formula": "base * 0.2"},
			{"salary_component": "POC Special Allowance", "abbr": "PSA", "amount_based_on_formula": 1, "formula": "base * 0.3"}],
		"deductions": [{"salary_component": "POC Professional Tax", "abbr": "PPT", "amount": 200}]})
	hr.insert_and_submit("Salary Structure Assignment", {"employee": emp1["name"], "salary_structure": ss["name"], "company": CO,
		"from_date": "2026-01-01", "base": 50000, "currency": "USD", "payroll_payable_account": f"Payroll Payable - {AB}"})
	pe = c.insert("Payroll Entry", {"company": CO, "posting_date": "2026-12-31", "payroll_frequency": "Monthly",
		"start_date": "2026-12-01", "end_date": "2026-12-31", "currency": "USD", "exchange_rate": 1,
		"payroll_payable_account": f"Payroll Payable - {AB}", "cost_center": f"Main - {AB}",
		"employees": [{"employee": emp1["name"]}]})
	c.submit("Payroll Entry", pe["name"])  # on_submit creates the salary slips
	slips = c.get_list("Salary Slip", filters=[["payroll_entry", "=", pe["name"]]], fields=["name", "employee", "gross_pay", "total_deduction", "net_pay", "payment_days", "total_working_days"])
	slip = c.get_doc("Salary Slip", slips[0]["name"]) if slips else None
	earn = {e["salary_component"]: e["amount"] for e in slip["earnings"]} if slip else {}
	ok = slip is not None and slip["gross_pay"] == 50000 and slip["total_deduction"] == 200 and slip["net_pay"] == 49800 and earn == {
		"POC Basic": 25000, "POC HRA": 10000, "POC Special Allowance": 15000}
	R.record("B5a Payroll calculation (synthetic)", "Gross 50,000 (25,000/10,000/15,000), deduction 200, net 49,800",
		f"{slip['name'] if slip else None}: earnings={earn} gross={slip and slip['gross_pay']} deduction={slip and slip['total_deduction']} net={slip and slip['net_pay']} payment_days={slip and slip['payment_days']}/{slip and slip['total_working_days']}", ok)
except Exception as e:
	R.error("B5a Payroll calculation", "net 49,800", e)

try:
	c.run_method("Payroll Entry", pe["name"], "submit_salary_slips")
	slip_now = c.get_doc("Salary Slip", slip["name"])
	jes = c.get_list("Journal Entry", filters=[["Journal Entry Account", "reference_name", "=", pe["name"]], ["docstatus", "=", 1]], fields=["name"])
	ba = by_account(gl_for(c, "Journal Entry", jes[0]["name"])) if jes else {}
	ok = slip_now["docstatus"] == 1 and ba == {f"Salary - {AB}": 50000, f"Payroll Payable - {AB}": -49800, f"POC Professional Tax Payable - {AB}": -200}
	R.record("B5b Payroll workflow -> accounting", "Slip submitted; accrual JE Dr Salary 50,000 / Cr Payroll Payable 49,800 / Cr Professional Tax Payable 200",
		f"slip docstatus={slip_now['docstatus']}; JE={[j['name'] for j in jes]}; GL={ba}", ok)
except Exception as e:
	R.error("B5b Payroll accounting", "accrual JE", e)

# B6 employee record protection --------------------------------------------------------------------------
try:
	email = f"synthetic.a.{RUN}@tenant-a.example.com"
	emp_user = ensure_api_user(c, DOMAIN, email, ["Employee"])
	hr.update("Employee", emp1["name"], {"user_id": email, "create_user_permission": 1})
	own = emp_user.get_doc("Employee", emp1["name"])
	R.record("B6a Employee can read own record", "200 for own Employee record", f"read {own['name']}", own["name"] == emp1["name"])
	denied, detail = expect_denied(lambda: emp_user.get_doc("Employee", emp2["name"]))
	R.record("B6b Employee cannot read another employee", "403 / PermissionError", detail, denied)
	visible = emp_user.get_list("Salary Slip", fields=["name", "employee"], limit=500)
	R.record("B6c Employee sees only own salary slips", f"Every visible slip belongs to {emp1['name']}",
		f"{len(visible)} visible: {sorted({v['employee'] for v in visible})}", len(visible) >= 1 and all(v["employee"] == emp1["name"] for v in visible))
	denied, detail = expect_denied(lambda: stock_user.get_doc("Salary Slip", slip["name"]))
	R.record("B6d Non-HR role cannot read salary data", "Stock User refused on Salary Slip", detail, denied)
	denied, detail = expect_denied(lambda: emp_user.update("Employee", emp1["name"], {"designation": "Chief Executive Officer"}))
	R.record("B6e Employee cannot edit own HR record", "Write on own Employee refused", detail, denied)
except Exception as e:
	R.error("B6 Employee permissions", "protected", e)

# B7 API access for HR integration ------------------------------------------------------------------------
try:
	rows = hr.get_list("Employee", filters=[["name", "in", [emp1["name"], emp2["name"], emp3["name"]]]],
		fields=["name", "employee_name", "designation", "status"])
	R.record("B7 HR records via API (HR Manager key)", "3 employees returned with designation and status",
		f"{[(r['name'], r['designation'], r['status']) for r in rows]}", len(rows) == 3)
except Exception as e:
	R.error("B7 HR API", "3 rows", e)

R.save()
