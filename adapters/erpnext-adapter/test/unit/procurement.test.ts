import { test } from "node:test";
import assert from "node:assert/strict";
import type { ErpClient } from "../../src/erp.ts";
import { Domain, PurchaseOrderCreate } from "../../src/domain.ts";
import { InboundEventSchema } from "../../src/webhooks.ts";

function fakeErp() {
  const inserted: Array<{ doctype: string; doc: Record<string, unknown> }> = [];
  const docs = new Map<string, Record<string, unknown>>();
  const receipt = {
    name: "MAT-PRE-0001", company: "Tenant Company", supplier: "SUP-0001",
    posting_date: "2027-01-01", status: "To Bill", docstatus: 1, currency: "INR",
    grand_total: 1250, modified: "2027-01-01 10:00:00",
    items: [{ item_code: "ITEM-001", qty: 100, rejected_qty: 2, warehouse: "Stores - TC", purchase_order: "PUR-ORD-0001", purchase_order_item: "row-po-1" }],
  };
  const invoice = {
    name: "PINV-0001", company: "Tenant Company", supplier: "SUP-0001", bill_no: "ACME-2027-01",
    bill_date: "2027-01-01", posting_date: "2027-01-02", due_date: "2027-02-01",
    status: "Unpaid", docstatus: 1, currency: "INR", grand_total: 1250, outstanding_amount: 1250,
    modified: "2027-01-02 10:00:00",
    items: [{ item_code: "ITEM-001", qty: 100, rate: 12.5, amount: 1250, purchase_order: "PUR-ORD-0001", purchase_receipt: "MAT-PRE-0001", po_detail: "row-po-1" }],
  };
  docs.set("Purchase Receipt:MAT-PRE-0001", receipt);
  docs.set("Purchase Invoice:PINV-0001", invoice);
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
      if (doctype === "Purchase Receipt") return [{ name: receipt.name, supplier: receipt.supplier, posting_date: receipt.posting_date, status: receipt.status, docstatus: receipt.docstatus, currency: receipt.currency, grand_total: receipt.grand_total, modified: receipt.modified }];
      if (doctype === "Purchase Invoice") return [{ name: invoice.name, supplier: invoice.supplier, bill_no: invoice.bill_no, bill_date: invoice.bill_date, posting_date: invoice.posting_date, due_date: invoice.due_date, status: invoice.status, docstatus: invoice.docstatus, currency: invoice.currency, grand_total: invoice.grand_total, outstanding_amount: invoice.outstanding_amount, modified: invoice.modified }];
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
        ...(Array.isArray(body.items) ? { items: (body.items as Record<string, unknown>[]).map((item, index) => ({ ...item, name: `PO-ROW-${index + 1}` })) } : {}),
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
  assert.equal(first.purchaseOrder.lines[0]?.lineId, "PO-ROW-1");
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

test("purchase receipt reads map receipt quantities and PO lineage without writes", async () => {
  const { erp, inserted } = fakeErp();
  const domain = new Domain(erp, "Tenant Company");
  const page = await domain.listPurchaseReceipts({ limit: 20, offset: 0 });
  assert.equal(page.data[0]?.id, "MAT-PRE-0001");
  assert.equal(page.data[0]?.docStatus, "submitted");
  const receipt = await domain.getPurchaseReceipt("MAT-PRE-0001");
  assert.equal(receipt.purchaseOrderId, "PUR-ORD-0001");
  assert.equal(receipt.lines[0]?.quantity, 100);
  assert.equal(receipt.lines[0]?.rejectedQuantity, 2);
  assert.equal(inserted.length, 0);
  const otherTenant = new Domain(erp, "Other Company");
  await assert.rejects(() => otherTenant.getPurchaseReceipt("MAT-PRE-0001"), (error: { status?: number }) => error.status === 404);
});

test("supplier invoice reads expose invoice and receipt references without posting or payment", async () => {
  const { erp, inserted } = fakeErp();
  const domain = new Domain(erp, "Tenant Company");
  const page = await domain.listPurchaseInvoices({ supplierId: "SUP-0001", limit: 20, offset: 0 });
  assert.equal(page.data[0]?.supplierInvoiceNumber, "ACME-2027-01");
  const invoice = await domain.getPurchaseInvoice("PINV-0001");
  assert.equal(invoice.docStatus, "submitted");
  assert.equal(invoice.outstandingAmount, 1250);
  assert.equal(invoice.lines[0]?.purchaseOrderId, "PUR-ORD-0001");
  assert.equal(invoice.lines[0]?.purchaseReceiptId, "MAT-PRE-0001");
  assert.equal(inserted.length, 0);
  const otherTenant = new Domain(erp, "Other Company");
  await assert.rejects(() => otherTenant.getPurchaseInvoice("PINV-0001"), (error: { status?: number }) => error.status === 404);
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
