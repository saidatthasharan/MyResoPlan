# Phase 4: MyResoPlan fit-gap analysis by vertical

Date: 2026-12-19. Baseline: Frappe 16.67.1, ERPNext 16.64.0, Frappe HR 16.61.0. Extensions evaluated:
`frappe/education` version-16 @ 322c01dc, `frappe/hospitality` develop @ 2003ff8d, and (added in the unproven-features
phase) `frappe/webshop` version-16 @ 514190b with its required `frappe/payments` version-16 @ b51f7a9, on `ext-test` only.

**Updated 2026-12-19 (unproven-features phase).** The 27 features marked "Not validated" in the first version were
tested. Each changed row names its test ID. Tests: `poc/tests/test_unproven_{hr,ui,school,hotel,retail,garage,mfg}.py`.
Results: `poc/evidence/fit-gap/unproven_*_results.json`, with earlier failed runs kept as `*-runN.json`.
One row was split ("Assessment, grading, report cards") because its two parts gave different results, so the list now has 73 features.

**This is a feature-level fit-gap, not a percentage coverage claim.** The five-domain POC validated the ERP
foundation. Vertical workflows below were checked only at smoke level, or only for existence in source.

## Classification rules (applied strictly)

| Class | Rule used in this document |
|---|---|
| **Available natively** | Feature ran **and passed** in a POC/smoke test on ERPNext/Frappe HR v16 (test ID given) |
| **Available through a compatible extension** | Extension installed on v16 and the feature **passed** a smoke test (test ID given). Risk noted. |
| **Requires a MyMark custom application** | No DocType/feature found in installed apps or evaluated extensions (searched in `poc/evidence/fit-gap/doctype-inventory.csv` and extension source) |
| **Requires external integration** | Needs a third-party system or device (payments, OTA channels, biometric devices, messaging) |
| **Not validated** | A matching DocType exists in source, but it was **not executed** in this POC. Existence ≠ working. |
| **Not supported (as tested)** | Feature exists but **failed** on v16 in our test |

Evidence files: `poc/evidence/fit-gap/` (`doctype-inventory.csv`, `extensions_results.json`, `native_results.json`,
API logs), plus domain evidence from Phase 3 (`poc/evidence/<domain>/`).

## Extension assessment

| Extension | Branch / last commit | v16 declared? | Install on v16 | Smoke result | Risk |
|---|---|---|---|---|---|
| frappe/education | version-16 @ 322c01dc (2026-10-14) | yes (`frappe >=16,<17`) | OK | Phase 4: 2/3 pass. **Fees insert fails (HTTP 500)** (EDU-01). Unproven phase: 5/6 pass (S1–S5); **report card PDF fails** (EDU-02). | Medium: maintained, but fee billing and report cards are broken in this release |
| frappe/hospitality | develop only @ 2003ff8d (**2023-02-16**) | no pyproject / no v16 branch | OK | 4/4 pass after setup (activate "Hospitality" domain; name room package = room item; submit reservations). Unproven phase: **no folio**; the app's invoice button only pre-fills a draft invoice (H1) | **High**: unmaintained for ~4 years; setup quirks; no v16 support statement |
| frappe/webshop (+ frappe/payments) | version-16 @ 514190b (2026-12-16); payments version-16 @ b51f7a9 (2026-11-30) | yes (version-16 branches) | OK on `ext-test` only, after two install steps: webshop requires payments; packages needed the sandbox proxy CA (`SSL_CERT_FILE`) and assets need Node 24 | R5: 1/1 pass (listing, cart, address, order). Online payment at checkout **not tested** (`enable_checkout = 0`) | Medium: maintained by Frappe; app version reports 0.0.1; payment gateway untested |

education, hospitality and webshop are GPL-3.0; payments is MIT. Same licensing considerations as ERPNext; see Phase 5.

---

## 1. People management

| Feature | Class | Evidence / note |
|---|---|---|
| Employee master records | Available natively | B1, B7 |
| Lifecycle: promotion, separation | Available natively | B2a, B2b |
| Lifecycle: onboarding / transfer checklists | Available natively | P1a (onboarding creates project + tasks), P1b (transfer updates department) |
| Leave allocation, application, balance | Available natively | B3 (needs Holiday List Assignment, D-04) |
| Attendance (manual) incl. leave-driven records | Available natively | B4 |
| Shifts and check-ins | Available natively | P2 (IN/OUT check-ins → auto attendance Present, 8.05 h) |
| Biometric / time-clock devices | Requires external integration | Employee Checkin can receive data; device connector not part of ERPNext |
| Payroll calculation + accounting entry | Available natively | B5a, B5b (US company, synthetic structure) |
| Country statutory payroll (tax slabs, local contributions) | Not validated | P3 proves only the **generic** tax-slab mechanism (flat 10% → 1,000). No country's real rules or contributions were tested; countries without a built-in regional pack need a regional app (not evaluated). See CFG-04 |
| Recruitment (job opening → applicant → interview → offer) | Available natively | P4 (opening → applicant → interview cleared → offer accepted → employee) |
| Performance (appraisal, goals) | Available natively | P5 (cycle → appraisals; goal progress 80 → KRA score 80) |
| Expense claims and advances | Available natively | P6 (advance paid, claim settled against it; GL balanced). Needs CFG-02 and an Expense Approver |
| Training | Available natively | P7 |
| Employee self-service data protection | Available natively | B6a–e |
| Self-service mobile UI | Available natively | P8 (phone-size browser: login, home, leave list; screenshots). Worked only after UI-01 was fixed |

Summary: **13 available natively, 0 extension, 0 custom app, 1 external integration, 1 not validated**.

## 2. School management

| Feature | Class | Evidence / note |
|---|---|---|
| Student records | Available through a compatible extension | X1 (education) |
| Guardian / parent records | Available through a compatible extension | S1 |
| Admissions | Available through a compatible extension | S2 (approved applicant → student → submitted enrolment) |
| Program / course enrollment | Available through a compatible extension | X1 |
| Student attendance | Available through a compatible extension | X3 (requires Student Group/Course Schedule and company holiday list) |
| Timetable / course scheduling | Available through a compatible extension | S3 (8 lessons created; same room/time for a 2nd group → 8 clashes refused) |
| Assessment and grading | Available through a compatible extension | S4a (85/100 → grade A from the grading scale) |
| **Report cards** | **Not supported (as tested)** | S4b: report card PDF fails (EDU-02) |
| **Fee billing to accounts** | **Not supported (as tested)** | X2: Fees insert fails (EDU-01). Alternatives: upstream fix, or MyMark custom fee logic on native Sales Invoice (A3 validated) |
| Online learning / quizzes | Available through a compatible extension | S5 (student user takes quiz; score 50 stored as Quiz Activity). Quizzes inside education only; frappe/lms not installed |
| Parent communication (app, SMS, WhatsApp) | Requires external integration | No messaging channel evaluated |
| Transport, hostel | Requires a MyMark custom application | No DocTypes found in education or ERPNext |

Summary: **0 native, 8 extension, 1 custom app, 1 external integration, 0 not validated, 2 not supported**.
School management is **not** covered by ERPNext itself. It depends on frappe/education, whose fee billing and report cards are broken in the tested release.

## 3. Hotels and restaurants

| Feature | Class | Evidence / note |
|---|---|---|
| Room types, rooms, seasonal pricing | Available through a compatible extension | X4 (hospitality, **unmaintained**) |
| Reservations with overbooking guard | Available through a compatible extension | X5 (submitted reservations only) |
| Check-in / check-out, room status, housekeeping | Requires a MyMark custom application | No DocTypes found |
| Guest folio → invoice | Requires a MyMark custom application | H1: room nights + an extra charge **can** be invoiced on a native Sales Invoice (255, GL balanced). But there is **no folio** to collect charges during the stay, the invoice has no link back to the reservation, and the reservation stays "Booked" |
| OTA / channel manager | Requires external integration | Not present |
| Restaurant tables and reservations | Available through a compatible extension | X6 |
| Table order → POS bill | Available through a compatible extension | X7 (needs "Hospitality" domain activated) |
| Kitchen order tickets / kitchen display | Requires a MyMark custom application | No kitchen/KOT DocTypes found |
| POS billing with stock and GL | Available natively | N4 |
| Recipe / dish costing | Available natively | H2 (dish BOM: 0.2 kg + 2 eggs + 0.05 kg → 2.50). Ingredient use at the moment of sale was **not** tested |
| Payment terminals | Requires external integration | Not evaluated |

Summary: **2 native, 4 extension (high-risk), 3 custom app, 2 external integration, 0 not validated**.
The hospitality extension's age makes it a **prototype reference, not a production base**. Budget a MyMark hospitality app.

## 4. Supermarkets

| Feature | Class | Evidence / note |
|---|---|---|
| POS sale updating stock and accounts | Available natively | N4 (POS Profile + Opening Entry required) |
| Barcode scanning | Available natively | N1 |
| Batch and expiry tracking | Available natively | N2 (must enable `enable_serial_and_batch_no_for_item`, off by default in v16) |
| Promotions / price discounts | Available natively | N3 |
| Loyalty programme, coupons | Available natively | R1 (earn 100 points, redeem 50 = 5.00 off), R2 (20% coupon only with the code; use count 1) |
| Multi-store stock and transfers | Available natively | D5–D7 (warehouses as stores) |
| Supplier purchasing | Available natively | C1–C8 |
| Automatic reorder (reorder levels → Material Request) | Available natively | R3 (stock 10 < level 20 → Purchase request for 50). Runs as ERPNext's daily scheduled job; the test ran that job directly |
| Weighing-scale (price/weight-embedded) barcodes | Requires a MyMark custom application | No support found in source search |
| Offline POS | Requires a MyMark custom application | R4: ERPNext v16 POS code has no offline mode (no local store, service worker or online check). Every sale needs the server. Third-party POS apps were not evaluated |
| Online orders / e-commerce | Available through a compatible extension | R5 (webshop on ext-test: item listed, website user's cart → submitted Sales Order 12.00). Online payment not tested |
| Card payment terminals | Requires external integration | Not evaluated |

Summary: **8 native, 1 extension, 2 custom app, 1 external integration, 0 not validated**.

## 5. Garages and auto workshops

| Feature | Class | Evidence / note |
|---|---|---|
| Customer vehicle registry (plate, VIN, owner) | Requires a MyMark custom application | ERPNext `Vehicle` is a **company fleet** record (links Employee, no customer field) |
| Repair order / job card (labour + parts + bay + status) | Requires a MyMark custom application | Maintenance Visit (N5) records a service but has no parts/labour costing or bay workflow. Manufacturing Job Card is for production. |
| Service visit record | Available natively | N5 |
| Warranty / complaint claims | Available natively | N6 |
| Parts inventory | Available natively | D1–D10 |
| Parts and labour invoicing with stock deduction | Available natively | A3 (service lines), N4 (stock-deducting sale) |
| Appointment booking | Available natively | G1 (staff booking → advisor assigned + calendar event; public slot list hides it; guest booking form → unverified appointment + confirmation email queued) |
| Technician time tracking | Available natively | G2 (3.5 h costed 70.00; 3 billable h invoiced 150.00 from the timesheet) |
| Service reminders (date) | Available natively | G3 (quarterly plan → 4 dates + 4 staff calendar events; visit recorded). Reminders go to **staff calendars**, not to the vehicle owner |
| Service reminders (mileage) and per-vehicle history | Requires a MyMark custom application | No customer-vehicle model |
| Insurance claim handling | Requires external integration | Insurer systems |

Summary: **7 native, 0 extension, 3 custom app, 1 external integration, 0 not validated**.

## 6. Manufacturing

| Feature | Class | Evidence / note |
|---|---|---|
| Bill of materials | Available natively | E1 |
| Work orders | Available natively | E2 |
| Material requirements and consumption | Available natively | E3–E5, E8 |
| Finished goods and stock/GL reflection | Available natively | E6, E9 |
| Costing (materials + additional cost) | Available natively | E7 |
| Operation/workstation costing, routing | Available natively | M1 (routing 30 min @60 + 15 min @40 → operating 40; BOM total 90). Needs CFG-03 |
| Shop-floor job cards, downtime | Available natively | M2 (2 job cards; 35 min booked; work order updated; downtime 20 min) |
| Production planning / MRP / MPS | Available natively | M3 (plan 5, 2 on hand → need 3 boards + 10 frames → purchase request + work order), M3b (MPS picks up sales-order demand). Sales Forecast not tested |
| Quality inspection, non-conformance | Available natively | M4 (receipt blocked without inspection and with a rejected one; non-conformance opened; accepted inspection lets it post) |
| Subcontracting | Available natively | M5 (PO → subcontracting order → materials sent → 10 finished items received; supplier stock consumed) |
| Procurement for production | Available natively | C1–C8 |
| Machine / IoT data capture | Requires external integration | Not present |

Summary: **11 native, 0 extension, 0 custom app, 1 external integration, 0 not validated**.

---

## Overall view

| Vertical | Native (tested) | Extension (tested) | Custom app | External | Not validated | Not supported |
|---|---|---|---|---|---|---|
| People management | 13 | 0 | 0 | 1 | 1 | 0 |
| School management | 0 | 8 | 1 | 1 | 0 | 2 |
| Hotels & restaurants | 2 | 4 | 3 | 2 | 0 | 0 |
| Supermarkets | 8 | 1 | 2 | 1 | 0 | 0 |
| Garages & workshops | 7 | 0 | 3 | 1 | 0 | 0 |
| Manufacturing | 11 | 0 | 0 | 1 | 0 | 0 |
| **Total (73 features)** | **41** | **13** | **9** | **7** | **1** | **2** |

First version (before the unproven-features tests): 72 features; 23 native, 7 extension, 7 custom app, 7 external, 27 not validated, 1 not supported.

Reading this honestly:

- **Strong fit, as tested:** manufacturing (11 of 12 listed features pass; the other is machine data, an external integration), people management (13 of 15) and supermarkets (8 native + 1 extension of 12). The remaining gaps are named: country payroll rules, offline POS, scale barcodes, payment devices.
- **Partial fit:** garages. Back office, appointments, timesheets and reminders work, but the core vehicle/repair-order model is a MyMark custom app.
- **Weak fit:** school (extension with broken fee billing and report cards) and hotels/restaurants (extension unmaintained since 2023; no folio, housekeeping or kitchen).
- 54 of the 73 listed features passed a test (41 native + 13 extension). This counts **our** feature list only. It is **not** a coverage percentage of any vertical's full needs, and the tests are smoke-level (one happy path, plus one negative check where stated).
- 1 feature remains not validated (country statutory payroll) and 2 failed (school fees, report cards).

## Recommended next validation (not executed)

1. ~~Test the 27 "not validated" features~~ Done (unproven-features phase): 26 reclassified; country statutory payroll still needs a per-country test with a regional app.
2. Raise EDU-01 and EDU-02 upstream, or design MyMark fee billing on native Sales Invoice and MyMark report cards.
3. Decide build vs. adopt for hospitality: the extension is a reference only.
4. Specify the MyMark custom apps: garage (vehicle registry, repair order), hospitality (front desk, folio, housekeeping, KOT), school (transport/hostel, fees if EDU-01 persists, report cards if EDU-02 persists), retail (scale barcodes, offline POS or an evaluated third-party POS).
5. Go deeper than smoke level for the verticals MyMark launches first: more data, edge cases, role permissions per feature, and UI checks (only P8 was a browser test).

## Phase 4 defects

| ID | Description | Status |
|---|---|---|
| EDU-01 | frappe/education v16: `Fees.income_account` fetches `fee_structure.income_account` (field absent): every Fees insert returns HTTP 500. Present on version-16, version-16-hotfix, develop. | Open (upstream) |
| HOS-01 | frappe/hospitality: custom fields created only on Domain activation; `after_install` commented out. Restaurant Menu fails until "Hospitality" domain is active. | Worked around (setup step) |
| HOS-02 | frappe/hospitality: availability check looks up Hotel Room Package by **name = item code**, while room count joins on `package.item`; duplicate packages for one item double-count rooms. | Worked around (naming rule); design risk |
| CFG-01 | ERPNext v16: serial/batch tracking disabled by default (`enable_serial_and_batch_no_for_item = 0`). | Setup rule |
| T-01..T-04 | Test defects fixed during Phase 4: Student Attendance needs Student Group and company holiday list; reservations must be submitted to count; Item Price auto-created from `standard_rate`. | Fixed; earlier runs kept as evidence |

### Found in the unproven-features phase

| ID | Description | Status |
|---|---|---|
| EDU-02 | frappe/education v16: `preview_report_card` → `get_attendance_count` passes `"count(student) as count"` as a string field; Frappe 16.67.1 refuses SQL functions as strings (`ValidationError`). Report card PDF cannot be produced (S4b). Source: `student_report_generation_tool.py` line 81. | Open (upstream); not patched (upstream code is not modified in this POC) |
| UI-01 | No static assets were served since Phase 3 deviation E3 (gunicorn serves none): every `/assets/...` returned 404, so the Desk and the HR self-service screens were blank. Earlier phases tested only the API, so it went unnoticed. | Fixed: nginx serves `/assets` and `/files` (see `docs/phase-5/hardening.md`); covered by security checks H5–H8 |
| CFG-02 | ERPNext/HRMS: "Employee Advances" account must have account type **Receivable** before an Employee Advance can be paid (P6). | Setup rule |
| CFG-03 | ERPNext v16: Manufacturing Settings `enable_operations_and_job_cards` is **off** by default; BOMs "with operations" are refused until it is on (M1). Also v16 sets a workstation's hourly rate from its operating-cost components, not `hour_rate_labour`. | Setup rule (enabled on tenant-a) |
| CFG-04 | HRMS: once **any** enabled salary component is marked "variable based on taxable salary" **and** a Payroll Period exists, HRMS adds that tax to **every** salary slip of the company and refuses slips whose assignment has no Income Tax Slab. P3 caused the HR regression (B5/B6c) to fail until P3 was made to disable its tax component again. | Setup rule; plan tax components per company with care. Evidence: `poc/evidence/full-run-20261219-144815.log` (fail) and `full-run-20261219-145400.log` (pass) |
| HR-ROLE-01 | HRMS: HR Manager alone cannot submit an Employee Advance; an Expense Approver is needed (P6). | Role design input |
| HOS-03 | frappe/hospitality: no folio; the "Create Invoice" button only pre-fills an unsaved draft invoice in the browser; the reservation status does not change after invoicing (H1). | Design gap → MyMark custom app |
| T-05.. | Test defects fixed during the unproven-features runs (wrong field names, missing setup records, time zone in G1, workstation slot reuse in M2, etc.). | Fixed; each earlier run kept as `unproven_*_results-runN.json` |
