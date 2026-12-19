# Phase 4: MyResoPlan fit-gap analysis by vertical

Date: 2026-12-19. Baseline: Frappe 16.67.1, ERPNext 16.64.0, Frappe HR 16.61.0. Extensions evaluated:
`frappe/education` version-16 @ 322c01dc and `frappe/hospitality` develop @ 2003ff8d.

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
| frappe/education | version-16 @ 322c01dc (2026-10-14) | yes (`frappe >=16,<17`) | OK | 2/3 pass. **Fees insert fails (HTTP 500)**: `Fees.income_account` fetches `fee_structure.income_account`, a field that does not exist on Fee Structure. Same on `version-16-hotfix` and `develop` (checked 2026-12-19). | Medium: maintained, but fee billing is broken in this release |
| frappe/hospitality | develop only @ 2003ff8d (**2023-02-16**) | no pyproject / no v16 branch | OK | 4/4 pass after setup (activate "Hospitality" domain; name room package = room item; submit reservations) | **High**: unmaintained for ~4 years; setup quirks; no v16 support statement |

Both extensions are GPL-3.0 (same licensing considerations as ERPNext; see Phase 5).

---

## 1. People management

| Feature | Class | Evidence / note |
|---|---|---|
| Employee master records | Available natively | B1, B7 |
| Lifecycle: promotion, separation | Available natively | B2a, B2b |
| Lifecycle: onboarding / transfer checklists | Not validated | Employee Onboarding, Employee Transfer DocTypes exist |
| Leave allocation, application, balance | Available natively | B3 (needs Holiday List Assignment, D-04) |
| Attendance (manual) incl. leave-driven records | Available natively | B4 |
| Shifts and check-ins | Not validated | Shift Type, Shift Assignment, Employee Checkin exist |
| Biometric / time-clock devices | Requires external integration | Employee Checkin can receive data; device connector not part of ERPNext |
| Payroll calculation + accounting entry | Available natively | B5a, B5b (US company, synthetic structure) |
| Country statutory payroll (tax slabs, local contributions) | Not validated | Income Tax Slab, Tax Exemption DocTypes exist; country rules not tested. Countries without a built-in regional pack need a regional app (not evaluated) |
| Recruitment (job opening → applicant → interview → offer) | Not validated | DocTypes exist |
| Performance (appraisal, goals) | Not validated | Appraisal, Appraisal Cycle, Goal exist |
| Expense claims and advances | Not validated | Expense Claim, Employee Advance exist |
| Training | Not validated | Training Program/Event exist |
| Employee self-service data protection | Available natively | B6a–e |
| Self-service mobile UI | Not validated | Frappe HR ships a frontend; not exercised |

Summary: **6 available natively, 0 extension, 0 custom app, 1 external integration, 8 not validated**.

## 2. School management

| Feature | Class | Evidence / note |
|---|---|---|
| Student records | Available through a compatible extension | X1 (education) |
| Guardian / parent records | Not validated | Guardian DocType in education |
| Admissions | Not validated | Student Applicant, Student Admission in education |
| Program / course enrollment | Available through a compatible extension | X1 |
| Student attendance | Available through a compatible extension | X3 (requires Student Group/Course Schedule and company holiday list) |
| Timetable / course scheduling | Not validated | Course Schedule, Course Scheduling Tool in education |
| Assessment, grading, report cards | Not validated | Assessment Plan/Result, Grading Scale, Student Report Generation Tool |
| **Fee billing to accounts** | **Not supported (as tested)** | X2: Fees insert fails (EDU-01). Alternatives: upstream fix, or MyMark custom fee logic on native Sales Invoice (A3 validated) |
| Online learning / quizzes | Not validated | Quiz, Article in education; frappe/lms has a version-16 branch (not installed) |
| Parent communication (app, SMS, WhatsApp) | Requires external integration | No messaging channel evaluated |
| Transport, hostel | Requires a MyMark custom application | No DocTypes found in education or ERPNext |

Summary: **0 native, 3 extension, 1 custom app, 1 external integration, 5 not validated, 1 not supported**.
School management is **not** covered by ERPNext itself. It depends on frappe/education, whose fee billing is broken in the tested release.

## 3. Hotels and restaurants

| Feature | Class | Evidence / note |
|---|---|---|
| Room types, rooms, seasonal pricing | Available through a compatible extension | X4 (hospitality, **unmaintained**) |
| Reservations with overbooking guard | Available through a compatible extension | X5 (submitted reservations only) |
| Check-in / check-out, room status, housekeeping | Requires a MyMark custom application | No DocTypes found |
| Guest folio → invoice | Not validated | Reservation status includes "Invoiced"; flow not tested |
| OTA / channel manager | Requires external integration | Not present |
| Restaurant tables and reservations | Available through a compatible extension | X6 |
| Table order → POS bill | Available through a compatible extension | X7 (needs "Hospitality" domain activated) |
| Kitchen order tickets / kitchen display | Requires a MyMark custom application | No kitchen/KOT DocTypes found |
| POS billing with stock and GL | Available natively | N4 |
| Recipe / dish costing | Not validated | BOM costing validated for manufacturing (E1, E7), not for dishes |
| Payment terminals | Requires external integration | Not evaluated |

Summary: **1 native, 4 extension (high-risk), 2 custom app, 2 external integration, 2 not validated**.
The hospitality extension's age makes it a **prototype reference, not a production base**. Budget a MyMark hospitality app.

## 4. Supermarkets

| Feature | Class | Evidence / note |
|---|---|---|
| POS sale updating stock and accounts | Available natively | N4 (POS Profile + Opening Entry required) |
| Barcode scanning | Available natively | N1 |
| Batch and expiry tracking | Available natively | N2 (must enable `enable_serial_and_batch_no_for_item`, off by default in v16) |
| Promotions / price discounts | Available natively | N3 |
| Loyalty programme, coupons | Not validated | Loyalty Program, Coupon Code exist |
| Multi-store stock and transfers | Available natively | D5–D7 (warehouses as stores) |
| Supplier purchasing | Available natively | C1–C8 |
| Automatic reorder (reorder levels → Material Request) | Not validated | Item Reorder exists |
| Weighing-scale (price/weight-embedded) barcodes | Requires a MyMark custom application | No support found in source search |
| Offline POS | Not validated | Not tested |
| Online orders / e-commerce | Not validated | frappe/webshop has a version-16 branch (not installed) |
| Card payment terminals | Requires external integration | Not evaluated |

Summary: **6 native, 0 extension, 1 custom app, 1 external integration, 4 not validated**.

## 5. Garages and auto workshops

| Feature | Class | Evidence / note |
|---|---|---|
| Customer vehicle registry (plate, VIN, owner) | Requires a MyMark custom application | ERPNext `Vehicle` is a **company fleet** record (links Employee, no customer field) |
| Repair order / job card (labour + parts + bay + status) | Requires a MyMark custom application | Maintenance Visit (N5) records a service but has no parts/labour costing or bay workflow. Manufacturing Job Card is for production. |
| Service visit record | Available natively | N5 |
| Warranty / complaint claims | Available natively | N6 |
| Parts inventory | Available natively | D1–D10 |
| Parts and labour invoicing with stock deduction | Available natively | A3 (service lines), N4 (stock-deducting sale) |
| Appointment booking | Not validated | Appointment, Appointment Booking Settings exist |
| Technician time tracking | Not validated | Timesheet exists |
| Service reminders (date) | Not validated | Maintenance Schedule exists |
| Service reminders (mileage) and per-vehicle history | Requires a MyMark custom application | No customer-vehicle model |
| Insurance claim handling | Requires external integration | Insurer systems |

Summary: **4 native, 0 extension, 3 custom app, 1 external integration, 3 not validated**.

## 6. Manufacturing

| Feature | Class | Evidence / note |
|---|---|---|
| Bill of materials | Available natively | E1 |
| Work orders | Available natively | E2 |
| Material requirements and consumption | Available natively | E3–E5, E8 |
| Finished goods and stock/GL reflection | Available natively | E6, E9 |
| Costing (materials + additional cost) | Available natively | E7 |
| Operation/workstation costing, routing | Not validated | Workstation, Operation, Routing exist |
| Shop-floor job cards, downtime | Not validated | Job Card, Downtime Entry, Plant Floor exist |
| Production planning / MRP / MPS | Not validated | Production Plan, Master Production Schedule, Sales Forecast exist |
| Quality inspection, non-conformance | Not validated | Quality Inspection, Non Conformance exist |
| Subcontracting | Not validated | Subcontracting Order/Receipt exist |
| Procurement for production | Available natively | C1–C8 |
| Machine / IoT data capture | Requires external integration | Not present |

Summary: **6 native, 0 extension, 0 custom app, 1 external integration, 5 not validated**.

---

## Overall view

| Vertical | Native (tested) | Extension (tested) | Custom app | External | Not validated | Not supported |
|---|---|---|---|---|---|---|
| People management | 6 | 0 | 0 | 1 | 8 | 0 |
| School management | 0 | 3 | 1 | 1 | 5 | 1 |
| Hotels & restaurants | 1 | 4 | 2 | 2 | 2 | 0 |
| Supermarkets | 6 | 0 | 1 | 1 | 4 | 0 |
| Garages & workshops | 4 | 0 | 3 | 1 | 3 | 0 |
| Manufacturing | 6 | 0 | 0 | 1 | 5 | 0 |
| **Total (72 features)** | **23** | **7** | **7** | **7** | **27** | **1** |

Reading this honestly:

- **Strong fit, as tested:** manufacturing, supermarkets and people management. Their gaps are mostly "not validated" (DocTypes exist, need testing), not "missing".
- **Partial fit:** garages. The ERP back office works, but the core vehicle/repair-order model is a MyMark custom app.
- **Weak fit:** school (extension with a broken fee flow) and hotels/restaurants (extension unmaintained since 2023; no housekeeping or kitchen).
- 27 of 72 features (38%) are **not validated**. No overall coverage percentage should be quoted until they are tested.

## Recommended next validation (not executed)

1. Test the 27 "not validated" features, starting with the verticals MyMark will launch first.
2. Raise EDU-01 upstream, or design MyMark fee billing on native Sales Invoice.
3. Decide build vs. adopt for hospitality: the extension is a reference only.
4. Specify the MyMark custom apps: garage (vehicle registry, repair order), hospitality (front desk, housekeeping, KOT), school (transport/hostel, fees if EDU-01 persists), retail (scale barcodes).

## Phase 4 defects

| ID | Description | Status |
|---|---|---|
| EDU-01 | frappe/education v16: `Fees.income_account` fetches `fee_structure.income_account` (field absent): every Fees insert returns HTTP 500. Present on version-16, version-16-hotfix, develop. | Open (upstream) |
| HOS-01 | frappe/hospitality: custom fields created only on Domain activation; `after_install` commented out. Restaurant Menu fails until "Hospitality" domain is active. | Worked around (setup step) |
| HOS-02 | frappe/hospitality: availability check looks up Hotel Room Package by **name = item code**, while room count joins on `package.item`; duplicate packages for one item double-count rooms. | Worked around (naming rule); design risk |
| CFG-01 | ERPNext v16: serial/batch tracking disabled by default (`enable_serial_and_batch_no_for_item = 0`). | Setup rule |
| T-01..T-04 | Test defects fixed during Phase 4: Student Attendance needs Student Group and company holiday list; reservations must be submitted to count; Item Price auto-created from `standard_rate`. | Fixed; earlier runs kept as evidence |
