// Asynchronous report runs.
//
// ERPNext marks heavy reports (e.g. Stock Balance) as "prepared reports": they run in a background
// worker and the result is stored on a "Prepared Report" record. Verified in Frappe v16 source:
//   frappe.core.doctype.prepared_report.prepared_report.make_prepared_report(report_name, filters) -> {name}
//   Prepared Report.status in Error | Queued | Started | Completed | Cancelled
//   frappe.desk.query_report.run(report_name, filters={..., prepared_report_name}) -> stored result
// Lighter reports run synchronously in ERPNext; the adapter still runs them in the background so the
// caller always gets the same 202 + poll contract.

import { randomBytes } from "node:crypto";
import { z } from "zod";
import type { AdapterStore } from "./store.ts";
import { AdapterError } from "./errors.ts";
import type { ErpClient } from "./erp.ts";

const isoDate = z.iso.date();
const code = z.string().min(1).max(140).regex(/^[^\u0000-\u001f<>]+$/);

interface ReportDef {
  erpName: string;
  filters: z.ZodType<Record<string, unknown>>;
  /** Columns returned to callers (ERPNext fieldname -> MyMark key). Anything else is dropped. */
  columns: Record<string, string>;
}

export const REPORTS: Record<string, ReportDef> = {
  "stock-balance": {
    erpName: "Stock Balance",
    filters: z.strictObject({ fromDate: isoDate, toDate: isoDate, itemCode: code.optional(), warehouse: code.optional() }),
    columns: { item_code: "itemCode", item_name: "itemName", warehouse: "warehouse", stock_uom: "uom", bal_qty: "balanceQty", bal_val: "balanceValue" },
  },
  "accounts-receivable-summary": {
    erpName: "Accounts Receivable Summary",
    filters: z.strictObject({ reportDate: isoDate }),
    columns: { party: "customerId", party_name: "customerName", outstanding: "outstanding", total_due: "totalDue", currency: "currency" },
  },
};

function toErpFilters(report: string, f: Record<string, unknown>, company: string): Record<string, unknown> {
  // The tenant's company is injected here; callers cannot choose it.
  if (report === "stock-balance")
    return {
      company,
      from_date: f.fromDate,
      to_date: f.toDate,
      ...(f.itemCode ? { item_code: f.itemCode } : {}),
      ...(f.warehouse ? { warehouse: f.warehouse } : {}),
      valuation_field_type: "Currency",
    };
  return { company, report_date: f.reportDate, ageing_based_on: "Due Date", range: "30, 60, 90, 120", party_type: "Customer" };
}

export interface ReportRun {
  runId: string;
  tenantId: string;
  clientId: string;
  report: string;
  status: "queued" | "running" | "completed" | "failed";
  createdAt: string;
  erpPreparedReport?: string;
  erpFilters: Record<string, unknown>;
  result?: { columns: string[]; rows: Record<string, unknown>[]; truncated: boolean };
  error?: string;
}

const MAX_ROWS = 5000;

function normalize(def: ReportDef, message: unknown): ReportRun["result"] {
  const m = (message ?? {}) as { result?: unknown[] };
  const rows: Record<string, unknown>[] = [];
  for (const r of m.result ?? []) {
    if (!r || typeof r !== "object" || Array.isArray(r)) continue; // skip total rows ERPNext sends as arrays
    const out: Record<string, unknown> = {};
    for (const [erpKey, key] of Object.entries(def.columns)) if (erpKey in (r as object)) out[key] = (r as Record<string, unknown>)[erpKey];
    rows.push(out);
    if (rows.length >= MAX_ROWS) break;
  }
  return { columns: Object.values(def.columns), rows, truncated: (m.result?.length ?? 0) > rows.length };
}

/** A synchronous ERPNext report still "running" after this long lost its adapter copy (crash or restart). */
const DEFAULT_STALE_MS = 10 * 60_000;

/**
 * Report runs live in the shared store (gap G1), so a run started on one adapter copy can be polled on another
 * and survives a restart. Prepared reports are tracked by ERPNext itself, so any copy can follow them.
 * Synchronous reports run in the background of the copy that started them; that copy writes the result to the
 * store. If that copy dies, the run is marked failed (RUN_INTERRUPTED) once it is stale, instead of hanging.
 */
export class ReportRunner {
  private readonly store: AdapterStore;
  private readonly staleMs: number;
  private readonly background = new Set<Promise<void>>();

  constructor(store: AdapterStore, opts: { staleMs?: number } = {}) {
    this.store = store;
    this.staleMs = opts.staleMs ?? DEFAULT_STALE_MS;
  }

  async start(erp: ErpClient, tenantId: string, clientId: string, company: string, report: string, rawFilters: unknown): Promise<ReportRun> {
    const def = REPORTS[report];
    if (!def) throw new AdapterError(404, "UNKNOWN_REPORT", "This report is not offered by the adapter");
    const parsed = def.filters.safeParse(rawFilters ?? {});
    if (!parsed.success) throw new AdapterError(400, "INVALID_INPUT", "Invalid report filters", { details: z.treeifyError(parsed.error) });
    const run: ReportRun = {
      runId: randomBytes(16).toString("hex"),
      tenantId,
      clientId,
      report,
      status: "queued",
      createdAt: new Date().toISOString(),
      erpFilters: toErpFilters(report, parsed.data, company),
    };
    const isPrepared = report === "stock-balance";
    if (isPrepared) {
      const res = (await erp.call("frappe.core.doctype.prepared_report.prepared_report.make_prepared_report", {
        report_name: def.erpName,
        filters: run.erpFilters,
      })) as { name?: string };
      if (!res?.name) throw new AdapterError(502, "UPSTREAM_ERROR", "The ERP did not queue the report");
      run.erpPreparedReport = res.name;
      await this.store.runPut(run, Date.now());
    } else {
      run.status = "running";
      await this.store.runPut(run, Date.now()); // stored before the work starts, so every copy can see it
      const job = erp
        .call("frappe.desk.query_report.run", { report_name: def.erpName, filters: run.erpFilters, ignore_prepared_report: true })
        .then(
          (msg) => ({ ...run, status: "completed" as const, result: normalize(def, msg) }),
          (e: unknown) => ({ ...run, status: "failed" as const, error: e instanceof AdapterError ? e.code : "UPSTREAM_ERROR" }),
        )
        .then((done) => this.store.runPut(done, Date.now()))
        .catch(() => {}); // store unavailable: the run goes stale and is reported as interrupted
      this.background.add(job);
      job.finally(() => this.background.delete(job));
    }
    return run;
  }

  /** A run is visible only to the tenant that started it; anything else is "not found" (no existence oracle). */
  async poll(erp: ErpClient, tenantId: string, runId: string): Promise<ReportRun> {
    const got = /^[0-9a-f]{32}$/.test(runId) ? await this.store.runGet(runId) : undefined;
    if (!got || got.run.tenantId !== tenantId) throw new AdapterError(404, "NOT_FOUND", "Report run not found");
    const run = got.run;
    if (!run.erpPreparedReport && run.status === "running" && Date.now() - got.updatedMs > this.staleMs) {
      const failed: ReportRun = { ...run, status: "failed", error: "RUN_INTERRUPTED" };
      await this.store.runPut(failed, Date.now());
      return failed;
    }
    if (run.erpPreparedReport && (run.status === "queued" || run.status === "running")) {
      const before = run.status;
      const doc = await erp.getDoc("Prepared Report", run.erpPreparedReport);
      const st = String(doc.status);
      if (st === "Queued") run.status = "queued";
      else if (st === "Started") run.status = "running";
      else if (st === "Error" || st === "Cancelled") {
        run.status = "failed";
        run.error = st === "Error" ? "ERP_REPORT_FAILED" : "ERP_REPORT_CANCELLED";
      } else if (st === "Completed") {
        const def = REPORTS[run.report] as ReportDef;
        const msg = await erp.call("frappe.desk.query_report.run", {
          report_name: def.erpName,
          filters: { ...run.erpFilters, prepared_report_name: run.erpPreparedReport },
        });
        run.result = normalize(def, msg);
        run.status = "completed";
      }
      if (run.status !== before) await this.store.runPut(run, Date.now());
    }
    return run;
  }

  /** Wait for background report work (graceful shutdown and tests). */
  async drain(): Promise<void> {
    while (this.background.size) await Promise.allSettled([...this.background]);
  }
}

export function publicRun(run: ReportRun) {
  return {
    runId: run.runId,
    report: run.report,
    status: run.status,
    createdAt: run.createdAt,
    ...(run.result ? { result: run.result } : {}),
    ...(run.error ? { error: run.error } : {}),
  };
}
