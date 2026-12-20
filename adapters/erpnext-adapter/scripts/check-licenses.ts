// Licence gate for the adapter's RUNTIME dependencies (what ships in the container image).
// Reads package-lock.json only: no network, no extra package. Fails on a licence outside the allowlist,
// a missing licence field, or a lockfile that is not version 3.
//   node scripts/check-licenses.ts

import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ALLOWED = new Set(["MIT", "ISC", "BSD-2-Clause", "BSD-3-Clause", "Apache-2.0", "0BSD"]);

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const lock = JSON.parse(readFileSync(path.join(root, "package-lock.json"), "utf8")) as {
  lockfileVersion: number;
  packages: Record<string, { version?: string; license?: string; dev?: boolean }>;
};
if (lock.lockfileVersion !== 3) {
  console.error(`licence check: expected lockfileVersion 3, got ${lock.lockfileVersion}`);
  process.exit(1);
}

let bad = 0;
let count = 0;
for (const [key, p] of Object.entries(lock.packages)) {
  if (key === "" || p.dev) continue; // the adapter itself (UNLICENSED, proprietary) and dev-only tools
  count++;
  const name = key.replace(/^.*node_modules\//, "");
  // A simple "A OR B" expression passes if any option is allowed; anything else must match exactly.
  const options = (p.license ?? "").replace(/[()]/g, "").split(/\s+OR\s+/);
  const ok = options.some((o) => ALLOWED.has(o.trim()));
  console.log(`${ok ? "ok  " : "FAIL"} ${name}@${p.version ?? "?"} ${p.license ?? "(no licence field)"}`);
  if (!ok) bad++;
}
console.log(`licence check: ${count} runtime packages, ${bad} outside the allowlist (${[...ALLOWED].join(", ")})`);
process.exit(bad ? 1 : 0);
