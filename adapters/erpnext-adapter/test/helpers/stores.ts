// Test helper: fresh, isolated store locations for both backends.
// Postgres tests use the adapter's TEST database (URL from MYMARK_TEST_PG_URL or the secrets file
// adapter-postgres-test-url, never from git). Each location is a new schema, dropped at the end.

import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";
import pg from "pg";
import type { StoreConfig } from "../../src/store.ts";

const SECRETS = process.env.MYMARK_ADAPTER_SECRETS ?? "/root/.mymark-poc/adapter";
const urlFile = path.join(SECRETS, "adapter-postgres-test-url");
export const PG_URL: string | undefined = process.env.MYMARK_TEST_PG_URL ?? (existsSync(urlFile) ? readFileSync(urlFile, "utf8").trim() : undefined);
// CI sets MYMARK_REQUIRE_PG=1: a missing test database must fail the run, never silently skip the Postgres tests.
if (process.env.MYMARK_REQUIRE_PG === "1" && !PG_URL) throw new Error("MYMARK_REQUIRE_PG=1 but no Postgres test database is configured (MYMARK_TEST_PG_URL)");

const schemas: string[] = [];

/** A postgres:// URL whose connections use a brand-new schema. */
export async function freshPgUrl(): Promise<string> {
  if (!PG_URL) throw new Error("no Postgres test database configured");
  const schema = "t_" + randomBytes(6).toString("hex");
  const c = new pg.Client({ connectionString: PG_URL });
  await c.connect();
  await c.query(`CREATE SCHEMA ${schema}`);
  await c.end();
  schemas.push(schema);
  const u = new URL(PG_URL);
  u.searchParams.set("options", `-c search_path=${schema}`);
  return u.toString();
}

export async function dropTestSchemas(): Promise<void> {
  if (!PG_URL || !schemas.length) return;
  const c = new pg.Client({ connectionString: PG_URL });
  await c.connect();
  for (const s of schemas.splice(0)) await c.query(`DROP SCHEMA IF EXISTS ${s} CASCADE`);
  await c.end();
}

export interface Backend {
  name: "sqlite" | "postgres";
  /** false, or the reason the backend's tests are skipped. */
  skip: false | string;
  /** A new empty location; open it more than once to simulate several adapter copies. */
  location(): Promise<StoreConfig>;
}

export const BACKENDS: Backend[] = [
  { name: "sqlite", skip: false, location: async () => ({ kind: "sqlite", path: path.join(mkdtempSync(path.join(tmpdir(), "store-")), "state.sqlite") }) },
  { name: "postgres", skip: PG_URL ? false : "no Postgres test database (set MYMARK_TEST_PG_URL)", location: async () => ({ kind: "postgres", url: await freshPgUrl(), poolMax: 5 }) },
];
