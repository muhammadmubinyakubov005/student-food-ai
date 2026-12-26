import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { Pool } from "pg";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "../..");
const DB_URL = (process.env.DATABASE_URL ?? "").trim();

const MIG_001 = fs.readFileSync(
  path.join(repoRoot, "supabase/migrations/001_core_schema.sql"),
  "utf8"
);

async function runInTx(pool: Pool, sql: string): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(sql);
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

async function resetPublicAndAuth(pool: Pool): Promise<void> {
  await pool.query(`
    DROP SCHEMA IF EXISTS public CASCADE;
    CREATE SCHEMA public;
    CREATE SCHEMA IF NOT EXISTS auth;
    CREATE TABLE IF NOT EXISTS auth.users (
      id UUID PRIMARY KEY,
      email TEXT UNIQUE NOT NULL
    );
  `);
}

describe("001_core_schema.sql — PostgreSQL 17 Idempotent Trigger Verification", { skip: !DB_URL }, () => {
  let pool: Pool;

  before(async () => {
    pool = new Pool({ connectionString: DB_URL });
    const ver = await pool.query<{ version: string }>(`SELECT version()`);
    console.log("PG ENGINE:", ver.rows[0].version);
    assert.match(ver.rows[0].version, /PostgreSQL 17\b/i, "Must execute against PostgreSQL 17");
  });

  after(async () => {
    if (pool) await pool.end();
  });

  it("0. Static guard: zero DROP/TRUNCATE/standalone DELETE/ALTER/UPDATE and uses pg_trigger", () => {
    assert.doesNotMatch(MIG_001, /\bDROP\s+TRIGGER\b/i);
    assert.doesNotMatch(MIG_001, /\bDROP\s+TABLE\b/i);
    assert.doesNotMatch(MIG_001, /\bTRUNCATE\b/i);
    assert.doesNotMatch(MIG_001, /^\s*(DELETE\s+FROM|ALTER\s+TABLE|UPDATE\s+public\.)/im);
    assert.match(MIG_001, /\bFROM\s+pg_trigger\b/i);
  });

  it("1. First run creates all objects & immutable trigger (blocks UPDATE/DELETE)", async () => {
    await resetPublicAndAuth(pool);
    await runInTx(pool, MIG_001);

    const tables = await pool.query<{ cnt: number }>(
      `SELECT COUNT(*)::int AS cnt FROM information_schema.tables
       WHERE table_schema = 'public' AND table_type = 'BASE TABLE'`
    );
    assert.equal(tables.rows[0].cnt, 16);

    const trig = await pool.query<{
      oid: string;
      tbl: string;
      fn: string;
      tgtype: number;
    }>(`
      SELECT
        t.oid::text AS oid,
        n.nspname || '.' || c.relname AS tbl,
        pn.nspname || '.' || p.proname AS fn,
        t.tgtype::int AS tgtype
      FROM pg_trigger t
      JOIN pg_class c ON c.oid = t.tgrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
      JOIN pg_proc p ON p.oid = t.tgfoid
      JOIN pg_namespace pn ON pn.oid = p.pronamespace
      WHERE NOT t.tgisinternal AND t.tgname = 'trg_audit_immutable_update'
    `);
    assert.equal(trig.rows.length, 1);
    assert.equal(trig.rows[0].tbl, "public.audit_logs");
    assert.equal(trig.rows[0].fn, "public.prevent_audit_log_mutation");
    assert.equal(trig.rows[0].tgtype, 27);

    // Runtime check: trigger blocks UPDATE and DELETE on audit_logs
    const ins = await pool.query<{ id: string }>(
      `INSERT INTO public.audit_logs (entity_type, entity_id, action)
       VALUES ('test', 'pg17-1', 'CREATED') RETURNING id`
    );
    await assert.rejects(
      () => pool.query(`UPDATE public.audit_logs SET action = 'TAMPER' WHERE id = $1`, [ins.rows[0].id]),
      /immutable/i
    );
    await assert.rejects(
      () => pool.query(`DELETE FROM public.audit_logs WHERE id = $1`, [ins.rows[0].id]),
      /immutable/i
    );
  });

  it("2. Second run (idempotency) succeeds without dropping/recreating trigger (same OID)", async () => {
    const before = await pool.query<{ oid: string }>(
      `SELECT oid::text AS oid FROM pg_trigger
       WHERE NOT tgisinternal AND tgname = 'trg_audit_immutable_update'`
    );
    assert.equal(before.rows.length, 1);

    await runInTx(pool, MIG_001);

    const after = await pool.query<{ oid: string }>(
      `SELECT oid::text AS oid FROM pg_trigger
       WHERE NOT tgisinternal AND tgname = 'trg_audit_immutable_update'`
    );
    assert.equal(after.rows.length, 1);
    assert.equal(after.rows[0].oid, before.rows[0].oid, "Trigger must NOT be dropped & recreated");
  });

  it("3. Pre-existing valid trigger passes inspection untouched (same OID)", async () => {
    await resetPublicAndAuth(pool);
    await runInTx(pool, MIG_001);
    const oidBefore = (
      await pool.query<{ oid: string }>(
        `SELECT oid::text AS oid FROM pg_trigger
         WHERE NOT tgisinternal AND tgname = 'trg_audit_immutable_update'`
      )
    ).rows[0].oid;

    await runInTx(pool, MIG_001);

    const oidAfter = (
      await pool.query<{ oid: string }>(
        `SELECT oid::text AS oid FROM pg_trigger
         WHERE NOT tgisinternal AND tgname = 'trg_audit_immutable_update'`
      )
    ).rows[0].oid;
    assert.equal(oidAfter, oidBefore);
  });

  it("4a. Misconfigured trigger (missing DELETE event) fails closed and is NOT modified", async () => {
    await resetPublicAndAuth(pool);
    await pool.query(`
      CREATE TABLE public.audit_logs (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        actor_user_id UUID,
        entity_type TEXT NOT NULL,
        entity_id TEXT NOT NULL,
        action TEXT NOT NULL,
        payload JSONB NOT NULL DEFAULT '{}'::jsonb,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE OR REPLACE FUNCTION public.prevent_audit_log_mutation()
      RETURNS TRIGGER LANGUAGE plpgsql SET search_path = '' AS $$
      BEGIN RAISE EXCEPTION 'audit_logs is immutable'; END; $$;
      CREATE TRIGGER trg_audit_immutable_update
        BEFORE UPDATE ON public.audit_logs
        FOR EACH ROW EXECUTE FUNCTION public.prevent_audit_log_mutation();
    `);
    const before = await pool.query<{ oid: string; tgtype: number }>(
      `SELECT oid::text AS oid, tgtype::int AS tgtype FROM pg_trigger
       WHERE NOT tgisinternal AND tgname = 'trg_audit_immutable_update'`
    );

    await assert.rejects(() => runInTx(pool, MIG_001), /Trigger definition mismatch/i);

    const after = await pool.query<{ oid: string; tgtype: number }>(
      `SELECT oid::text AS oid, tgtype::int AS tgtype FROM pg_trigger
       WHERE NOT tgisinternal AND tgname = 'trg_audit_immutable_update'`
    );
    assert.deepEqual(after.rows, before.rows, "Misconfigured trigger must NOT be auto-altered");
  });

  it("4b. Misconfigured trigger (wrong function) fails closed and is NOT modified", async () => {
    await resetPublicAndAuth(pool);
    await pool.query(`
      CREATE TABLE public.audit_logs (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        actor_user_id UUID,
        entity_type TEXT NOT NULL,
        entity_id TEXT NOT NULL,
        action TEXT NOT NULL,
        payload JSONB NOT NULL DEFAULT '{}'::jsonb,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE OR REPLACE FUNCTION public.dummy_noop_fn()
      RETURNS TRIGGER LANGUAGE plpgsql AS $$
      BEGIN RETURN NEW; END; $$;
      CREATE TRIGGER trg_audit_immutable_update
        BEFORE UPDATE OR DELETE ON public.audit_logs
        FOR EACH ROW EXECUTE FUNCTION public.dummy_noop_fn();
    `);
    const before = await pool.query<{ oid: string; fn: string }>(
      `SELECT t.oid::text AS oid, p.proname AS fn
       FROM pg_trigger t JOIN pg_proc p ON p.oid = t.tgfoid
       WHERE NOT t.tgisinternal AND t.tgname = 'trg_audit_immutable_update'`
    );

    await assert.rejects(() => runInTx(pool, MIG_001), /Trigger definition mismatch/i);

    const after = await pool.query<{ oid: string; fn: string }>(
      `SELECT t.oid::text AS oid, p.proname AS fn
       FROM pg_trigger t JOIN pg_proc p ON p.oid = t.tgfoid
       WHERE NOT t.tgisinternal AND t.tgname = 'trg_audit_immutable_update'`
    );
    assert.deepEqual(after.rows, before.rows, "Misconfigured trigger must NOT be auto-altered");
  });

  it("4c. Misconfigured trigger (wrong table) fails closed and is NOT modified", async () => {
    await resetPublicAndAuth(pool);
    await pool.query(`
      CREATE TABLE public.wrong_table (id INT PRIMARY KEY);
      CREATE OR REPLACE FUNCTION public.prevent_audit_log_mutation()
      RETURNS TRIGGER LANGUAGE plpgsql SET search_path = '' AS $$
      BEGIN RAISE EXCEPTION 'audit_logs is immutable'; END; $$;
      CREATE TRIGGER trg_audit_immutable_update
        BEFORE UPDATE OR DELETE ON public.wrong_table
        FOR EACH ROW EXECUTE FUNCTION public.prevent_audit_log_mutation();
    `);
    const before = await pool.query<{ oid: string; tbl: string }>(
      `SELECT t.oid::text AS oid, c.relname AS tbl
       FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
       WHERE NOT t.tgisinternal AND t.tgname = 'trg_audit_immutable_update'`
    );

    await assert.rejects(() => runInTx(pool, MIG_001), /Trigger definition mismatch/i);

    const after = await pool.query<{ oid: string; tbl: string }>(
      `SELECT t.oid::text AS oid, c.relname AS tbl
       FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
       WHERE NOT t.tgisinternal AND t.tgname = 'trg_audit_immutable_update'`
    );
    assert.deepEqual(after.rows, before.rows, "Misconfigured trigger must NOT be auto-altered");
  });
});
