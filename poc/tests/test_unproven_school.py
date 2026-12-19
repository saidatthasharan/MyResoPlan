"""Unproven-feature tests (after Phase 6): school management on ext-test (frappe/education version-16).

S1 guardian records, S2 admissions -> enrolment, S3 timetable tool + room clash, S4 assessment/grading/report card,
S5 online quiz taken by a student user. Synthetic data only.
"""

import json
import secrets
import time
import urllib.parse
import urllib.request

from common import SECRETS
from erpclient import ERPClient, Results

DOMAIN = "fit-gap"
creds = json.loads((SECRETS / "ext-test-admin-api.json").read_text())
c = ERPClient(DOMAIN, site="ext-test.localhost", key=creds["api_key"], secret=creds["api_secret"], label="ext-test:admin")
c.evidence_file = c.evidence_dir / "unproven_school_api_log.jsonl"
R = Results(DOMAIN)
RUN = time.strftime("%H%M%S")
AY, PROG = "POC 2026-27", "POC Grade 5"  # created by test_extensions.py
c.ensure("Academic Year", AY, {"academic_year_name": AY, "year_start_date": "2026-06-01", "year_end_date": "2027-05-31"})


def new_student(tag, **extra):
	return c.insert("Student", {"first_name": "Synthetic", "last_name": f"{tag} {RUN}", "student_email_id": f"{tag.lower()}.{RUN}@school.example.com",
		"date_of_birth": "2015-05-05", "gender": "Prefer not to say", **extra})


# Course + program setup shared by S3-S5
COURSE = f"POC Maths {RUN}"
c.insert("Course", {"course_name": COURSE})
prog = c.get_doc("Program", PROG)
c.update("Program", PROG, {"courses": [{"course": r["course"], "required": r.get("required", 0)} for r in prog.get("courses", [])] + [{"course": COURSE, "required": 1}]})

# S1 guardian ----------------------------------------------------------------------------------------------
try:
	g = c.insert("Guardian", {"guardian_name": f"Synthetic Parent {RUN}", "email_address": f"parent.{RUN}@school.example.com", "mobile_number": "+10000000000"})
	stu = new_student("Child", guardians=[{"guardian": g["name"], "guardian_name": g["guardian_name"], "relation": "Mother"}])
	stu = c.get_doc("Student", stu["name"])
	links = [(r["guardian"], r["relation"]) for r in stu.get("guardians", [])]
	R.record("S1 Guardian record linked to student", "Student shows guardian as Mother", f"{stu['name']} guardians={links}", links == [(g["name"], "Mother")])
except Exception as e:
	R.error("S1 Guardian", "guardian linked", e)

# S2 admissions -> student -> program enrolment ---------------------------------------------------------------
try:
	adm = c.insert("Student Admission", {"title": f"POC Admissions {RUN}", "academic_year": AY, "admission_start_date": "2026-12-01",
		"admission_end_date": "2027-03-31", "published": 1, "program_details": [{"program": PROG}]})
	app = c.insert("Student Applicant", {"first_name": "Synthetic", "last_name": f"Applicant {RUN}", "program": PROG, "academic_year": AY,
		"student_admission": adm["name"], "student_email_id": f"applicant.{RUN}@school.example.com", "date_of_birth": "2015-06-06", "gender": "Prefer not to say"})
	c.update("Student Applicant", app["name"], {"application_status": "Approved"})
	pe = c.call("education.education.api.enroll_student", {"source_name": app["name"]})
	c.submit("Program Enrollment", pe["name"])
	pe = c.get_doc("Program Enrollment", pe["name"])
	st = c.get_doc("Student", pe["student"])
	app_now = c.get_doc("Student Applicant", app["name"])
	R.record("S2 Admissions: applicant approved -> student created -> enrolled",
		"Approved applicant becomes a Student (linked) with a submitted Program Enrollment",
		f"{adm['name']} -> {app['name']} -> student {st['name']} (student_applicant={st.get('student_applicant')}) -> {pe['name']} docstatus={pe['docstatus']}; "
		f"applicant status now {app_now['application_status']}", st.get("student_applicant") == app["name"] and pe["docstatus"] == 1 and pe["program"] == PROG)
except Exception as e:
	R.error("S2 Admissions", "applicant to enrolment", e)

# S3 timetable: Course Scheduling Tool + room clash detection ------------------------------------------------
try:
	room = c.insert("Room", {"room_name": f"POC Room {RUN}", "seating_capacity": 30})
	ins = c.insert("Instructor", {"instructor_name": f"Synthetic Teacher {RUN}"})
	sgs = [c.insert("Student Group", {"student_group_name": f"POC Maths Group {k} {RUN}", "group_based_on": "Course", "course": COURSE,
		"program": PROG, "academic_year": AY}) for k in ("A", "B")]

	def schedule(group):
		tool = c.get_doc("Course Scheduling Tool", "Course Scheduling Tool")  # Single: send its current timestamp or Frappe rejects it
		tool.update({"student_group": group, "course": COURSE, "program": PROG,
			"academic_year": AY, "instructor": ins["name"], "room": room["name"], "from_time": "09:00:00", "to_time": "10:00:00",
			"course_start_date": "2027-01-04", "course_end_date": "2027-01-31", "reschedule": 0})
		res = c.request("POST", "/api/method/run_doc_method", data={"docs": json.dumps(tool), "method": "schedule_course",
			"args": json.dumps({"days": ["Monday", "Wednesday"]})})
		return res.get("message", res)

	r1, r2 = schedule(sgs[0]["name"]), schedule(sgs[1]["name"])
	made = len(r1.get("course_schedules", []))
	clashes = len(r2.get("course_schedules_errors", []))
	R.record("S3 Timetable tool creates the term schedule and blocks room double-booking",
		"Mon+Wed 4-27 Jan 2027 -> 8 lessons for group A; same room/time for group B -> 8 clashes, 0 created",
		f"group A created={made} errors={len(r1.get('course_schedules_errors', []))}; group B created={len(r2.get('course_schedules', []))} clashes={clashes}",
		made == 8 and clashes == 8 and len(r2.get("course_schedules", [])) == 0)
except Exception as e:
	R.error("S3 Timetable", "8 lessons, 8 clashes", e)

# S4 assessment, grading, report card -------------------------------------------------------------------------
try:
	gs = f"POC Grades {RUN}"
	c.insert_and_submit("Grading Scale", {"grading_scale_name": gs, "intervals": [{"grade_code": "A", "threshold": 80}, {"grade_code": "B", "threshold": 60},
		{"grade_code": "C", "threshold": 0}]})
	c.ensure("Assessment Criteria", "POC Written Exam", {"assessment_criteria": "POC Written Exam"})
	root = c.get_list("Assessment Group", filters=[["is_group", "=", 1]], fields=["name"], limit=1)[0]["name"]
	ag = c.insert("Assessment Group", {"assessment_group_name": f"POC Term 1 {RUN}", "parent_assessment_group": root})
	stu4 = new_student("Assess")
	c.insert_and_submit("Program Enrollment", {"student": stu4["name"], "program": PROG, "academic_year": AY, "enrollment_date": "2026-12-01"})
	sg4 = c.get_doc("Student Group", sgs[0]["name"])
	c.update("Student Group", sg4["name"], {"students": [{"student": stu4["name"], "active": 1}]})
	plan = c.insert_and_submit("Assessment Plan", {"student_group": sg4["name"], "assessment_group": ag["name"], "grading_scale": gs, "course": COURSE,
		"program": PROG, "academic_year": AY, "schedule_date": "2027-02-01", "from_time": "11:00:00", "to_time": "12:00:00", "room": room["name"],
		"examiner": ins["name"], "maximum_assessment_score": 100, "assessment_criteria": [{"assessment_criteria": "POC Written Exam", "maximum_score": 100}]})
	res = c.insert_and_submit("Assessment Result", {"assessment_plan": plan["name"], "student": stu4["name"],
		"details": [{"assessment_criteria": "POC Written Exam", "maximum_score": 100, "score": 85}]})
	req = urllib.request.Request(f"{c.base_url}/api/method/education.education.doctype.student_report_generation_tool.student_report_generation_tool.preview_report_card",
		data=urllib.parse.urlencode({"doc": json.dumps({"student": stu4["name"], "program": PROG, "assessment_group": ag["name"], "academic_year": AY,
			"add_letterhead": 0, "show_marks": 1})}).encode(),
		headers={"Authorization": f"token {creds['api_key']}:{creds['api_secret']}", "Host": "ext-test.localhost", "Content-Type": "application/x-www-form-urlencoded"})
	R.record("S4a Assessment result graded from grading scale", "Score 85/100 on A>=80 scale -> grade A",
		f"{plan['name']} -> {res['name']} total={res.get('total_score')} grade={res.get('grade')}", res.get("grade") == "A")
except Exception as e:
	R.error("S4a Assessment grading", "grade A", e)

try:
	try:
		with urllib.request.urlopen(req, timeout=180) as resp:
			pdf, err = resp.read(), None
	except urllib.error.HTTPError as he:
		body = json.loads(he.read() or b"{}")
		pdf, err = b"", f"HTTP {he.code} {body.get('exc_type')}: {body.get('exception', '')[:300]}"
	if pdf:
		(c.evidence_dir / "screenshots").mkdir(exist_ok=True)
		(c.evidence_dir / "screenshots" / "school-report-card.pdf").write_bytes(pdf)
	R.record("S4b Student report card PDF", "Report card tool returns a PDF for the graded student",
		f"{len(pdf)} bytes, starts {pdf[:5]!r}" if pdf else f"no PDF: {err}", pdf[:4] == b"%PDF")
except Exception as e:
	R.error("S4b Report card", "PDF", e)

# S5 online quiz taken by a student user ----------------------------------------------------------------------
try:
	q1 = c.insert("Question", {"question": f"Synthetic: 2 + 2 = ? ({RUN})", "options": [{"option": "4", "is_correct": 1}, {"option": "5", "is_correct": 0}]})
	q2 = c.insert("Question", {"question": f"Synthetic: 3 x 3 = ? ({RUN})", "options": [{"option": "6", "is_correct": 0}, {"option": "9", "is_correct": 1}]})
	quiz = c.insert("Quiz", {"title": f"POC Quiz {RUN}", "passing_score": 50, "max_attempts": 2, "grading_basis": "Latest Highest Score",
		"question": [{"question_link": q1["name"]}, {"question_link": q2["name"]}]})
	topic = c.insert("Topic", {"topic_name": f"POC Arithmetic {RUN}", "topic_content": [{"content_type": "Quiz", "content": quiz["name"]}]})
	c.update("Course", COURSE, {"topics": [{"topic": topic["name"]}]})
	# student user (Student role only) linked to a Student enrolled in the program
	email = f"learner.{RUN}@school.example.com"
	c.insert("User", {"email": email, "first_name": "Synthetic Learner", "send_welcome_email": 0, "roles": [{"role": "Student"}]})
	stu5 = new_student("Learner", student_email_id=email, user=email)
	c.insert_and_submit("Program Enrollment", {"student": stu5["name"], "program": PROG, "academic_year": AY, "enrollment_date": "2026-12-01"})
	keys = c.call("frappe.core.doctype.user.user.generate_keys", {"user": email})
	learner = ERPClient(DOMAIN, site="ext-test.localhost", key=c.get_doc("User", email)["api_key"], secret=keys["api_secret"], label="ext-test:student")
	learner.evidence_file = c.evidence_file
	q1o = {o["option"]: o["name"] for o in c.get_doc("Question", q1["name"])["options"]}
	q2o = {o["option"]: o["name"] for o in c.get_doc("Question", q2["name"])["options"]}
	answers = {q1["name"]: q1o["4"], q2["name"]: q2o["6"]}  # one right, one wrong -> 50%
	out = learner.call("education.education.utils.evaluate_quiz", {"quiz_response": json.dumps(answers), "quiz_name": quiz["name"], "course": COURSE,
		"program": PROG, "time_taken": 42})
	acts = c.get_list("Quiz Activity", filters=[["quiz", "=", quiz["name"]]], fields=["name", "score", "status", "activity_date"])
	R.record("S5 Online quiz taken by a student and recorded", "Student answers 1 of 2 correctly -> score 50, status Pass (passing 50); attempt stored as Quiz Activity",
		f"evaluate_quiz -> {out}; Quiz Activity={acts}", bool(out) and float(out.get("score", -1)) == 50 and len(acts) == 1)
except Exception as e:
	R.error("S5 Online quiz", "score 50 recorded", e)

out = c.evidence_dir / "unproven_school_results.json"
out.write_text(json.dumps(R.rows, indent=2, default=str))
print(f"\nunproven school: {sum(r['status'] == 'PASS' for r in R.rows)}/{len(R.rows)} passed -> {out}")
