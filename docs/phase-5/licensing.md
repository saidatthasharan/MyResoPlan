# Phase 5 — Licensing, notices and open-source boundaries

Date: 2026-12-19

> **Not legal advice.** This document records facts found in the source code and the POC's working
> assumptions. It does **not** guarantee that the planned proprietary SaaS architecture complies with
> GPL-3.0 or any other licence. **Commercial review by qualified counsel is required** before any
> commercial launch, customer pilot or distribution. The questions for counsel are in §7.

## 1. Main components and their licences

| Component | Version / commit | Licence (from the source) | Where it is used |
|---|---|---|---|
| Frappe Framework | v16.67.1 `ecba56a` | **MIT** (`LICENSE`, `pyproject.toml`) | Bench runtime, all sites |
| ERPNext | v16.64.0 `d227589` | **GPL-3.0** (`license.txt`) | All sites |
| Frappe HR (hrms) | v16.61.0 `89e50d1` | **GPL-3.0** (`license.txt`) | All sites |
| Frappe Education | version-16 `322c01d` | **GPL-3.0** (`license.txt`: "GNU GPL V3") | Throwaway `ext-test` site only (Phase 4) |
| Hospitality | develop `2003ff8` (0.0.1) | **GPL-3.0** (`license.txt`) | Throwaway `ext-test` site only (Phase 4) |
| frappe-ui | vendored commit (sandbox workaround E2) | **MIT** (`package.json`) | Front-end build only |

- ERPNext and HRMS are **GPL-3.0, not AGPL-3.0**.
- No AGPL-licensed package was found in the Python or JS dependency lists (searched for "AGPL" and
  "Affero": 0 hits).

## 2. Licence files, notices and attribution are preserved

- The upstream apps live **only** in the bench (`/home/frappe/frappe-bench/apps/…`) and in pinned clones.
  None of their code is committed to the MyResoPlan repository. `.gitignore` blocks `apps/frappe|erpnext|hrms/`,
  `upstream/` and `frappe-bench/`.
- `git diff` as the `frappe` user (2026-12-19): the licence files of all 5 apps are **unchanged**.
- ERPNext's `attributions.md` and `TRADEMARK_POLICY.md` are present and unchanged.
- **Upstream files that are modified** (sandbox build workaround only; not distributed):

  | App | Modified files | Why |
  |---|---|---|
  | frappe | `island-toolchain/package.json`, `island-toolchain/yarn.lock` | frappe-ui pointed at a local copy because codeload.github.com is blocked in the sandbox (E2) |
  | hrms | `islands/package.json`, `islands/yarn.lock` | Same reason |
  | erpnext | `islands/yarn.lock` | Rewritten by `yarn install` during the build; no manual edit |

- `UPSTREAM.md` in this repo records each upstream repo, tag, commit hash and licence.

## 3. Dependency licence inventory

Evidence: `poc/evidence/security/dependencies/`
- `python-licenses.csv`: 227 packages, from pip-licenses.
- `js-licenses.csv`: frappe 489, erpnext 3, hrms 6 packages, from node_modules `package.json` files.
- `sbom-python-cyclonedx.json`: CycloneDX SBOM, 229 components.

**Python:**
- Most packages are permissive: MIT, BSD, Apache-2.0.
- The bundled apps report "UNKNOWN" in package metadata; their real licences are in §1.
- Packages with copyleft or weak-copyleft licences (as declared in package metadata, not verified further):

| Licence family | Packages |
|---|---|
| GPL (strong copyleft) | `barcodenumber` 0.5.0 (GPL-3), `mysqlclient` 2.2.7 (GPLv2+), `Unidecode` 1.4.0 (GPLv2+) |
| LGPL | `pycountry`, `chardet`, `python-stdnum`, `ldap3` (LGPLv3), `cssutils`, `num2words`, `psycopg2-binary` (LGPL with exceptions) |
| Tri-licence | `pyphen` (GPL-2.0+ OR LGPL-2.1+ OR MPL-1.1) |
| MPL-2.0 | `bidict`, `orjson`, `tqdm`, `certifi` |

**JavaScript:**
- frappe: 395 MIT, 53 ISC, 16 BSD-3-Clause, 10 Apache-2.0, the rest mostly BSD-2-Clause, CC0-1.0 and 0BSD, plus the LGPL package listed below.
- Copyleft or unknown:
  - `qz-tray` 2.2.3 (LGPL-2.1, frappe)
  - `occt-import-js` 0.0.23 (LGPL-2.1, erpnext)
  - `@frappe/cloud-sdk` 0.7.1 (no licence field, hrms): **needs clarification**

**Limits:**
- Licences are taken from package metadata, which can be wrong or incomplete.
- No file-level licence scan (e.g. ScanCode) was run.
- No JS SBOM was generated.
- System packages (MariaDB, Redis, Node, Python) are not listed.

## 4. Trademarks

ERPNext's `TRADEMARK_POLICY.md` says the ERPNext name and logo belong to Frappe Technologies Pvt. Ltd.
- Permission is required to use "ERPNext" in any product, service, domain or company name.
- Commercial businesses may use the name to *describe* their services (e.g. "built on ERPNext").
- They may not use it in a product name or branding, or in a way that suggests endorsement.
- It may not be used in advertising.

**Effect on MyResoPlan:**
- The product name must not contain "ERPNext" or "Frappe".
- Marketing claims need a counsel check.

## 5. Proprietary / open-source boundary (working assumption from Phase 2)

| Layer | Contents | Proposed licence | Talks to ERPNext via |
|---|---|---|---|
| ERP engine | Frappe, ERPNext, HRMS (+ any extension apps) | Upstream (MIT / GPL-3.0), unmodified | — |
| `apps/myresoplan` custom Frappe app (not built yet) | DocTypes, hooks, server scripts running **inside** the Frappe process | **Assumed GPL-3.0.** It imports `frappe`/`erpnext` modules in the same process, which is likely a derivative work. To be confirmed by counsel | In-process Python |
| `adapters/erpnext-adapter` (not built yet) | MyMark-side integration service | **Proprietary (intended)** | HTTP REST API only (token auth); no ERPNext code imported or bundled |
| MyMark CRM / MyCuRe / other MyMark apps | Existing proprietary code | Proprietary | Through the adapter only |
| POC tests and docs in this repo | `poc/tests/*.py` (stdlib HTTP client), docs | Proprietary repo (private). Tests call ERPNext only over HTTP | HTTP |

Design rules that keep the boundary clear:
1. No ERPNext/HRMS source is copied into proprietary code.
2. Proprietary code does not import Frappe/ERPNext Python modules.
3. Customisations that must run inside ERPNext go into the custom app, which is treated as GPL-3.0.
4. All licence, copyright and attribution files stay in place in every deployed copy.

## 6. Distribution status during the POC

- **Nothing has been distributed.** ERPNext and the modified bench copies exist only in this sandbox container.
- The MyResoPlan GitHub repository is **private**. It contains no ERPNext, Frappe or HRMS source.
- No ERPNext build, image or package has been given to customers or third parties.
- The development instance is not publicly exposed. Web and MariaDB are on 127.0.0.1; see SEC-03 for socket.io.

## 7. Questions for counsel

1. **SaaS and GPL-3.0.** GPL-3.0 obligations arise on "conveying" copies. Does hosting ERPNext/HRMS as a
   SaaS for customers, without giving them copies, convey the software? Is the answer the same in every
   country we plan to sell in?
2. **Custom app.** Is a Frappe app that runs in-process with ERPNext (hooks, DocTypes, imports) a derivative
   work that must be GPL-3.0 if it is ever distributed? Can any part of it stay proprietary?
3. **HTTP adapter boundary.** Is a separately deployed proprietary service that uses only ERPNext's REST API
   outside the GPL "work"? Do any design patterns (shared DB access, shared Redis, embedded UI) weaken this?
4. **On-premise or private-cloud deliveries.** If a customer wants ERPNext installed on their own servers,
   that is distribution. What source-offer, licence-text and notice obligations apply, including to the
   custom app?
5. **Modified upstream.** If we patch ERPNext/HRMS (e.g. security fixes such as SEC-06), what must we
   publish or offer, and when?
6. **Dependencies.** Do the GPL dependencies (`barcodenumber`, `mysqlclient`, `Unidecode`) or LGPL/MPL ones
   create extra obligations beyond those of ERPNext itself? What about `@frappe/cloud-sdk`, which has no
   licence field?
7. **Trademarks.** Which product names, descriptions ("powered by ERPNext") and marketing uses are
   acceptable under Frappe's trademark policy? Is written permission advisable?
8. **Customer contracts.** What wording is needed in customer terms about open-source components, warranty
   disclaimers and the source-code offer (if any)?
9. **Extension apps.** Education and Hospitality are GPL-3.0, and Hospitality is a 0.0.1 develop branch.
   Does using them change any answer above?
10. **Frappe commercial options.** Should we consider a commercial relationship with Frappe Technologies
    (support, partner programme) to reduce legal or trademark risk?

## 8. What this POC did not do

- No legal review.
- No file-level licence or copyright scan.
- No export-control review.
- No review of the MyMark CRM prototype's own dependencies (out of scope).
- No check of licence compatibility for code not yet written (custom app, adapter).
