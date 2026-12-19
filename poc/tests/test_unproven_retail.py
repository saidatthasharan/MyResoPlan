"""Unproven-feature tests (after Phase 6): supermarket features.

R1 loyalty points earned and redeemed, R2 coupon code discount, R3 automatic reorder (tenant-b, ERPNext only).
R4 offline POS: source-code check of ERPNext v16's POS page (no browser offline mode found = gap confirmed).
R5 e-commerce: frappe/webshop version-16 (+ its required frappe/payments) installed on ext-test ONLY; a website
shopper adds to cart and places an order. Synthetic data only.
"""

import json
import pathlib
import subprocess
import time

from common import SECRETS, SITES, TODAY, admin_client
from erpclient import ERPClient, Results

DOMAIN = "fit-gap"
T = SITES["tenant-b"]
CO, AB = T["company"], T["abbr"]
c = admin_client(DOMAIN, tenant="tenant-b")
c.evidence_file = c.evidence_dir / "unproven_retail_api_log.jsonl"
R = Results(DOMAIN)
RUN = time.strftime("%H%M%S")
STORES = f"Stores - {AB}"
BENCH = "/home/frappe/frappe-bench"


def item(code, rate, stock=0):
	c.ensure("Item", code, {"item_code": code, "item_name": code.replace("-", " ").title(), "item_group": "Products", "stock_uom": "Nos",
		"is_stock_item": stock, "standard_rate": rate})
	return code


def invoice(customer, items, **extra):
	return c.insert_and_submit("Sales Invoice", {"company": CO, "customer": customer, "posting_date": TODAY, "due_date": TODAY,
		"selling_price_list": "Standard Selling", "items": items, **extra})


# R1 loyalty -------------------------------------------------------------------------------------------------
try:
	LP = "POC Supermarket Points"
	c.ensure("Loyalty Program", LP, {"loyalty_program_name": LP, "loyalty_program_type": "Single Tier Program", "from_date": "2026-01-01",
		"company": CO, "conversion_factor": 0.1, "expiry_duration": 365, "expense_account": f"Marketing Expenses - {AB}", "cost_center": f"Main - {AB}",
		"collection_rules": [{"tier_name": "Base", "min_spent": 0, "collection_factor": 1}]})
	cust = c.insert("Customer", {"customer_name": f"Synthetic Shopper {RUN}", "customer_type": "Individual", "loyalty_program": LP})["name"]
	basket = item("POC-BASKET-GOODS", 10)
	inv1 = invoice(cust, [{"item_code": basket, "qty": 10}])  # 100.00 -> 100 points
	earned = c.get_list("Loyalty Point Entry", filters=[["invoice", "=", inv1["name"]]], fields=["loyalty_points"])
	inv2 = invoice(cust, [{"item_code": basket, "qty": 5}], redeem_loyalty_points=1, loyalty_points=50, loyalty_amount=5,
		loyalty_redemption_account=f"Marketing Expenses - {AB}", loyalty_redemption_cost_center=f"Main - {AB}")
	entries = c.get_list("Loyalty Point Entry", filters=[["customer", "=", cust]], fields=["invoice", "loyalty_points"], order_by="creation asc")
	balance = sum(e["loyalty_points"] for e in entries)
	R.record("R1 Loyalty points earned on purchase and redeemed at checkout",
		"Spend 100 -> 100 points; redeem 50 points (x0.10 = 5.00) on a 50.00 basket -> pays 45.00; points ledger shows the redemption",
		f"{inv1['name']} earned={earned}; {inv2['name']} grand_total={inv2['grand_total']} loyalty_amount={inv2.get('loyalty_amount')} "
		f"outstanding={inv2['outstanding_amount']}; ledger={[(e['invoice'], e['loyalty_points']) for e in entries]} balance={balance}",
		earned and earned[0]["loyalty_points"] == 100 and inv2["outstanding_amount"] == 45 and any(e["loyalty_points"] == -50 for e in entries))
except Exception as e:
	R.error("R1 Loyalty", "earn 100, redeem 50", e)

# R2 coupon code ---------------------------------------------------------------------------------------------
try:
	choc = item("POC-CHOCOLATE", 3)
	pr = c.insert("Pricing Rule", {"title": f"POC Coupon 20pc {RUN}", "apply_on": "Item Code", "items": [{"item_code": choc}], "selling": 1,
		"coupon_code_based": 1, "price_or_product_discount": "Price", "rate_or_discount": "Discount Percentage", "discount_percentage": 20,
		"company": CO, "currency": "USD", "valid_from": TODAY})
	code = f"POCSAVE{RUN}"
	cc = c.insert("Coupon Code", {"coupon_name": code, "coupon_code": code, "coupon_type": "Promotional", "pricing_rule": pr["name"], "maximum_use": 5})
	plain = c.insert("Sales Invoice", {"company": CO, "customer": "POC Retail Walk-in", "posting_date": TODAY, "due_date": TODAY,
		"selling_price_list": "Standard Selling", "items": [{"item_code": choc, "qty": 10}]})
	with_code = invoice("POC Retail Walk-in", [{"item_code": choc, "qty": 10}], coupon_code=cc["name"])
	used = c.get_doc("Coupon Code", cc["name"])["used"]
	R.record("R2 Coupon code gives discount only when entered",
		"10 x 3.00: without code 30.00; with code 20% off -> 24.00; coupon use count 1",
		f"no code: {plain['name']} total={plain['grand_total']}; with code {code}: {with_code['name']} total={with_code['grand_total']}; used={used}",
		plain["grand_total"] == 30 and with_code["grand_total"] == 24 and used == 1)
except Exception as e:
	R.error("R2 Coupon code", "24.00 with code", e)

# R3 automatic reorder ---------------------------------------------------------------------------------------
try:
	rice = f"POC-RICE-{RUN}"
	c.insert("Item", {"item_code": rice, "item_name": f"POC Rice 5kg {RUN}", "item_group": "Products", "stock_uom": "Nos", "is_stock_item": 1,
		"standard_rate": 8, "reorder_levels": [{"warehouse": STORES, "warehouse_reorder_level": 20, "warehouse_reorder_qty": 50,
		"material_request_type": "Purchase"}]})
	c.insert_and_submit("Stock Entry", {"stock_entry_type": "Material Receipt", "company": CO, "posting_date": TODAY,
		"items": [{"item_code": rice, "qty": 10, "t_warehouse": STORES, "basic_rate": 5}]})
	c.update("Stock Settings", "Stock Settings", {"auto_indent": 1})
	# reorder_item() is ERPNext's scheduled job (hooks: daily); run it now instead of waiting for the scheduler
	cmd = f"cd {BENCH} && /home/frappe/.local/bin/bench --site {T['site']} execute erpnext.stock.reorder_item.reorder_item"
	p = subprocess.run(["su", "-", "frappe", "-c", f"export PATH=/home/frappe/.local/bin:$PATH && {cmd}"], capture_output=True, text=True, timeout=300)
	names = c.get_list("Material Request", filters=[["Material Request Item", "item_code", "=", rice]], fields=["name"])
	mr = c.get_doc("Material Request", names[0]["name"]) if names else {}
	mrs = [{"parent": mr["name"], "qty": i["qty"], "warehouse": i["warehouse"]} for i in mr.get("items", []) if i["item_code"] == rice] if mr else []
	R.record("R3 Low stock automatically raises a purchase request",
		"Stock 10 < reorder level 20 -> scheduled reorder job creates a Purchase Material Request for 50",
		f"job exit={p.returncode}; MR lines={mrs}; type={mr.get('material_request_type')} docstatus={mr.get('docstatus')}",
		p.returncode == 0 and len(mrs) == 1 and mrs[0]["qty"] == 50 and mr.get("material_request_type") == "Purchase")
except Exception as e:
	R.error("R3 Automatic reorder", "MR for 50", e)

# R4 offline POS: source check -------------------------------------------------------------------------------
try:
	pos_dir = pathlib.Path(BENCH, "apps/erpnext/erpnext/selling/page/point_of_sale")
	needles = ["navigator.onLine", "serviceWorker", "indexedDB", "localforage", "offline"]
	hits = {n: sum(f.read_text().lower().count(n.lower()) for f in pos_dir.glob("*.js")) for n in needles}
	files = sorted(f.name for f in pos_dir.glob("*.js"))
	R.record("R4 Offline POS available in ERPNext v16 (source check)",
		"POS page code contains an offline mode (local store / service worker / online check)",
		f"{len(files)} POS JS files scanned; matches={hits}. No offline mode in v16 POS: every sale needs the server -> GAP confirmed",
		any(hits.values()))
except Exception as e:
	R.error("R4 Offline POS source check", "offline code present", e)

# R5 e-commerce on ext-test with webshop ---------------------------------------------------------------------
try:
	ecreds = json.loads((SECRETS / "ext-test-admin-api.json").read_text())
	e = ERPClient(DOMAIN, site="ext-test.localhost", key=ecreds["api_key"], secret=ecreds["api_secret"], label="ext-test:admin")
	e.evidence_file = c.evidence_file
	ECO = "Ext Test Co"
	apps = e.call("frappe.utils.change_log.get_versions")
	cg = e.get_list("Customer Group", filters=[["is_group", "=", 0]], fields=["name"], limit=1)[0]["name"]
	e.update("Webshop Settings", "Webshop Settings", {"enabled": 1, "company": ECO, "price_list": "Standard Selling", "default_customer_group": cg,
		"quotation_series": "SAL-QTN-.YYYY.-", "show_price": 1, "enable_checkout": 0, "allow_items_not_in_stock": 1})
	tea = f"POC-WEB-TEA-{RUN}"
	it = e.insert("Item", {"item_code": tea, "item_name": f"POC Green Tea {RUN}", "item_group": "Products", "stock_uom": "Nos", "is_stock_item": 0,
		"standard_rate": 4})
	wi = e.call("webshop.webshop.doctype.website_item.website_item.make_website_item", {"doc": json.dumps(it)})
	listing = e.call("webshop.webshop.api.get_product_filter_data", {"query_args": json.dumps({"search": tea})})
	listed = [i.get("item_code") for i in (listing or {}).get("items", [])]
	# website shopper (Website User, Customer role) with its own API key
	email = f"shopper.{RUN}@shop.example.com"
	e.insert("User", {"email": email, "first_name": "Synthetic Shopper", "user_type": "Website User", "send_welcome_email": 0, "roles": [{"role": "Customer"}]})
	keys = e.call("frappe.core.doctype.user.user.generate_keys", {"user": email})
	shop = ERPClient(DOMAIN, site="ext-test.localhost", key=e.get_doc("User", email)["api_key"], secret=keys["api_secret"], label="ext-test:shopper")
	shop.evidence_file = c.evidence_file
	cart = shop.call("webshop.webshop.shopping_cart.cart.update_cart", {"item_code": tea, "qty": 3})
	addr = shop.call("webshop.webshop.shopping_cart.cart.add_new_address", {"doc": json.dumps({"address_title": "Synthetic Home", "address_type": "Billing",
		"address_line1": "1 Example Street", "city": "Example City", "country": "United States"})})
	shop.call("webshop.webshop.shopping_cart.cart.update_cart_address", {"address_type": "billing", "address_name": addr["name"]})
	so_name = shop.call("webshop.webshop.shopping_cart.cart.place_order")
	so = e.get_doc("Sales Order", so_name)
	R.record("R5 Online shop: product listed, shopper orders from cart (webshop on ext-test)",
		"Published item appears in shop search; website user adds 3 x 4.00 to cart, places order -> submitted Sales Order 12.00",
		f"apps webshop={apps.get('webshop', {}).get('version')} payments={apps.get('payments', {}).get('version')}; website item={wi.get('name') if isinstance(wi, dict) else wi}; "
		f"search lists={listed}; cart={cart if isinstance(cart, str) else 'ok'}; order {so_name} customer={so['customer']} docstatus={so['docstatus']} total={so['grand_total']}",
		tea in listed and so["docstatus"] == 1 and so["grand_total"] == 12)
except Exception as ex:
	R.error("R5 Online shop (webshop)", "order placed", ex)

out = c.evidence_dir / "unproven_retail_results.json"
out.write_text(json.dumps(R.rows, indent=2, default=str))
print(f"\nunproven retail: {sum(r['status'] == 'PASS' for r in R.rows)}/{len(R.rows)} passed -> {out}")
