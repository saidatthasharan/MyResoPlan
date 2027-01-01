import { test } from "node:test";
import assert from "node:assert/strict";
import type { ErpClient } from "../../src/erp.ts";
import { Domain, PurchaseOrderCreate } from "../../src/domain.ts";
import { InboundEventSchema } from "../../src/webhooks.ts";

function fakeErp() {
  const inserted: Array<{ doctype: string; doc: Record<string, unknown> }> = [];
  const docs = new Map<string, Record<string, unknown>>();
  const erp = {
    async getList(doctype: string, opts: { filters?: unknown[] }) {
      if (doctype === "Supplier") {
        return [{
          name: "SUP-0001", supplier_name: "Acme Packaging", supplier_type: "Company",
          supplier_group: "Raw Material", country: "India", disabled: 0,
          mymark_ref: null, modified: "2027-01-01 10:00:00",
        }];
      }
      if (doctype === "Purchase Order") {
        const ref = (opts.filters?.[0] as unknown[] | undefined)?.[2];
        return inserted.filter((x) => x.doctype === "Purchase Order" && x.doc.mymark_ref === ref).map((x) => x.doc);
      }
      return [];
    },
    async getDoc(doctype: string, name: string) {
      const doc = docs.get(`${doctype}:${name}`);
      if (!doc) throw new Error("not found");
      return doc;
    },
    async insert(doctype: string, body: Record<string, unknown>) {
      const name = doctype === "Purchase Order" ? "PUR-ORD-0001" : "UNKNOWN";
      const doc = {
        name, ...body, status: "Draft", docstatus: 0, currency: "INR",
        grand_total: 1250,
      };
      inserted.push({ doctype, doc });
      docs.set(`${doctype}:${name}`, doc);
      return doc;
    },
    async call() { throw new Error("unexpected submit call"); },
  };
  return { erp: erp as unknown as ErpClient, inserted };
}

test("supplier list maps ERPNext Supplier records into the MyMark contract", async () => {
  const { erp } = fakeErp();
  const domain = new Domain(erp, "Tenant Company");
  const page = await domain.listSuppliers({ search: "Acme", limit: 20, offset: 0 });
  assert.equal(page.data[0]?.id, "SUP-0001");
  assert.equal(page.data[0]?.name, "Acme Packaging");
  assert.equal(page.data[0]?.group, "Raw Material");
  assert.equal(page.data[0]?.disabled, false);
});

test("draft purchase-order create is idempotent and never submits the ERPNext document", async () => {
  const { erp, inserted } = fakeErp();
  const domain = new Domain(erp, "Tenant Company");
  const body = {
    supplierId: "SUP-0001",
    scheduleDate: "2027-02-01",
    lines: [{ itemCode: "ITEM-001", qty: 100, rate: 12.5, warehouse: "Stores - TC" }],
  };
  const first = await domain.createDraftPurchaseOrder("mysource-t1-po-0001", body);
  assert.equal(first.replayed, false);
  assert.equal(first.purchaseOrder.docStatus, "draft");
  assert.equal(inserted.length, 1);
  const saved = inserted[0]!.doc;
  assert.equal(saved.supplier, "SUP-0001");
  assert.equal(saved.company, "Tenant Company");
  assert.equal(saved.mymark_ref, "mysource-t1-po-0001");
  assert.equal(saved.docstatus, 0);

  const replay = await domain.createDraftPurchaseOrder("mysource-t1-po-0001", body);
  assert.equal(replay.replayed, true);
  assert.equal(replay.purchaseOrder.id, "PUR-ORD-0001");
  assert.equal(inserted.length, 1, "replay must not create a duplicate Purchase Order");
});

test("draft purchase-order idempotency rejects a changed payload", async () => {
  const { erp } = fakeErp();
  const domain = new Domain(erp, "Tenant Company");
  const body = {
    supplierId: "SUP-0001",
    scheduleDate: "2027-02-01",
    lines: [{ itemCode: "ITEM-001", qty: 100, rate: 12.5 }],
  };
  await domain.createDraftPurchaseOrder("mysource-t1-po-0002", body);
  await assert.rejects(
    () => domain.createDraftPurchaseOrder("mysource-t1-po-0002", {
      ...body,
      lines: [{ itemCode: "ITEM-001", qty: 101, rate: 12.5 }],
    }),
    (error: { code?: string; status?: number }) => error.code === "IDEMPOTENCY_CONFLICT" && error.status === 409,
  );
});

test("draft purchase-order schema rejects invalid dates, empty lines and unknown fields", () => {
  const result = PurchaseOrderCreate.safeParse({
    supplierId: "SUP-0001",
    scheduleDate: "not-a-date",
    lines: [],
    submit: true,
  });
  assert.equal(result.success, false);
});

test("supplier and purchase-order webhook events pass the strict inbound event contract", () => {
  for (const event of ["supplier.created", "supplier.updated", "purchase_order.submitted", "purchase_order.cancelled"]) {
    const result = InboundEventSchema.safeParse({
      event,
      doctype: event.startsWith("supplier") ? "Supplier" : "Purchase Order",
      name: "DOC-0001",
      modified: "2027-01-01 10:00:00",
      mymark_ref: "mysource-test-0001",
    });
    assert.equal(result.success, true, `expected ${event} to be accepted`);
  }
});
