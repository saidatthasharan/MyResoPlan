// Operator tool for the audit trail (gap G8).
//
//   ADAPTER_CONFIG=/path/adapter.json npm run audit -- verify [--chain ID] [--json]
//   ADAPTER_CONFIG=/path/adapter.json npm run audit -- heads  [--json]
//   npm run audit -- verify --file PATH [--json]          (any audit file, e.g. a fallback file; no config needed)
//
// verify checks every chain (or one): records in sequence, each linked to the one before by its hash, no record
// changed, and the head row matching the last record. Exit code 0 = intact, 1 = broken, 2 = usage or set-up error.
// heads prints each chain's latest seq and hash. Copy that output somewhere the adapter cannot write (a ticket,
// another system): a later rewrite of the whole table will then no longer match the recorded heads.
// Works on the configured sink: the audit file, or the store (SQLite or Postgres). Never prints secrets.

import { parseArgs } from "node:util";
import { existsSync, readFileSync } from "node:fs";
import { hostname } from "node:os";
import { loadConfig } from "../src/config.ts";
import { openAdapterStore } from "../src/server.ts";
import { verifyAuditChain, verifyStoreChains, type ChainCheck } from "../src/audit.ts";

const USAGE = "usage: audit <verify|heads> [--chain ID] [--file PATH] [--json]";

class UsageError extends Error {}

function fileCheck(file: string): ChainCheck {
  if (!existsSync(file)) throw new UsageError(`audit file not found: ${file}`);
  const r = verifyAuditChain(file);
  const lines = readFileSync(file, "utf8").trimEnd().split("\n").filter(Boolean);
  const last = lines.at(-1);
  return { chain: `file:${file}`, ok: r.ok, records: r.lines, headSeq: r.lines, headHash: last ? (JSON.parse(last) as { hash: string }).hash : "", brokenAt: r.brokenAt, ...(r.ok ? {} : { problem: "link or hash broken" }) };
}

async function main(argv: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    strict: true,
    options: { chain: { type: "string" }, file: { type: "string" }, json: { type: "boolean", default: false } },
  });
  const command = positionals[0];
  if (positionals.length !== 1 || !["verify", "heads"].includes(command ?? "")) throw new UsageError(USAGE);

  let checks: ChainCheck[];
  if (values.file) checks = [fileCheck(values.file)];
  else {
    const file = process.env.ADAPTER_CONFIG;
    if (!file) throw new UsageError("set ADAPTER_CONFIG to the adapter config file, or pass --file");
    const cfg = loadConfig(file);
    if (cfg.audit.sink === "file") checks = [fileCheck(cfg.auditLogPath)];
    else {
      const store = await openAdapterStore(cfg, `audit-cli-${hostname()}-${process.pid}`);
      try {
        checks = await verifyStoreChains(store, values.chain);
      } finally {
        await store.close();
      }
    }
  }

  if (command === "heads") {
    const heads = checks.map((c) => ({ chain: c.chain, seq: c.headSeq, hash: c.headHash }));
    if (values.json) console.log(JSON.stringify({ at: new Date().toISOString(), heads }, null, 1));
    else {
      console.log(`audit heads at ${new Date().toISOString()}`);
      for (const h of heads) console.log(`${h.chain} ${h.seq} ${h.hash}`);
    }
    return 0;
  }

  const broken = checks.filter((c) => !c.ok);
  if (values.json) console.log(JSON.stringify({ ok: !broken.length, chains: checks }, null, 1));
  else {
    for (const c of checks) console.log(c.ok ? `${c.chain}: ${c.records} records, intact, head ${c.headSeq} ${c.headHash}` : `${c.chain}: BROKEN at ${c.brokenAt}: ${c.problem} (${c.records} records checked)`);
    console.log(broken.length ? `BROKEN: ${broken.length} of ${checks.length} chains` : `${checks.length} chains intact`);
  }
  return broken.length ? 1 : 0;
}

main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (e: unknown) => {
    console.error(e instanceof UsageError ? e.message : `audit: ${(e as Error).message}`);
    process.exit(2);
  },
);
