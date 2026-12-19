"""Unproven-feature tests (after Phase 6): people management, tenant-a.

Covers the fit-gap rows marked "Not validated" for people management (docs/phase-4/fit-gap.md):
P1 onboarding/transfer, P2 shifts/check-ins, P3 tax slab payroll, P4 recruitment, P5 performance,
P6 expense claims/advances, P7 training. (P8 self-service UI: test_unproven_ui.py.)
Synthetic data only. Each check asserts an outcome, not just that a record was saved.
"""

import json
import time

from common import SITES, TODAY, admin_client, by_account, ensure_api_user, gl_for
from erpclient import Results

DOMAIN = "fit-gap"
T = SITES["tenant-a"]
CO, AB = T["company"], T["abbr"]
c = admin_client(DOMAIN, "tenant-a")
c.evidence_file = c.evidence_dir / "unproven_hr_api_log.jsonl"
hr = ensure_api_user(c, DOMAIN, "poc.hr.manager@tenant-a.example.com", ["HR Manager", "HR User"])
hr.evidence_file = c.evidence_file
R = Results(DOMAIN)
RUN = time.strftime("%H%M%S")
HL = "POC Holidays 2026"  # created by test_hr.py


def clean(doc):
	return {k: v for k, v in doc.items() if k not in ("name", "__islocal", "__unsaved", "docstatus", "owner", "creation", "modified")}


def new_employee(tag, joining="2026-01-01", **extra):
	return hr.insert("Employee", {"first_name": "Synthetic", "last_name": f"{tag}-{RUN}", "gender": "Prefer not to say",
		"date_of_birth": "1990-01-01", "date_of_joining": joining, "company": CO, "status": "Active", **extra})


# P4 recruitment: opening -> applicant -> interview -> offer -> employee ------------------------------------------
emp_r = offer = applicant = None
try:
	opening = hr.insert("Job Opening", {"job_title": f"POC Engineer {RUN}", "company": CO, "designation": "Engineer", "status": "Open",
		"planned_vacancies": 1})
	applicant = hr.insert("Job Applicant", {"applicant_name": f"Synthetic Applicant {RUN}", "email_id": f"applicant.{RUN}@example.com",
		"status": "Open", "job_title": opening["name"]})
	c.ensure("Skill", "POC Problem Solving", {"skill_name": "POC Problem Solving"})
	c.ensure("Interview Type", "POC Technical", {"interview_type_name": "POC Technical", "description": "Synthetic",
		"expected_skill_set": [{"skill": "POC Problem Solving"}]})
	itv = hr.insert("Interview", {"job_applicant": applicant["name"], "interview_type": "POC Technical", "status": "Pending",
		"scheduled_on": TODAY, "from_time": "10:00:00", "to_time": "11:00:00"})
	hr.update("Interview", itv["name"], {"status": "Cleared"})
	hr.submit("Interview", itv["name"])
	offer = hr.insert_and_submit("Job Offer", {"job_applicant": applicant["name"], "applicant_name": applicant["applicant_name"],
		"applicant_email": applicant["email_id"], "company": CO, "offer_date": TODAY, "designation": "Engineer", "status": "Accepted"})
	mapped = hr.call("hrms.hr.doctype.job_offer.job_offer.make_employee", {"source_name": offer["name"]})
	emp_r = hr.insert("Employee", {**clean(mapped), "first_name": "Synthetic", "last_name": f"Hire-{RUN}", "gender": "Prefer not to say",
		"date_of_birth": "1992-02-02", "date_of_joining": TODAY, "status": "Active", "company": CO})
	app_now = hr.get_doc("Job Applicant", applicant["name"])
	R.record("P4 Recruitment: opening -> applicant -> interview -> offer -> employee",
		"Interview Cleared and submitted; offer Accepted; employee created from offer linked to applicant",
		f"{opening['name']} -> {applicant['name']} -> {itv['name']} -> {offer['name']} (status {offer['status']}) -> {emp_r['name']} "
		f"job_applicant={emp_r.get('job_applicant')}; applicant status now {app_now['status']}",
		offer["status"] == "Accepted" and emp_r.get("job_applicant") == applicant["name"])
except Exception as e:
	R.error("P4 Recruitment flow", "applicant to employee", e)

# P1 onboarding checklist + transfer ------------------------------------------------------------------------
try:
	tpl = c.insert("Employee Onboarding Template", {"title": f"POC Onboarding {RUN}", "company": CO,
		"activities": [{"activity_name": "Issue laptop", "role": "HR User", "duration": 1},
			{"activity_name": "Safety briefing", "role": "HR User", "duration": 1}]})
	onb = hr.insert("Employee Onboarding", {"job_applicant": applicant["name"], "job_offer": offer["name"], "employee": emp_r["name"],
		"employee_name": emp_r["employee_name"], "date_of_joining": TODAY, "company": CO, "boarding_begins_on": TODAY,
		"employee_onboarding_template": tpl["name"],
		"activities": [{"activity_name": a["activity_name"], "role": a["role"], "duration": a["duration"]} for a in tpl["activities"]]})
	hr.submit("Employee Onboarding", onb["name"])
	onb = hr.get_doc("Employee Onboarding", onb["name"])
	tasks = c.get_list("Task", filters=[["project", "=", onb.get("project")]], fields=["name", "subject", "status"]) if onb.get("project") else []
	R.record("P1a Onboarding checklist creates tracked tasks", "Submitted onboarding creates a project with one task per activity (2)",
		f"{onb['name']} docstatus={onb['docstatus']} project={onb.get('project')} tasks={[t['subject'] for t in tasks]}",
		onb["docstatus"] == 1 and len(tasks) == 2)
except Exception as e:
	R.error("P1a Onboarding checklist", "project + 2 tasks", e)

try:
	emp_t = new_employee("Transfer", department=f"Production - {AB}")
	tr = hr.insert_and_submit("Employee Transfer", {"employee": emp_t["name"], "transfer_date": TODAY, "company": CO,
		"transfer_details": [{"property": "Department", "fieldname": "department", "current": f"Production - {AB}", "new": f"Quality Management - {AB}"}]})
	now = hr.get_doc("Employee", emp_t["name"])
	R.record("P1b Employee transfer updates the employee record", "Department Production -> Quality Management after submit",
		f"{tr['name']}: department now {now['department']}", now["department"] == f"Quality Management - {AB}")
except Exception as e:
	R.error("P1b Employee transfer", "department changed", e)

# P2 shifts, check-ins, auto attendance ----------------------------------------------------------------------
try:
	emp_s = new_employee("Shift")
	st_name = f"POC Day Shift {RUN}"
	c.insert("Shift Type", {"__newname": st_name, "name": st_name, "start_time": "09:00:00", "end_time": "17:00:00", "holiday_list": HL,
		"enable_auto_attendance": 1, "process_attendance_after": "2026-12-14", "last_sync_of_checkin": "2026-12-18 23:59:00",
		"determine_check_in_and_check_out": "Alternating entries as IN and OUT during the same shift",
		"working_hours_calculation_based_on": "First Check-in and Last Check-out"})
	hr.insert_and_submit("Shift Assignment", {"employee": emp_s["name"], "shift_type": st_name, "company": CO, "start_date": "2026-12-14", "status": "Active"})
	ci = hr.insert("Employee Checkin", {"employee": emp_s["name"], "time": "2026-12-17 09:02:00", "log_type": "IN"})
	hr.insert("Employee Checkin", {"employee": emp_s["name"], "time": "2026-12-17 17:05:00", "log_type": "OUT"})
	c.run_method("Shift Type", st_name, "process_auto_attendance")
	att = c.get_list("Attendance", filters=[["employee", "=", emp_s["name"]], ["attendance_date", "=", "2026-12-17"], ["docstatus", "=", 1]],
		fields=["name", "status", "working_hours", "shift"])
	R.record("P2 Shift check-ins produce attendance automatically",
		"Check-in linked to the assigned shift; auto-attendance marks 17 Dec Present with ~8 h",
		f"checkin shift={ci.get('shift')}; attendance={att}",
		ci.get("shift") == st_name and len(att) == 1 and att[0]["status"] == "Present" and 7.9 < float(att[0]["working_hours"]) < 8.2)
except Exception as e:
	R.error("P2 Shifts and check-ins", "auto attendance", e)

# P3 income tax slab in payroll ------------------------------------------------------------------------------
try:
	c.ensure("Payroll Period", "POC Payroll Period 2026", {"name": "POC Payroll Period 2026", "__newname": "POC Payroll Period 2026",
		"company": CO, "start_date": "2026-01-01", "end_date": "2026-12-31"})
	slab = c.insert_and_submit("Income Tax Slab", {"__newname": f"POC Flat 10 {RUN}", "name": f"POC Flat 10 {RUN}", "effective_from": "2026-01-01",
		"currency": "USD", "company": CO, "slabs": [{"from_amount": 0, "to_amount": 0, "percent_deduction": 10}]})
	c.ensure("Salary Component", "POC Income Tax", {"salary_component": "POC Income Tax", "salary_component_abbr": "PIT", "type": "Deduction",
		"variable_based_on_taxable_salary": 1, "accounts": [{"company": CO, "account": f"POC Professional Tax Payable - {AB}"}]})
	c.update("Salary Component", "POC Income Tax", {"disabled": 0})
	ss = c.insert_and_submit("Salary Structure", {"__newname": f"POC Tax Structure {RUN}", "name": f"POC Tax Structure {RUN}", "company": CO,
		"payroll_frequency": "Monthly", "currency": "USD", "is_active": "Yes",
		"earnings": [{"salary_component": "POC Basic", "abbr": "PB", "amount_based_on_formula": 1, "formula": "base"}],
		"deductions": [{"salary_component": "POC Income Tax", "abbr": "PIT"}]})
	emp_x = new_employee("Tax", joining="2026-12-01")
	hr.insert_and_submit("Salary Structure Assignment", {"employee": emp_x["name"], "salary_structure": ss["name"], "company": CO,
		"from_date": "2026-12-01", "base": 10000, "currency": "USD", "income_tax_slab": slab["name"],
		"payroll_payable_account": f"Payroll Payable - {AB}"})
	slip = hr.insert("Salary Slip", {"employee": emp_x["name"], "company": CO, "posting_date": "2026-12-31", "start_date": "2026-12-01",
		"end_date": "2026-12-31", "payroll_frequency": "Monthly", "salary_structure": ss["name"]})
	ded = {d["salary_component"]: d["amount"] for d in slip["deductions"]}
	R.record("P3 Income tax slab applied in payroll (generic mechanism)",
		"Joined 1 Dec, 10,000 taxable in the period, flat 10% slab -> tax 1,000 on the December slip",
		f"{slip['name']} gross={slip['gross_pay']} deductions={ded}", slip["gross_pay"] == 10000 and ded.get("POC Income Tax") == 1000)
except Exception as e:
	R.error("P3 Income tax slab", "tax 1,000", e)
finally:
	# CFG-04 (found by the HR regression after run 4): an enabled tax component + a Payroll Period makes HRMS add income tax
	# to EVERY slip in the company and refuse slips whose assignment has no Income Tax Slab. Disable it again so P3 leaves
	# tenant-a as it found it (saving the component also clears HRMS's tax-component cache).
	c.update("Salary Component", "POC Income Tax", {"disabled": 1})

# P5 performance: KRA, template, cycle, appraisal, goal progress ---------------------------------------------
try:
	kra = "POC Quality of Work"
	c.ensure("KRA", kra, {"title": kra})
	tpl_t = f"POC Appraisal Template {RUN}"
	c.insert("Appraisal Template", {"template_title": tpl_t, "goals": [{"key_result_area": kra, "per_weightage": 100}]})
	emp_p = new_employee("Perf")
	# Intended route (hrms appraisal_cycle.py): the cycle lists appraisees with a template and creates the appraisals
	cycle = c.insert("Appraisal Cycle", {"cycle_name": f"POC Cycle {RUN}", "company": CO, "start_date": "2026-07-01", "end_date": "2026-12-31",
		"kra_evaluation_method": "Automated Based on Goal Progress", "status": "In Progress",
		"appraisees": [{"employee": emp_p["name"], "appraisal_template": tpl_t}]})
	c.run_method("Appraisal Cycle", cycle["name"], "create_appraisals")
	aps = c.get_list("Appraisal", filters=[["appraisal_cycle", "=", cycle["name"]], ["employee", "=", emp_p["name"]]], fields=["name"])
	ap = {"name": aps[0]["name"]}
	goal = hr.insert("Goal", {"goal_name": "Synthetic: zero defects", "employee": emp_p["name"], "start_date": "2026-07-01",
		"appraisal_cycle": cycle["name"], "kra": kra, "progress": 80})
	ap = hr.get_doc("Appraisal", ap["name"])
	rows = [{"kra": r.get("kra"), "goal_completion": r.get("goal_completion"), "goal_score": r.get("goal_score")} for r in ap.get("appraisal_kra", [])]
	R.record("P5 Performance: goal progress flows into the appraisal", "Goal at 80% on a 100%-weight KRA -> appraisal KRA completion 80, score 80",
		f"{ap['name']} kra rows={rows}; goal {goal['name']}", len(rows) == 1 and float(rows[0]["goal_completion"] or 0) == 80 and float(rows[0]["goal_score"] or 0) == 80)
except Exception as e:
	R.error("P5 Performance", "goal -> appraisal", e)

# P6 employee advance + expense claim with GL ------------------------------------------------------------------
try:
	pay_parent = c.get_doc("Account", f"Payroll Payable - {AB}")["parent_account"]
	c.ensure("Account", f"POC Expense Claims Payable - {AB}", {"account_name": "POC Expense Claims Payable", "parent_account": pay_parent,
		"company": CO, "account_type": "Payable", "is_group": 0})
	c.ensure("Expense Claim Type", "POC Travel", {"expense_type": "POC Travel", "accounts": [{"company": CO, "default_account": f"Travel Expenses - {AB}"}]})
	# Provisioning gap (CFG-02, run 2): the US Standard chart leaves "Employee Advances" without account_type; hrms requires Receivable
	if c.get_doc("Account", f"Employee Advances - {AB}").get("account_type") != "Receivable":
		c.update("Account", f"Employee Advances - {AB}", {"account_type": "Receivable"})
	emp_e = new_employee("Expense")
	# Employee Advance: only the Expense Approver role may submit (hrms permissions), not HR Manager
	approver = ensure_api_user(c, DOMAIN, "poc.expense.approver@tenant-a.example.com", ["Expense Approver"])
	approver.evidence_file = c.evidence_file
	adv = approver.insert_and_submit("Employee Advance", {"employee": emp_e["name"], "posting_date": TODAY, "purpose": "Synthetic travel float",
		"advance_amount": 300, "company": CO, "currency": "USD", "exchange_rate": 1, "advance_account": f"Employee Advances - {AB}",
		"mode_of_payment": "Cash"})
	# v16 pays advances through a Payment Entry (hrms/overrides/employee_payment_entry.py), as the Desk "Payment" button does
	pe = c.call("hrms.overrides.employee_payment_entry.get_payment_entry_for_employee", {"dt": "Employee Advance", "dn": adv["name"]})
	je = c.insert_and_submit("Payment Entry", {**clean(pe), "reference_no": f"SYN-{RUN}", "reference_date": TODAY})
	adv_now = c.get_doc("Employee Advance", adv["name"])
	claim = hr.insert("Expense Claim", {"employee": emp_e["name"], "expense_approver": "poc.expense.approver@tenant-a.example.com", "approval_status": "Approved",
		"posting_date": TODAY, "company": CO, "currency": "USD", "exchange_rate": 1, "payable_account": f"POC Expense Claims Payable - {AB}",
		"cost_center": f"Main - {AB}",
		"expenses": [{"expense_date": TODAY, "expense_type": "POC Travel", "amount": 500, "sanctioned_amount": 500, "cost_center": f"Main - {AB}"}],
		})
	# Fetch advance rows the way the Desk form does (hrms expense_claim.get_advances), then allocate 300
	rows = hr.call("hrms.hr.doctype.expense_claim.expense_claim.get_advances",
		{"expense_claim": json.dumps({"doctype": "Expense Claim", "employee": emp_e["name"], "company": CO, "currency": "USD"})})
	rows = [{**{k: v for k, v in r.items() if k not in ("name", "parent", "parenttype", "parentfield", "idx", "doctype")}, "allocated_amount": 300} for r in rows]
	hr.update("Expense Claim", claim["name"], {"advances": rows})
	c.submit("Expense Claim", claim["name"])
	ba = by_account(gl_for(c, "Expense Claim", claim["name"]))
	R.record("P6 Advance paid, expense claim settles against it, ledger correct",
		"Advance 300 paid; claim 500: Dr Travel 500 / Cr Employee Advances 300 / Cr Expense Claims Payable 200",
		f"advance {adv['name']} status={adv_now['status']} via {je['name']}; claim {claim['name']} GL={ba}",
		adv_now["status"] == "Paid" and ba == {f"Travel Expenses - {AB}": 500, f"Employee Advances - {AB}": -300, f"POC Expense Claims Payable - {AB}": -200})
except Exception as e:
	R.error("P6 Expense claims and advances", "GL 500/300/200", e)

# P7 training ------------------------------------------------------------------------------------------------
try:
	emp_tr = new_employee("Training")
	prog = c.insert("Training Program", {"training_program": f"POC Safety {RUN}", "company": CO, "description": "Synthetic safety course"})
	ev = hr.insert_and_submit("Training Event", {"event_name": f"POC Safety Session {RUN}", "training_program": prog["name"], "company": CO,
		"event_status": "Completed", "type": "Workshop", "location": "Synthetic room", "start_time": "2026-12-16 09:00:00",
		"end_time": "2026-12-16 13:00:00", "introduction": "Synthetic", "employees": [{"employee": emp_tr["name"], "attendance": "Present"}]})
	res = hr.insert_and_submit("Training Result", {"training_event": ev["name"], "employees": [{"employee": emp_tr["name"], "hours": 4, "grade": "A"}]})
	ev_now = hr.get_doc("Training Event", ev["name"])
	R.record("P7 Training: event held and result recorded", "Event submitted; result submitted with 4 h / grade A for the attendee",
		f"{ev['name']} -> {res['name']} docstatus={res['docstatus']} rows={[(r['employee'], r['hours'], r['grade']) for r in res['employees']]}; "
		f"event attendee status={[r.get('status') for r in ev_now['employees']]}", res["docstatus"] == 1 and res["employees"][0]["hours"] == 4)
except Exception as e:
	R.error("P7 Training", "event + result", e)

out = c.evidence_dir / "unproven_hr_results.json"
out.write_text(json.dumps(R.rows, indent=2, default=str))
print(f"\nunproven people management: {sum(r['status'] == 'PASS' for r in R.rows)}/{len(R.rows)} passed -> {out}")
