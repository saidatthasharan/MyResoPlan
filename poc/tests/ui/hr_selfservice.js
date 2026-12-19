// P8: Frappe HR employee self-service app (/hrms) in headless Chromium, phone viewport, through the HTTPS edge.
// Credentials come from environment variables set by test_unproven_ui.py; nothing is hard-coded.
const { chromium, devices } = require("playwright");
(async () => {
	const out = { steps: [] };
	const base = "https://tenant-a.localhost";
	const shots = process.env.SHOT_DIR;
	// self-signed sandbox certificate (docs/phase-5/hardening.md); a real deployment uses a trusted certificate
	const browser = await chromium.launch();
	const ctx = await browser.newContext({ ...devices["Pixel 7"], ignoreHTTPSErrors: true });
	const page = await ctx.newPage();
	const errors = [];
	page.on("pageerror", (e) => errors.push(String(e).slice(0, 200)));
	try {
		await page.goto(base + "/hrms", { waitUntil: "networkidle", timeout: 60000 });
		out.steps.push({ step: "open /hrms", url: page.url() });
		await page.locator('input[type="email"], input[name="email"], input[type="text"]').first().fill(process.env.EMP_USER);
		await page.locator('input[type="password"]').first().fill(process.env.EMP_PASS);
		const [resp] = await Promise.all([
			page.waitForResponse((r) => r.url().includes("/api/method/login"), { timeout: 60000 }),
			page.getByRole("button", { name: /log ?in/i }).first().click(),
		]);
		out.steps.push({ step: "login request", status: resp.status() });
		await page.waitForURL((u) => u.pathname.startsWith("/hrms") && !u.pathname.includes("login"), { timeout: 60000 });
		await page.waitForLoadState("networkidle");
		const homeText = await page.locator("body").innerText();
		out.steps.push({ step: "after login", url: page.url(), shows_first_name: homeText.includes(process.env.EMP_FIRST) });
		await page.screenshot({ path: `${shots}/hr-selfservice-home.png` });
		await page.goto(base + "/hrms/leave-applications", { waitUntil: "networkidle", timeout: 60000 });
		const leaveText = await page.locator("body").innerText();
		out.steps.push({ step: "leave applications", url: page.url(), mentions_leave: /leave/i.test(leaveText) });
		await page.screenshot({ path: `${shots}/hr-selfservice-leaves.png` });
	} catch (e) {
		out.error = String(e).slice(0, 300);
		await page.screenshot({ path: `${shots}/hr-selfservice-error.png` }).catch(() => {});
	}
	out.page_errors = errors;
	await browser.close();
	console.log(JSON.stringify(out));
})();
