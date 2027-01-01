// MyMark domain operations mapped onto ERPNext doctypes. Callers see MyMark field names, not ERPNext's.
// Doctype names are fixed in this file, never taken from input. The tenant's company is injected here.

import { z } from "zod";
import { AdapterError } from "./errors.ts";
import type { ErpClient, Filter } from "./erp.ts";

// ERPNext record names: printable, no control characters or angle brackets, at most 140 chars.
export const ErpName = z.string().min(1).max(140).regex(/^[^\u0000-\u001f<>]+$/, "invalid record id");
const SafeText = (max: number) => z.string().trim().min(1).max(max).regex(/^[^\u0000-\u001f<>]+$/, "invalid characters");
// Search text goes into a LIKE filter: letters, digits, space and a few punctuation marks only (no % or _ wildcards).
const SearchText = z.string().trim().max(60).regex(/^[\p{L}\p{N} .,&@'-]*$/u, "search may contain letters, digits, spaces and . , & @ ' - only");
const isoDate = z.iso.date();

export const IdempotencyKey = z.string().min(8).max(100).regex(/^[A-Za-z0-9._:-]+$/, "Idempotency-Key: 8-100 chars of A-Z a-z 0-9 . _ : -");

export const ListQuery = z.strictObject({
  search: SearchText.optional(),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  offset: z.coerce.number().int().min(0).max(100000).default(0),
});

export const ProcurementDocumentListQuery = z.strictObject({
  supplierId: ErpName.optional(),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  offset: z.coerce.number().int().min(0).max(100000).default(0),
});

export const CustomerCreate = z.strictObject({
  name: SafeText(140),
  type: z.enum(["Company", "Individual"]).default("Company"),
  customerGroup: SafeText(140).optional(),
  territory: SafeText(140).optional(),
});

export const PurchaseOrderCreate = z.strictObject({
  supplierId: ErpName,
  transactionDate: isoDate.optional(),
  scheduleDate: isoDate,
  lines: z.array(z.strictObject({
    itemCode: ErpName,
    qty: z.number().positive().max(1e9),
    rate: z.number().min(0).max(1e12).optional(),
    warehouse: ErpName.optional(),
  })).min(1).max(200),
});

export const SalesOrderCreate = z.strictObject({
  customerId: ErpName,
  orderDate: isoDate.optional(),
  deliveryDate: isoDate,
  submit: z.boolean().default(false),
  lines: z
    .array(
      z.strictObject({
        itemCode: ErpName,
        qty: z.number().positive().max(1e9),
        rate: z.number().min(0).max(1e12).optional(),
        warehouse: ErpName.optional(),
      }),
    )
    .min(1)
    .max(200),
});

function customerOut(d: Record<string, unknown>) {
  return {
    id: d.name,
    name: d.customer_name,
    type: d.customer_type,
    customerGroup: d.customer_group,
    territory: d.territory,
    disabled: d.disabled === 1,
    mymarkRef: d.mymark_ref ?? null,
    modifiedAt: d.modified,
  };
}

const CUSTOMER_FIELDS = ["name", "customer_name", "customer_type", "customer_group", "territory", "disabled", "mymark_ref", "modified"];

function salesOrderOut(d: Record<string, unknown>) {
  const items = Array.isArray(d.items) ? (d.items as Record<string, unknown>[]) : [];
  return {
    id: d.name,
    customerId: d.customer,
    status: d.status,
    docStatus: d.docstatus === 1 ? "submitted" : d.docstatus === 2 ? "cancelled" : "draft",
    orderDate: d.transaction_date,
    deliveryDate: d.delivery_date,
    currency: d.currency,
    grandTotal: d.grand_total,
    mymarkRef: d.mymark_ref ?? null,
    lines: items.map((i) => ({ itemCode: i.item_code, qty: i.qty, rate: i.rate, amount: i.amount, warehouse: i.warehouse })),
  };
}

function supplierOut(d: Record<string, unknown>) {
  return {
    id: d.name,
    name: d.supplier_name,
    type: d.supplier_type,
    group: d.supplier_group,
    country: d.country,
    disabled: d.disabled === 1,
    mymarkRef: d.mymark_ref ?? null,
    modifiedAt: d.modified,
  };
}
const SUPPLIER_FIELDS = ["name", "supplier_name", "supplier_type", "supplier_group", "country", "disabled", "mymark_ref", "modified"];

function purchaseOrderOut(d: Record<string, unknown>) {
  const items = Array.isArray(d.items) ? (d.items as Record<string, unknown>[]) : [];
  return {
    id: d.name,
    supplierId: d.supplier,
    status: d.status,
    docStatus: d.docstatus === 1 ? "submitted" : d.docstatus === 2 ? "cancelled" : "draft",
    transactionDate: d.transaction_date,
    scheduleDate: d.schedule_date,
    currency: d.currency,
    grandTotal: d.grand_total,
    mymarkRef: d.mymark_ref ?? null,
    lines: items.map((i) => ({ lineId: i.name, itemCode: i.item_code, qty: i.qty, rate: i.rate, amount: i.amount, warehouse: i.warehouse })),
  };
}

function purchaseReceiptOut(d: Record<string, unknown>) {
  const items = Array.isArray(d.items) ? (d.items as Record<string, unknown>[]) : [];
  return {
    id: d.name,
    supplierId: d.supplier,
    purchaseOrderId: items.find((item) => typeof item.purchase_order === "string")?.purchase_order ?? null,
    status: d.status,
    docStatus: d.docstatus === 1 ? "submitted" : d.docstatus === 2 ? "cancelled" : "draft",
    postingDate: d.posting_date,
    currency: d.currency,
    grandTotal: d.grand_total,
    modifiedAt: d.modified,
    lines: items.map((item) => ({
      itemCode: item.item_code,
      quantity: item.qty,
      rejectedQuantity: item.rejected_qty ?? 0,
      warehouse: item.warehouse,
      purchaseOrderId: item.purchase_order ?? null,
      purchaseOrderLineId: item.purchase_order_item ?? null,
    })),
  };
}

function purchaseInvoiceOut(d: Record<string, unknown>) {
  const items = Array.isArray(d.items) ? (d.items as Record<string, unknown>[]) : [];
  return {
    id: d.name,
    supplierId: d.supplier,
    supplierInvoiceNumber: d.bill_no ?? null,
    supplierInvoiceDate: d.bill_date ?? null,
    postingDate: d.posting_date,
    dueDate: d.due_date,
    status: d.status,
    docStatus: d.docstatus === 1 ? "submitted" : d.docstatus === 2 ? "cancelled" : "draft",
    currency: d.currency,
    grandTotal: d.grand_total,
    outstandingAmount: d.outstanding_amount,
    modifiedAt: d.modified,
    lines: items.map((item) => ({
      itemCode: item.item_code,
      quantity: item.qty,
      rate: item.rate,
      amount: item.amount,
      purchaseOrderId: item.purchase_order ?? null,
      purchaseReceiptId: item.purchase_receipt ?? null,
      purchaseOrderLineId: item.po_detail ?? null,
    })),
  };
}

export class Domain {
  private readonly erp: ErpClient;
  private readonly company: string;

  constructor(erp: ErpClient, company: string) {
    this.erp = erp;
    this.company = company;
  }

  async listCustomers(q: z.infer<typeof ListQuery>) {
    const filters: Filter[] = q.search ? [["customer_name", "like", `%${q.search}%`]] : [];
    const rows = await this.erp.getList("Customer", { fields: CUSTOMER_FIELDS, filters, limit: q.limit, start: q.offset, orderBy: "modified desc" });
    return { data: rows.map(customerOut), limit: q.limit, offset: q.offset };
  }

  async getCustomer(id: string) {
    return customerOut(await this.erp.getDoc("Customer", id));
  }

  /**
   * Idempotent create: the Idempotency-Key is stored in the unique custom field `mymark_ref`.
   * Replaying the same key returns the existing record (replayed=true); a different name under the
   * same key is a conflict. A race between two inserts is caught by the unique index (409) and re-read.
   */
  async createCustomer(key: string, body: z.infer<typeof CustomerCreate>): Promise<{ replayed: boolean; customer: ReturnType<typeof customerOut> }> {
    const existing = await this.findByRef("Customer", key, CUSTOMER_FIELDS);
    if (existing) return this.replayCustomer(existing, body.name);
    try {
      const doc = await this.erp.insert("Customer", {
        customer_name: body.name,
        customer_type: body.type,
        ...(body.customerGroup ? { customer_group: body.customerGroup } : {}),
        ...(body.territory ? { territory: body.territory } : {}),
        mymark_ref: key,
      });
      return { replayed: false, customer: customerOut(doc) };
    } catch (e) {
      if (e instanceof AdapterError && e.code === "CONFLICT") {
        const again = await this.findByRef("Customer", key, CUSTOMER_FIELDS);
        if (again) return this.replayCustomer(again, body.name);
      }
      throw e;
    }
  }

  private replayCustomer(existing: Record<string, unknown>, name: string) {
    if (existing.customer_name !== name)
      throw new AdapterError(409, "IDEMPOTENCY_CONFLICT", "This Idempotency-Key was already used for a different customer");
    return { replayed: true, customer: customerOut(existing) };
  }

  private async findByRef(doctype: string, key: string, fields: string[]) {
    const rows = await this.erp.getList(doctype, { fields, filters: [["mymark_ref", "=", key]], limit: 2 });
    return rows[0];
  }

  async listItems(q: z.infer<typeof ListQuery>) {
    const filters: Filter[] = [["disabled", "=", 0], ["is_sales_item", "=", 1]];
    if (q.search) filters.push(["item_name", "like", `%${q.search}%`]);
    const rows = await this.erp.getList("Item", {
      fields: ["item_code", "item_name", "item_group", "stock_uom", "is_stock_item", "standard_rate"],
      filters,
      limit: q.limit,
      start: q.offset,
      orderBy: "item_code asc",
    });
    return {
      data: rows.map((r) => ({ itemCode: r.item_code, name: r.item_name, group: r.item_group, uom: r.stock_uom, isStockItem: r.is_stock_item === 1, standardRate: r.standard_rate })),
      limit: q.limit,
      offset: q.offset,
    };
  }

  async listSuppliers(q: z.infer<typeof ListQuery>) {
    const filters: Filter[] = [["disabled", "=", 0]];
    if (q.search) filters.push(["supplier_name", "like", `%${q.search}%`]);
    const rows = await this.erp.getList("Supplier", {
      fields: SUPPLIER_FIELDS,
      filters,
      limit: q.limit,
      start: q.offset,
      orderBy: "modified desc",
    });
    return { data: rows.map(supplierOut), limit: q.limit, offset: q.offset };
  }

  async getSupplier(id: string) {
    return supplierOut(await this.erp.getDoc("Supplier", id));
  }

  private purchaseOrderMatches(existing: ReturnType<typeof purchaseOrderOut>, body: z.infer<typeof PurchaseOrderCreate>): boolean {
    return existing.supplierId === body.supplierId &&
      existing.lines.length === body.lines.length &&
      body.lines.every((line, index) => {
        const saved = existing.lines[index];
        return saved?.itemCode === line.itemCode &&
          Number(saved?.qty) === line.qty &&
          (line.rate === undefined || Number(saved?.rate) === line.rate) &&
          (line.warehouse === undefined || saved?.warehouse === line.warehouse);
      });
  }

  async createDraftPurchaseOrder(key: string, body: z.infer<typeof PurchaseOrderCreate>) {
    const existing = await this.findByRef("Purchase Order", key, ["name", "supplier"]);
    if (existing) {
      const saved = await this.getPurchaseOrder(String(existing.name));
      if (!this.purchaseOrderMatches(saved, body)) {
        throw new AdapterError(409, "IDEMPOTENCY_CONFLICT", "This Idempotency-Key was already used for a different purchase order");
      }
      return { replayed: true, purchaseOrder: saved };
    }

    const today = new Date().toISOString().slice(0, 10);
    let doc: Record<string, unknown>;
    try {
      doc = await this.erp.insert("Purchase Order", {
        supplier: body.supplierId,
        company: this.company,
        transaction_date: body.transactionDate ?? today,
        schedule_date: body.scheduleDate,
        mymark_ref: key,
        items: body.lines.map((line) => ({
          item_code: line.itemCode,
          qty: line.qty,
          schedule_date: body.scheduleDate,
          ...(line.rate !== undefined ? { rate: line.rate } : {}),
          ...(line.warehouse ? { warehouse: line.warehouse } : {}),
        })),
      });
    } catch (error) {
      if (error instanceof AdapterError && error.code === "CONFLICT") {
        const again = await this.findByRef("Purchase Order", key, ["name", "supplier"]);
        if (again) {
          const saved = await this.getPurchaseOrder(String(again.name));
          if (this.purchaseOrderMatches(saved, body)) return { replayed: true, purchaseOrder: saved };
          throw new AdapterError(409, "IDEMPOTENCY_CONFLICT", "This Idempotency-Key was already used for a different purchase order");
        }
      }
      throw error;
    }
    // Intentionally never submits the document. Approval and posting remain a separate ERP action.
    return { replayed: false, purchaseOrder: purchaseOrderOut(doc) };
  }

  async getPurchaseOrder(id: string) {
    const doc = await this.erp.getDoc("Purchase Order", id);
    if (doc.company !== this.company) throw new AdapterError(404, "NOT_FOUND", "Record not found");
    return purchaseOrderOut(doc);
  }

  async listPurchaseReceipts(q: z.infer<typeof ProcurementDocumentListQuery>) {
    const filters: Filter[] = [["company", "=", this.company]];
    if (q.supplierId) filters.push(["supplier", "=", q.supplierId]);
    const rows = await this.erp.getList("Purchase Receipt", {
      fields: ["name", "supplier", "posting_date", "status", "docstatus", "currency", "grand_total", "modified"],
      filters, limit: q.limit, start: q.offset, orderBy: "posting_date desc",
    });
    return {
      data: rows.map((row) => ({
        id: row.name, supplierId: row.supplier, postingDate: row.posting_date,
        status: row.status, docStatus: row.docstatus === 1 ? "submitted" : row.docstatus === 2 ? "cancelled" : "draft",
        currency: row.currency, grandTotal: row.grand_total, modifiedAt: row.modified,
      })),
      limit: q.limit, offset: q.offset,
    };
  }

  async getPurchaseReceipt(id: string) {
    const doc = await this.erp.getDoc("Purchase Receipt", id);
    if (doc.company !== this.company) throw new AdapterError(404, "NOT_FOUND", "Record not found");
    return purchaseReceiptOut(doc);
  }

  async listPurchaseInvoices(q: z.infer<typeof ProcurementDocumentListQuery>) {
    const filters: Filter[] = [["company", "=", this.company]];
    if (q.supplierId) filters.push(["supplier", "=", q.supplierId]);
    const rows = await this.erp.getList("Purchase Invoice", {
      fields: ["name", "supplier", "bill_no", "bill_date", "posting_date", "due_date", "status", "docstatus", "currency", "grand_total", "outstanding_amount", "modified"],
      filters, limit: q.limit, start: q.offset, orderBy: "posting_date desc",
    });
    return {
      data: rows.map((row) => ({
        id: row.name, supplierId: row.supplier, supplierInvoiceNumber: row.bill_no ?? null,
        supplierInvoiceDate: row.bill_date ?? null, postingDate: row.posting_date,
        dueDate: row.due_date, status: row.status,
        docStatus: row.docstatus === 1 ? "submitted" : row.docstatus === 2 ? "cancelled" : "draft",
        currency: row.currency, grandTotal: row.grand_total, outstandingAmount: row.outstanding_amount,
        modifiedAt: row.modified,
      })),
      limit: q.limit, offset: q.offset,
    };
  }

  async getPurchaseInvoice(id: string) {
    const doc = await this.erp.getDoc("Purchase Invoice", id);
    if (doc.company !== this.company) throw new AdapterError(404, "NOT_FOUND", "Record not found");
    return purchaseInvoiceOut(doc);
  }

  async createSalesOrder(key: string, body: z.infer<typeof SalesOrderCreate>) {
    const existing = await this.findByRef("Sales Order", key, ["name", "customer"]);
    if (existing) {
      if (existing.customer !== body.customerId)
        throw new AdapterError(409, "IDEMPOTENCY_CONFLICT", "This Idempotency-Key was already used for a different sales order");
      return { replayed: true, salesOrder: await this.getSalesOrder(String(existing.name)) };
    }
    const today = new Date().toISOString().slice(0, 10);
    let doc: Record<string, unknown>;
    try {
      doc = await this.erp.insert("Sales Order", {
        customer: body.customerId,
        company: this.company,
        transaction_date: body.orderDate ?? today,
        delivery_date: body.deliveryDate,
        mymark_ref: key,
        items: body.lines.map((l) => ({
          item_code: l.itemCode,
          qty: l.qty,
          delivery_date: body.deliveryDate,
          ...(l.rate !== undefined ? { rate: l.rate } : {}),
          ...(l.warehouse ? { warehouse: l.warehouse } : {}),
        })),
      });
    } catch (e) {
      if (e instanceof AdapterError && e.code === "CONFLICT") {
        const again = await this.findByRef("Sales Order", key, ["name", "customer"]);
        if (again) return { replayed: true, salesOrder: await this.getSalesOrder(String(again.name)) };
      }
      throw e;
    }
    if (body.submit) {
      // Explicit post action (architecture §3): submit the draft we just created.
      doc = (await this.erp.call("frappe.client.submit", { doc })) as Record<string, unknown>;
    }
    return { replayed: false, salesOrder: salesOrderOut(doc) };
  }

  async getSalesOrder(id: string) {
    const d = await this.erp.getDoc("Sales Order", id);
    if (d.company !== this.company) throw new AdapterError(404, "NOT_FOUND", "Record not found");
    return salesOrderOut(d);
  }

  async customerInvoices(customerId: string, q: z.infer<typeof ListQuery>) {
    await this.erp.getDoc("Customer", customerId); // 404 if the customer is not in this tenant
    const rows = await this.erp.getList("Sales Invoice", {
      fields: ["name", "posting_date", "due_date", "currency", "grand_total", "outstanding_amount", "status"],
      filters: [["customer", "=", customerId], ["docstatus", "=", 1], ["company", "=", this.company]],
      limit: q.limit,
      start: q.offset,
      orderBy: "posting_date desc",
    });
    return {
      data: rows.map((r) => ({ id: r.name, postingDate: r.posting_date, dueDate: r.due_date, currency: r.currency, grandTotal: r.grand_total, outstanding: r.outstanding_amount, status: r.status })),
      limit: q.limit,
      offset: q.offset,
    };
  }

  async customerArSummary(customerId: string) {
    await this.erp.getDoc("Customer", customerId);
    const rows = await this.erp.getList("Sales Invoice", {
      fields: ["outstanding_amount", "due_date", "currency"],
      filters: [["customer", "=", customerId], ["docstatus", "=", 1], ["company", "=", this.company], ["outstanding_amount", "!=", 0]],
      limit: 1000,
    });
    const today = new Date().toISOString().slice(0, 10);
    let outstanding = 0;
    let overdue = 0;
    for (const r of rows) {
      const amt = Number(r.outstanding_amount) || 0;
      outstanding += amt;
      if (typeof r.due_date === "string" && r.due_date < today) overdue += amt;
    }
    const round = (n: number) => Math.round(n * 100) / 100;
    return {
      customerId,
      openInvoices: rows.length,
      outstanding: round(outstanding),
      overdue: round(overdue),
      currencies: [...new Set(rows.map((r) => r.currency))],
      truncated: rows.length >= 1000,
    };
  }
}
