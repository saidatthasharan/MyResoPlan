"""POC domain A: Accounting (tenant-a). Run: python3 test_accounting.py

Every check queries ERPNext after the action; nothing is assumed.
Reports are reconciled against the General Ledger, so reruns stay valid.
"""

from common import (
	SITES, TODAY, admin_client, by_account, ensure_api_user, expect_denied, gl_for, run_report, totals,
)
from erpclient import Results

DOMAIN = "accounting"
T = SITES["tenant-a"]
CO, AB = T["company"], T["abbr"]
R = Results(DOMAIN)
c = admin_client(DOMAIN)


def acct(name):
	return f"{name} - {AB}"


def fy_filters():
	return {
		"company": CO, "filter_based_on": "Fiscal Year", "from_fiscal_year": "2026", "to_fiscal_year": "2026",
		"periodicity": "Yearly", "period_start_date": "2026-01-01", "period_end_date": "2026-12-31",
	}


# A1 company + chart of accounts --------------------------------------------
try:
	comp = c.get_doc("Company", CO)
	accts = c.get_list("Account", filters=[["company", "=", CO], ["is_group", "=", 0]], fields=["root_type"], limit=1000)
	roots = sorted({a["root_type"] for a in accts})
	ok = comp["default_currency"] == "USD" and roots == ["Asset", "Equity", "Expense", "Income", "Liability"]
	R.record("A1 Company and chart of accounts exist", "Company in USD with ledger accounts under all 5 root types",
		f"{len(accts)} ledger accounts; root types {roots}; currency {comp['default_currency']}", ok, "api_log.jsonl")
except Exception as e:
	R.error("A1 Company and chart of accounts exist", "company + CoA", e)

# A2 journal entry -> GL -----------------------------------------------------
try:
	je = c.insert_and_submit("Journal Entry", {
		"company": CO, "posting_date": TODAY, "voucher_type": "Journal Entry", "user_remark": "POC: owner capital",
		"accounts": [
			{"account": acct("Cash"), "debit_in_account_currency": 50000},
			{"account": acct("Capital Stock"), "credit_in_account_currency": 50000},
		],
	})
	gl = gl_for(c, "Journal Entry", je["name"])
	d, cr = totals(gl)
	ba = by_account(gl)
	ok = je["docstatus"] == 1 and d == cr == 50000 and ba.get(acct("Cash")) == 50000 and ba.get(acct("Capital Stock")) == -50000
	R.record("A2 Journal entry posts balanced GL", "Dr Cash 50,000 / Cr Capital Stock 50,000",
		f"{je['name']} docstatus={je['docstatus']}; GL debit={d} credit={cr}; {ba}", ok)
except Exception as e:
	R.error("A2 Journal entry posts balanced GL", "balanced GL", e)

# masters ---------------------------------------------------------------------
c.ensure("Customer", "POC Customer A1", {"customer_name": "POC Customer A1", "customer_type": "Company"})
c.ensure("Supplier", "POC Supplier A1", {"supplier_name": "POC Supplier A1", "supplier_type": "Company"})
c.ensure("Item", "POC-SVC-CONSULT", {"item_code": "POC-SVC-CONSULT", "item_name": "POC Consulting Service",
	"item_group": "Services", "stock_uom": "Nos", "is_stock_item": 0})
c.ensure("Item", "POC-SVC-MAINT", {"item_code": "POC-SVC-MAINT", "item_name": "POC Maintenance Service",
	"item_group": "Services", "stock_uom": "Nos", "is_stock_item": 0})

# A3 sales invoice -------------------------------------------------------------
si = None
try:
	si = c.insert_and_submit("Sales Invoice", {
		"company": CO, "customer": "POC Customer A1", "posting_date": TODAY, "due_date": TODAY,
		"items": [{"item_code": "POC-SVC-CONSULT", "qty": 10, "rate": 1000, "income_account": acct("Service")}],
	})
	gl = gl_for(c, "Sales Invoice", si["name"])
	ba = by_account(gl)
	ok = si["grand_total"] == 10000 and si["outstanding_amount"] == 10000 and ba.get(acct("Debtors")) == 10000 and ba.get(acct("Service")) == -10000
	R.record("A3 Sales invoice -> receivable + income", "Grand total 10,000; Dr Debtors / Cr Service 10,000; outstanding 10,000",
		f"{si['name']} total={si['grand_total']} outstanding={si['outstanding_amount']}; GL {ba}", ok)
except Exception as e:
	R.error("A3 Sales invoice -> receivable + income", "SI posted", e)

# A4 purchase invoice ----------------------------------------------------------
pi = None
try:
	pi = c.insert_and_submit("Purchase Invoice", {
		"company": CO, "supplier": "POC Supplier A1", "posting_date": TODAY, "bill_no": "POC-BILL-A4", "due_date": TODAY,
		"items": [{"item_code": "POC-SVC-MAINT", "qty": 4, "rate": 500, "expense_account": acct("Cost of Goods Sold")}],
	})
	gl = gl_for(c, "Purchase Invoice", pi["name"])
	ba = by_account(gl)
	ok = pi["grand_total"] == 2000 and pi["outstanding_amount"] == 2000 and ba.get(acct("Creditors")) == -2000
	R.record("A4 Purchase invoice -> payable + expense", "Grand total 2,000; Cr Creditors 2,000; outstanding 2,000",
		f"{pi['name']} total={pi['grand_total']} outstanding={pi['outstanding_amount']}; GL {ba}", ok)
except Exception as e:
	R.error("A4 Purchase invoice -> payable + expense", "PI posted", e)


def pay(dt, dn, amount):
	pe = c.call("erpnext.accounts.doctype.payment_entry.payment_entry.get_payment_entry",
		{"dt": dt, "dn": dn, "party_amount": amount})
	pe["reference_no"] = f"POC-{dn}"
	pe["reference_date"] = TODAY
	pe["posting_date"] = TODAY
	return c.insert_and_submit("Payment Entry", pe)


# A5 partial customer payment, A6 full supplier payment --------------------------
try:
	pe = pay("Sales Invoice", si["name"], 6000)
	si2 = c.get_doc("Sales Invoice", si["name"])
	ok = pe["docstatus"] == 1 and pe["paid_amount"] == 6000 and si2["outstanding_amount"] == 4000 and si2["status"] == "Partly Paid"
	R.record("A5 Customer payment (partial)", "Receive 6,000; invoice outstanding 4,000, status Partly Paid",
		f"{pe['name']} paid={pe['paid_amount']}; invoice outstanding={si2['outstanding_amount']} status={si2['status']}", ok)
except Exception as e:
	R.error("A5 Customer payment (partial)", "outstanding 4,000", e)

try:
	pe2 = pay("Purchase Invoice", pi["name"], 2000)
	pi2 = c.get_doc("Purchase Invoice", pi["name"])
	ok = pe2["docstatus"] == 1 and pi2["outstanding_amount"] == 0 and pi2["status"] == "Paid"
	R.record("A6 Supplier payment (full)", "Pay 2,000; bill outstanding 0, status Paid",
		f"{pe2['name']} paid={pe2['paid_amount']}; bill outstanding={pi2['outstanding_amount']} status={pi2['status']}", ok)
except Exception as e:
	R.error("A6 Supplier payment (full)", "outstanding 0", e)

# A7 Accounts Receivable report vs invoice -----------------------------------------
try:
	ar = run_report(c, "Accounts Receivable", {"company": CO, "report_date": TODAY, "ageing_based_on": "Due Date", "range": "30, 60, 90, 120"})
	rows = [r for r in ar["result"] if isinstance(r, dict) and r.get("voucher_no") == si["name"]]
	val = rows[0]["outstanding"] if rows else None
	R.record("A7 Accounts Receivable report", f"Row for {si['name']} with outstanding 4,000",
		f"AR rows={len(ar['result'])}; this invoice outstanding={val}", val == 4000)
except Exception as e:
	R.error("A7 Accounts Receivable report", "AR shows 4,000", e)

# A8 Accounts Payable report: paid bill must not be open ----------------------------
try:
	ap = run_report(c, "Accounts Payable", {"company": CO, "report_date": TODAY, "ageing_based_on": "Due Date", "range": "30, 60, 90, 120"})
	rows = [r for r in ap["result"] if isinstance(r, dict) and r.get("voucher_no") == pi["name"]]
	R.record("A8 Accounts Payable report", f"Fully paid bill {pi['name']} not listed as open",
		f"AP rows={len(ap['result'])}; rows for this bill={len(rows)}", len(rows) == 0)
except Exception as e:
	R.error("A8 Accounts Payable report", "paid bill not open", e)

# A9 ledger-wide balance + trial balance ----------------------------------------------
try:
	all_gl = c.get_list("GL Entry", filters=[["company", "=", CO], ["is_cancelled", "=", 0]],
		fields=["account", "debit", "credit"], limit=100000)
	d, cr = totals(all_gl)
	tb = run_report(c, "Trial Balance", {"company": CO, "fiscal_year": "2026", "from_date": "2026-01-01", "to_date": "2026-12-31"})
	tot = [r for r in tb["result"] if isinstance(r, dict) and "Total" in str(r.get("account"))][0]
	ok = d == cr and round(tot["debit"], 2) == d and round(tot["credit"], 2) == cr
	R.record("A9 Ledger balances reconcile (GL = Trial Balance)", "Total GL debits = credits = Trial Balance totals",
		f"GL debit={d} credit={cr}; TB debit={tot['debit']} credit={tot['credit']} ({len(all_gl)} GL rows)", ok)
except Exception as e:
	R.error("A9 Ledger balances reconcile", "balanced", e)

# A10 P&L and Balance Sheet reconcile to GL ------------------------------------------------
try:
	accts = {a["name"]: a["root_type"] for a in c.get_list("Account", filters=[["company", "=", CO]], fields=["name", "root_type"], limit=1000)}
	bal = by_account(all_gl)
	income = -sum(v for k, v in bal.items() if accts.get(k) == "Income")
	expense = sum(v for k, v in bal.items() if accts.get(k) == "Expense")
	gl_profit = round(income - expense, 2)
	pl = run_report(c, "Profit and Loss Statement", fy_filters())
	prow = [r for r in pl["result"] if isinstance(r, dict) and "Profit" in str(r.get("account_name") or r.get("account"))]
	rep_profit = round(prow[-1].get("total", prow[-1].get("dec_2026", 0)), 2) if prow else None
	R.record("A10a Profit & Loss reflects transactions", "P&L net profit = GL income - expense",
		f"GL income={income} expense={expense} profit={gl_profit}; report profit={rep_profit}", rep_profit == gl_profit)

	assets = sum(v for k, v in bal.items() if accts.get(k) == "Asset")
	liab = -sum(v for k, v in bal.items() if accts.get(k) == "Liability")
	equity = -sum(v for k, v in bal.items() if accts.get(k) == "Equity")
	bs = run_report(c, "Balance Sheet", fy_filters())

	def bs_total(label):
		# summary rows are labelled with literal quotes, e.g. "'Total Asset (Debit)'"
		rows = [r for r in bs["result"] if isinstance(r, dict) and str(r.get("account_name") or "").strip("'").startswith(label)]
		return round(rows[0].get("total", rows[0].get("dec_2026", 0)), 2) if rows else None

	rep_assets = bs_total("Total Asset")
	rep_credit = bs_total("Total (Credit)")
	ok = round(assets, 2) == round(liab + equity + gl_profit, 2) and rep_assets == round(assets, 2) == rep_credit
	R.record("A10b Balance Sheet balances", "Assets = Liabilities + Equity + current profit; report assets = GL assets = report total credit",
		f"GL assets={round(assets,2)} liabilities={round(liab,2)} equity={round(equity,2)} profit={gl_profit}; report total assets={rep_assets} total credit={rep_credit}", ok)
except Exception as e:
	R.error("A10 Financial statements", "reconcile to GL", e)

# A11 role-based access ----------------------------------------------------------------------
try:
	acc_user = ensure_api_user(c, DOMAIN, "poc.accounts@tenant-a.example.com", ["Accounts User"])
	stock_user = ensure_api_user(c, DOMAIN, "poc.stock@tenant-a.example.com", ["Stock User"])
	got = acc_user.get_doc("Sales Invoice", si["name"])
	R.record("A11a Accounts User can read invoices via API", "200 with invoice data",
		f"read {got['name']} grand_total={got['grand_total']}", got["name"] == si["name"])
	denied, detail = expect_denied(lambda: stock_user.get_doc("Sales Invoice", si["name"]))
	R.record("A11b Stock User cannot read Sales Invoice", "403 / PermissionError", detail, denied)
	denied, detail = expect_denied(lambda: stock_user.insert("Journal Entry", {
		"company": CO, "posting_date": TODAY,
		"accounts": [{"account": acct("Cash"), "debit_in_account_currency": 1}, {"account": acct("Capital Stock"), "credit_in_account_currency": 1}]}))
	R.record("A11c Stock User cannot create Journal Entry", "403 / PermissionError", detail, denied)
	denied, detail = expect_denied(lambda: acc_user.request("DELETE", f"/api/resource/Company/{CO.replace(' ', '%20')}"))
	R.record("A11d Accounts User cannot delete Company", "403 / PermissionError", detail, denied)
except Exception as e:
	R.error("A11 Role-based access", "roles enforced", e)

R.save()
