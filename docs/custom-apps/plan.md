# MyResoPlan custom apps: plan

Date: 2026-12-19. Status: **plan only. Nothing here is built.** Building any of it is a new implementation phase
and needs your explicit go-ahead. This plan is not Phase 7: no MyCuRe and no connector work.

## 1. What this plan covers

The fit-gap (`docs/phase-4/fit-gap.md`) marks 9 features as "Requires a MyMark custom application". It also leaves
2 school features broken upstream (EDU-01 fees, EDU-02 report cards) and 4 hotel features resting on an
unmaintained extension. This plan groups that work into apps, says what each app reuses from ERPNext (with the
test that proved it), and lists the decisions needed before any build.

### The work items, from the evidence

| # | Gap | Vertical | Source | What already works and can be reused |
|---|---|---|---|---|
| 1 | Customer vehicle registry (plate, VIN, owner) | Garage | fit-gap §5 | ERPNext `Vehicle` is a company-fleet record only, so it cannot be reused |
| 2 | Repair order (labour + parts + bay + status) | Garage | fit-gap §5 | Appointment (G1), Timesheet → invoice (G2), stock-deducting invoice (A3, N4), warranty claim (N6) |
| 3 | Mileage reminders and per-vehicle history | Garage | fit-gap §5 | Date-based Maintenance Schedule (G3) |
| 4 | Check-in / check-out, room status, housekeeping | Hotel | fit-gap §3 | Rooms and reservations exist only in the unmaintained hospitality extension (X4, X5) |
| 5 | Guest folio → invoice | Hotel | H1, HOS-03 | Sales Invoice can carry room nights + extras (H1) |
| 6 | Kitchen order tickets / kitchen display | Hotel/restaurant | fit-gap §3 | Table order → POS bill (X7, extension); recipe cost via BOM (H2) |
| 7 | Weighing-scale barcodes (price or weight inside the barcode) | Supermarket | fit-gap §4 | Barcode scan (N1), POS sale (N4) |
| 8 | Offline POS | Supermarket | R4 | Online POS (N4) |
| 9 | Transport and hostel | School | fit-gap §2 | Students, enrolment (X1, S2) in the education extension |
| 10 | Fee billing (only if EDU-01 is not fixed upstream) | School | EDU-01 | Native Sales Invoice (A3) |
| 11 | Report cards (only if EDU-02 is not fixed upstream) | School | EDU-02 | Grading works (S4a) |

Plus one item that every vertical needs: the setup rules the POC kept finding (CFG-01..04, D-04..06, HR-ROLE-01,
SEC-01). Today they exist only as notes; a new tenant site would miss them.

## 2. Decisions needed before any build

These are yours (or counsel's) to make. The plan's recommendations are marked; nothing proceeds on them by default.

| # | Decision | Options | Recommendation | Why it matters |
|---|---|---|---|---|
| D1 | **Which verticals launch first?** | Any order | **Needed from you.** It sets the build order (§5) | Without it, effort may go to a vertical that launches late |
| D2 | **Licence of the custom apps** | (a) Frappe apps inside ERPNext, treated as GPL-3.0; (b) proprietary logic in a separate service behind the HTTP adapter | (a) for features that must live inside ERPNext (all 11 items above do). Counsel to confirm (licensing.md §7, Q2) | (b) needs the adapter, which is connector work and not authorized |
| D3 | **One app or one app per vertical** | (a) a single `myresoplan` app; (b) a small shared `myresoplan` app + one app per vertical | (b) | Each tenant is its own site. A garage tenant then never gets hotel DocTypes, and a fault in one vertical's app doesn't reach the others |
| D4 | **Hotels: build on the extension or replace it** | (a) extend frappe/hospitality; (b) own hotel app, extension used only as a reference | (b) | The extension has had no commit since 2023, declares no v16 support, and has design quirks (HOS-01, HOS-02, HOS-03). Cost of (b): rooms, rates and reservations join the scope |
| D5 | **Offline POS: build or adopt** | (a) build; (b) evaluate existing third-party POS apps for v16 first | (b) first, then decide | Biggest and riskiest item. Third-party POS apps were **not** evaluated in the POC, so it is unknown whether a usable one exists |
| D6 | **School fees and report cards** | (a) report EDU-01/EDU-02 upstream and wait; (b) offer fixes upstream; (c) build MyMark versions | (a) + (b) first | The causes found look small: one wrong field fetch (EDU-01) and one query line in an old style (EDU-02). Building our own versions duplicates the extension. Note: contributing code upstream is a separate decision from this POC's "do not modify upstream" rule |

## 3. Proposed apps

Relative size is my judgement, not an estimate of days. **S** = 1–3 new DocTypes, no new screens beyond
standard forms. **M** = 4–8 DocTypes or one custom screen. **L** = more than 8 DocTypes, or offline / real-time
browser work.

### 3.1 `myresoplan` (shared): size S

- **Provisioning**: a script or fixtures that apply the setup rules found in the POC to a new tenant site:
  - CFG-01 serial/batch tracking;
  - CFG-02 Employee Advances account type;
  - CFG-03 operations and job cards;
  - CFG-04 tax-component care;
  - D-04..06 HR setup;
  - SEC-01 workflow submit right;
  - SEC-04 self leave approval;
  - roles such as Expense Approver (HR-ROLE-01).
- **`mymark_ref` field** for idempotent writes, as planned in `docs/phase-2/architecture.md` (used later by the
  adapter; only the field, no adapter work).
- Test: create a fresh site, run provisioning, then run the existing suites (60/60 domains, 40/40 security,
  fit-gap) against it. **Pass rule: same results as today, with no manual setup.**

### 3.2 Garage app: size M

New records (proposed):
- Customer Vehicle (plate, VIN, make, model, year, owner, last odometer).
- Odometer Reading (log).
- Service Bay.
- Repair Order, with labour lines (technician, hours) and parts lines (item, qty, warehouse), and a status
  workflow (Booked → Checked in → In progress → Awaiting parts → Ready → Delivered).
- Service Interval (km and/or months per service type).

How it reuses ERPNext:
- An Appointment (G1) becomes a Repair Order.
- Labour goes through Timesheet (G2).
- The Repair Order produces one Sales Invoice that deducts parts from stock (A3, N4).
- Warranty Claim stays native (N6).
- Date reminders reuse Maintenance Schedule (G3).
- Mileage reminders are a daily scheduled job that compares the last odometer with the interval.

Out of scope: SMS/WhatsApp sending and insurer systems (external integrations).

Acceptance tests (written before the build):
1. A Repair Order with 2 parts and 1.5 h of labour gives the correct invoice total, stock goes down and the GL balances.
2. Vehicle history lists every Repair Order for that plate.
3. The reminder fires when the km threshold is reached, and not before.
4. A technician cannot change prices.
5. Tenant B cannot see tenant A's vehicles.

### 3.3 Hotel app: size L (if D4 = b)

New records (proposed):
- Room Type, Room, Rate Plan, Reservation (replacing the extension's).
- Stay (check-in/out).
- Folio, with charges: room night posted nightly, extras from the restaurant POS.
- Room Status / Housekeeping Task.
- Kitchen Order Ticket, plus a kitchen display screen.

How it reuses ERPNext:
- Folio settlement goes to Sales Invoice and Payment Entry (H1).
- Restaurant sales use POS (N4).
- Dish cost uses BOM (H2).

Out of scope: channel managers / OTAs, payment terminals, door locks (external).

Privacy point: guest ID data at check-in is personal data. Retention and access rules need to be designed in.

Acceptance tests:
1. A 2-night stay posts 2 room charges automatically.
2. A restaurant bill charged to the room appears on the folio.
3. Checkout produces one invoice equal to the folio, and the reservation is closed.
4. A room becomes "dirty" at checkout and "clean" when housekeeping marks it.
5. An order line appears on the kitchen screen and can be marked done.
6. Overbooking is still refused (as X5).

### 3.4 Supermarket add-ons

**Scale barcodes: size S.** Decode price- or weight-embedded EAN-13 codes (prefix ranges set per tenant) into
item + quantity or price during the POS scan.
- It depends on whether the POS scan can be extended through a supported hook (`override_whitelisted_methods`,
  listed in architecture §9). **This must be checked first; not yet verified.**
- Tests:
  1. A scale code for 0.750 kg at 4.00/kg gives qty 0.75 and 3.00.
  2. A price-embedded code gives the exact price.
  3. Normal barcodes still work (N1).

**Offline POS: size L. Do not start before D5.** If built, it needs:
- a local store of items, prices and stock in the browser;
- a queue of sales;
- sync when back online;
- rules for invoice numbering and for overselling stock while offline;
- protection of cached data on a shared till.

Tests: browser tests that cut the network, sell, reconnect, and check stock and GL.

### 3.5 School add-ons: size M

- Transport: Route, Stop, Bus, Student Transport Assignment; optional charge on fees.
- Hostel: Hostel, Room, Allocation.
- Fees and report cards only if D6 ends in (c).

Dependency: the education extension (medium risk; two upstream defects already).

Tests:
1. A student assigned to a stop appears on that route's list.
2. Hostel room capacity is not exceeded.
3. Fees and report cards: the existing X2 and S4b tests must pass.

## 4. How each app would be built and checked (same discipline as the POC)

1. A short design note per app, reviewed by you before any code.
2. Acceptance tests written first, as scripted API tests with evidence files (like `poc/tests/`). Browser tests are
   added for any screen (front desk, kitchen display, offline POS).
3. Code in this repository, apps kept separate from upstream; no upstream file edited.
4. After each app, re-run the full existing suites: domains, security, fit-gap. Nothing already passing may break.
5. Every change committed in small steps and pushed only after checking the remote; secret scan before each commit.
6. A results report per app, listing what passed, what failed, and what was not tested.

## 5. Suggested order (to replace once D1 is answered)

| Step | Work | Gate to move on |
|---|---|---|
| 0 | Decisions D1–D6 | Your answers; counsel on D2 |
| 1 | `myresoplan` shared app + provisioning | Fresh site passes all existing suites with no manual setup |
| 2 | Scale barcodes (if supermarkets launch early) | 3 scale-barcode tests + N1 pass |
| 3 | Garage app | 5 garage acceptance tests + regression pass |
| 4 | School: upstream route for EDU-01/02, then transport and hostel | X2/S4b fixed or decision (c); new tests pass |
| 5 | Hotel app | 6 hotel acceptance tests + regression pass |
| 6 | Offline POS: evaluation, then build or adopt | D5 decided; network-cut browser tests pass |

Reasoning for this default order:
- Shared provisioning first, because every vertical needs it.
- Then small items in verticals that already fit well.
- The two large, risky items (hotel app, offline POS) come last, after their decisions.

**Your launch order (D1) overrides it.**

## 6. Not in this plan

- MyCuRe, connectors, the HTTP adapter, the gateway, identity mapping (Phase 7, not authorized).
- External integrations: SMS/WhatsApp, payment terminals, OTAs, biometric devices, insurers, machine data.
- Country statutory payroll (still not validated; needs a per-country test with a regional app).
- Effort in days or cost: not estimated. That needs the design notes from §4 step 1 first.
