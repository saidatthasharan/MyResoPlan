// Entry point: ADAPTER_CONFIG=/path/to/config.json node src/main.ts
import { loadConfig } from "./config.ts";
import { createAdapter } from "./server.ts";
import { existsSync, readFileSync } from "node:fs";
import { fallbackPathFor } from "./audit.ts";

const file = process.env.ADAPTER_CONFIG;
if (!file) {
  console.error("Set ADAPTER_CONFIG to the adapter config file (see config/adapter.example.json).");
  process.exit(2);
}
const cfg = loadConfig(file);
const app = await createAdapter(cfg);
app.server.listen(cfg.listen.port, cfg.listen.host, () => {
  console.log(`MyMark ERPNext adapter ${app.instanceId} (${app.store.kind} store, ${app.audit.kind} audit) listening on ${cfg.listen.host}:${cfg.listen.port} for tenants: ${Object.keys(cfg.tenants).join(", ")}`);
});
// Dead deliveries are kept until an operator replays or purges them (scripts/outbox.ts); say so if some are old.
const oldDead = await app.store.outboxDeadCount(Date.now() - cfg.outbox.retentionDays * 86400_000);
if (oldDead) console.warn(`WARNING: ${oldDead} dead event deliveries are older than ${cfg.outbox.retentionDays} days. Review them with: npm run outbox -- list-dead`);
// Store audit sink: records that could not be written to the store wait in the fallback file.
const fallback = fallbackPathFor(cfg.auditLogPath);
if (cfg.audit.sink === "store" && existsSync(fallback)) {
  const n = readFileSync(fallback, "utf8").split("\n").filter(Boolean).length;
  if (n) console.warn(`WARNING: ${n} audit records are in the fallback file ${fallback} (the store was unavailable). Check them with: npm run audit -- verify --file ${fallback}`);
}
const stop = () => app.close().then(() => process.exit(0));
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
