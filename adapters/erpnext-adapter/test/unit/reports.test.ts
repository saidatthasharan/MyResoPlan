// G1 report runs in the shared store: started on one copy, polled on another, survive restarts, and a run whose
// copy died is reported as interrupted instead of hanging. A stand-in ERP client controls timing; the live path
// against ERPNext is covered by integration T10/T11 and the two-copy test M1.

import { after, test } from "node:test";
import assert from "node:assert/strict";
import { openStore } from "../../src/store.ts";
import { ReportRunner } from "../../src/reports.ts";
import type { ErpClient } from "../../src/erp.ts";
import { BACKENDS, dropTestSchemas } from "../helpers/stores.ts";

after(dropTestSchemas);

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** ERP stand-in. `sync` decides how the synchronous report call ends. */
function fakeErp(opts: { sync?: Promise<unknown>; preparedStatus?: () => string } = {}) {
  const calls: string[] = [];
  const erp = {
    async call(method: string) {
      calls.push(method);
      if (method.endsWith("make_prepared_report")) return { name: "PR-0001" };
      if (method === "frappe.desk.query_report.run") return opts.sync ?? { result: [{ party: "C1", party_name: "Customer 1", outstanding: 10, secret_col: "dropped" }] };
      throw new Error("unexpected " + method);
    },
    async getDoc(_doctype: string, _name: string) {
      return { status: opts.preparedStatus?.() ?? "Queued" };
    },
  };
  return { erp: erp as unknown as ErpClient, calls };
}

for (const b of BACKENDS) {
  const t = (name: string, fn: () => Promise<void>) => test(`[${b.name}] ${name}`, { skip: b.skip }, fn);

  t("R1 a synchronous report started on copy A is followed to completion from copy B", async () => {
    const loc = await b.location();
    const [sA, sB] = [await openStore(loc), await openStore(loc)];
    let finish!: (v: unknown) => void;
    const { erp } = fakeErp({ sync: new Promise((r) => (finish = r)) });
    const runA = new ReportRunner(sA);
    const runB = new ReportRunner(sB);
    const run = await runA.start(erp, "tenant-a", "c", "Tenant A", "accounts-receivable-summary", { reportDate: "2026-12-20" });
    assert.equal((await runB.poll(erp, "tenant-a", run.runId)).status, "running");
    finish({ result: [{ party: "C1", party_name: "Customer 1", outstanding: 10, secret_col: "dropped" }] });
    await runA.drain();
    const done = await runB.poll(erp, "tenant-a", run.runId);
    assert.equal(done.status, "completed");
    assert.deepEqual(done.result?.rows, [{ customerId: "C1", customerName: "Customer 1", outstanding: 10 }], "only mapped columns are returned");
    await sA.close();
    await sB.close();
    const sC = await openStore(loc);
    assert.equal((await new ReportRunner(sC).poll(erp, "tenant-a", run.runId)).status, "completed", "the result survives a restart");
    await sC.close();
  });

  t("R2 a synchronous run whose copy died is reported as RUN_INTERRUPTED once stale", async () => {
    const loc = await b.location();
    const [sA, sB] = [await openStore(loc), await openStore(loc)];
    const { erp } = fakeErp({ sync: new Promise(() => {}) }); // never answers: copy A "dies" mid-run
    const run = await new ReportRunner(sA).start(erp, "tenant-a", "c", "Tenant A", "accounts-receivable-summary", { reportDate: "2026-12-20" });
    const runB = new ReportRunner(sB, { staleMs: 100 });
    assert.equal((await runB.poll(erp, "tenant-a", run.runId)).status, "running", "not stale yet");
    await sleep(150);
    const r = await runB.poll(erp, "tenant-a", run.runId);
    assert.equal(r.status, "failed");
    assert.equal(r.error, "RUN_INTERRUPTED");
    assert.equal((await runB.poll(erp, "tenant-a", run.runId)).error, "RUN_INTERRUPTED", "the failure is stored");
    await sA.close();
    await sB.close();
  });

  t("R3 a prepared report queued on copy A completes when polled on copy B", async () => {
    const loc = await b.location();
    const [sA, sB] = [await openStore(loc), await openStore(loc)];
    let status = "Queued";
    const { erp, calls } = fakeErp({ preparedStatus: () => status });
    const run = await new ReportRunner(sA).start(erp, "tenant-a", "c", "Tenant A", "stock-balance", { fromDate: "2026-01-01", toDate: "2026-12-20" });
    const runB = new ReportRunner(sB);
    assert.equal((await runB.poll(erp, "tenant-a", run.runId)).status, "queued");
    status = "Started";
    assert.equal((await runB.poll(erp, "tenant-a", run.runId)).status, "running");
    status = "Completed";
    assert.equal((await runB.poll(erp, "tenant-a", run.runId)).status, "completed");
    assert.equal((await new ReportRunner(sA).poll(erp, "tenant-a", run.runId)).status, "completed", "copy A sees B's update without asking ERPNext again");
    assert.equal(calls.filter((c) => c === "frappe.desk.query_report.run").length, 1);
    await sA.close();
    await sB.close();
  });

  t("R4 runs are tenant-scoped: another tenant or a malformed id gets 404", async () => {
    const loc = await b.location();
    const s = await openStore(loc);
    const { erp } = fakeErp();
    const runner = new ReportRunner(s);
    const run = await runner.start(erp, "tenant-a", "c", "Tenant A", "accounts-receivable-summary", { reportDate: "2026-12-20" });
    await runner.drain();
    await assert.rejects(runner.poll(erp, "tenant-b", run.runId), (e: { status: number; code: string }) => e.status === 404 && e.code === "NOT_FOUND");
    await assert.rejects(runner.poll(erp, "tenant-a", "../../etc"), (e: { status: number }) => e.status === 404);
    await assert.rejects(runner.poll(erp, "tenant-a", "f".repeat(32)), (e: { status: number }) => e.status === 404);
    await s.close();
  });
}
