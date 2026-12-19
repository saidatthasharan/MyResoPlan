# Upstream dependencies (kept outside this repository)

These are cloned separately and are never committed here. Versions were selected on
2026-12-19 as the latest tags of the stable `version-16` line (no v17 tag existed).

| Project | Repository | Tag | Commit | Tag date | License |
|---|---|---|---|---|---|
| Frappe Framework | https://github.com/frappe/frappe | v16.67.1 | ecba56a120e6b251d74146d4f7727887222973db | 2026-12-18 | MIT |
| ERPNext | https://github.com/frappe/erpnext | v16.64.0 | d22758970c61af330a666f1e2720eb8ed78750c4 | 2026-12-17 | GPL-3.0 |
| Frappe HR (hrms) | https://github.com/frappe/hrms | v16.61.0 | 89e50d1d9ab6c6e9cc843f38d47b910baf6e88ba | 2026-12-16 | GPL-3.0 |

Licenses confirmed against each LICENSE file (Phase 1): Frappe MIT, ERPNext GPL-3.0, HRMS GPL-3.0.
Phase 1 source audit. Version compatibility between the three is also verified there.
