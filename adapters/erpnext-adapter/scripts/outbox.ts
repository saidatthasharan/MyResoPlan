// Operator tool for dead event deliveries (deliveries the adapter gave up on).
//
//   ADAPTER_CONFIG=/path/adapter.json npm run outbox -- list-dead  [filters] [--limit N] [--json]
//   ADAPTER_CONFIG=/path/adapter.json npm run outbox -- replay     --operator NAME --reason TEXT <filters> [--yes] [--json]
//   ADAPTER_CONFIG=/path/adapter.json npm run outbox -- purge-dead --operator NAME --reason TEXT --before ISO [filters] [--yes] [--json]
//   ADAPTER_CONFIG=/path/adapter.json npm run outbox -- actions    [--limit N] [--json]
//
// Filters: --tenant T (repeatable), --subscriber URL, --since ISO, --before ISO, --event ID (repeatable).
// replay and purge-dead are DRY RUNS unless --yes is given, and refuse to run without a filter.
// A running adapter copy delivers replayed rows with its normal retry rules; the event ID does not change.
// The tool works on the configured store (SQLite or Postgres) and never prints secrets or the database URL.

import { parseArgs } from "node:util";
import { hostname } from "node:os";
import { loadConfig } from "../src/config.ts";
import { openAdapterStore } from "../src/server.ts";
import type { DeadDelivery, DeadFilter, OutboxAction } from "../src/store.ts";

const USAGE = "usage: outbox <list-dead|replay|purge-dead|actions> [--tenant T] [--subscriber URL] [--since ISO] [--before ISO] [--event ID] [--operator NAME --reason TEXT] [--yes] [--limit N] [--json]";

class UsageError extends Error {}

function parseTime(name: string, v: string | undefined): number | undefined {
  if (v === undefined) return undefined;
  const t = Date.parse(v);
  if (!/^\d{4}-\d{2}-\d{2}/.test(v) || Number.isNaN(t)) throw new UsageError(`--${name} must be an ISO date or date-time, e.g. 2026-12-20 or 2026-12-20T10:00:00Z`);
  return t;
}

async function main(argv: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    strict: true,
    options: {
      tenant: { type: "string", multiple: true },
      subscriber: { type: "string" },
      since: { type: "string" },
      before: { type: "string" },
      event: { type: "string", multiple: true },
      operator: { type: "string" },
      reason: { type: "string" },
      yes: { type: "boolean", default: false },
      limit: { type: "string" },
      json: { type: "boolean", default: false },
    },
  });
  const command = positionals[0];
  if (positionals.length !== 1 || !["list-dead", "replay", "purge-dead", "actions"].includes(command ?? "")) throw new UsageError(USAGE);
  const file = process.env.ADAPTER_CONFIG;
  if (!file) throw new UsageError("Set ADAPTER_CONFIG to the adapter config file.");
  const cfg = loadConfig(file);

  for (const t of values.tenant ?? []) if (!cfg.tenants[t]) throw new UsageError(`unknown tenant "${t}" (configured: ${Object.keys(cfg.tenants).join(", ")})`);
  if (values.subscriber && !cfg.subscribers.some((s) => s.url === values.subscriber)) throw new UsageError("--subscriber must be one of the configured subscriber URLs");
  for (const id of values.event ?? []) if (!/^[0-9a-f-]{36}$/.test(id)) throw new UsageError(`--event "${id}" is not an event ID`);
  const limit = values.limit === undefined ? 100 : Number(values.limit);
  if (!Number.isInteger(limit) || limit < 1 || limit > 10000) throw new UsageError("--limit must be 1-10000");
  const filter: DeadFilter = {};
  if (values.tenant?.length) filter.tenants = values.tenant;
  if (values.subscriber) filter.subscriber = values.subscriber;
  if (values.event?.length) filter.eventIds = values.event;
  const since = parseTime("since", values.since);
  const before = parseTime("before", values.before);
  if (since !== undefined) filter.sinceMs = since;
  if (before !== undefined) filter.beforeMs = before;

  let action: OutboxAction | undefined;
  if (command === "replay" || command === "purge-dead") {
    if (!Object.keys(filter).length) throw new UsageError(`${command} needs at least one filter (--tenant, --event, --subscriber, --since or --before)`);
    if (command === "purge-dead" && before === undefined) throw new UsageError("purge-dead needs --before");
    if (!values.operator || !/^[A-Za-z0-9._@ -]{1,100}$/.test(values.operator)) throw new UsageError("--operator is required (1-100 letters, digits, . _ @ - or spaces)");
    if (!values.reason || values.reason.trim().length < 3 || values.reason.length > 500) throw new UsageError("--reason is required (3-500 characters)");
    action = { operator: values.operator, reason: values.reason.trim(), command };
  }

  const store = await openAdapterStore(cfg, `outbox-tool-${hostname()}-${process.pid}`);
  try {
    const now = Date.now();
    const out = (obj: unknown, text: () => void) => (values.json ? console.log(JSON.stringify(obj, null, 1)) : text());
    const table = (rows: DeadDelivery[]) => {
      for (const r of rows)
        console.log(`${r.eventId}  ${r.tenantId}  ${r.type}  ${r.erpDoctype}/${r.erpName}  -> ${new URL(r.subscriberUrl).host}  attempts=${r.attempts} replays=${r.replays}  died=${r.diedAt}  last_error=${r.lastError ?? "-"}`);
    };
    if (command === "list-dead") {
      const rows = await store.outboxListDead(filter, limit);
      out({ command, count: rows.length, rows }, () => {
        table(rows);
        console.log(`${rows.length} dead deliver${rows.length === 1 ? "y" : "ies"}${rows.length === limit ? ` (limit ${limit} reached; narrow the filter or raise --limit)` : ""}`);
      });
    } else if (command === "actions") {
      const rows = await store.outboxActions(limit);
      out({ command, count: rows.length, rows }, () => {
        for (const a of rows) console.log(`${a.at}  ${a.command}  rows=${a.rows}  operator=${a.operator}  reason=${JSON.stringify(a.reason)}  filter=${JSON.stringify(a.filter)}`);
        console.log(`${rows.length} recorded action(s)`);
      });
    } else {
      const dryRun = !values.yes;
      const rows = command === "replay" ? await store.outboxReplay(filter, action!, dryRun, now) : await store.outboxPurgeDead(filter, action!, dryRun, now);
      const verb = command === "replay" ? "replayed" : "purged";
      out({ command, dryRun, count: rows.length, rows }, () => {
        table(rows);
        console.log(dryRun ? `DRY RUN: ${rows.length} deliver${rows.length === 1 ? "y" : "ies"} would be ${verb}. Add --yes to do it.` : `${rows.length} deliver${rows.length === 1 ? "y" : "ies"} ${verb}${command === "replay" ? "; a running adapter copy will send them now" : ""}. Recorded in outbox_actions.`);
      });
    }
    return 0;
  } finally {
    await store.close();
  }
}

main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (e: unknown) => {
    // Never echo connection strings: print the error class and message only, with any URL credentials masked.
    const msg = (e instanceof Error ? e.message : String(e)).replace(/(postgres(?:ql)?:\/\/[^:/\s]+:)[^@\s]+@/g, "$1***@");
    console.error(e instanceof UsageError || (e instanceof Error && e.message.startsWith("refused:")) ? msg : `error: ${msg}`);
    process.exit(e instanceof UsageError || (e instanceof Error && e.message.startsWith("refused:")) ? 2 : 1);
  },
);
