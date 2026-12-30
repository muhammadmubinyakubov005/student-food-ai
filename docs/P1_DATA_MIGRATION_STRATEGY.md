# P1 Data Migration Strategy (`store.ts` → Supabase PostgreSQL)

> **Safety Rule:** Never run unreviewed destructive SQL against production. Always verify a fresh backup before applying Migration `005` or `006`.

## 1. Pre-Migration Backup
1. Confirm **Supabase PITR / Daily Backup** is healthy in Dashboard → Database → Backups.
2. Take a manual schema + data snapshot via `pg_dump` (using a read-only/admin connection stored outside Git):
   ```bash
   pg_dump "$DATABASE_URL" --format=custom --no-owner --no-privileges -f backup_pre_p1.dump
   ```
3. Record baseline row counts:
   ```sql
   SELECT table_name,
          (xpath('/row/cnt/text()',
                 query_to_xml(format('SELECT count(*) AS cnt FROM %I.%I', table_schema, table_name), false, true, '')
          ))[1]::text::int AS row_count
   FROM information_schema.tables
   WHERE table_schema = 'public' AND table_type = 'BASE TABLE'
   ORDER BY table_name;
   ```

## 2. Migration Execution Order (All Idempotent)
1. `001_core_schema.sql` — 7 enums, 16 core tables, immutable `audit_logs` trigger.
2. `002_rls_security.sql` — enables RLS on all 16 tables.
3. `004_realtime_and_auth.sql` — enables Realtime ONLY on `food_batches` (`orders` excluded to protect `delivery_pin`).
4. `005_p0_security_hardening.sql` — fail-closed `users` trigger, `delivery_pin` column-level hiding, `get_my_order_pin` RPC, `dietary_tags` separation.
5. `006_p1_production_architecture.sql` — `confirmed`/`expired` order enum values, `idempotency_key` unique index, normalized `student_id_code` uniqueness, strict order lifecycle trigger, courier/student/restaurant privileged-column triggers, minimal privileges on financial/audit tables.

*(Note: `003_seed_pilot.sql` is strictly for isolated dev/staging environments — do NOT re-seed production.)*

## 3. Duplicate & Foreign Key Integrity Verification
Run before and after Migration `006`:
```sql
-- Check duplicate normalized Student IDs (must return 0 rows)
SELECT UPPER(BTRIM(student_id_code)) AS norm_id, COUNT(*)
FROM public.students
GROUP BY 1
HAVING COUNT(*) > 1;

-- Check orphaned orders / order_items / payments (must return 0 rows)
SELECT o.id FROM public.orders o
LEFT JOIN public.students s ON s.id = o.student_id
LEFT JOIN public.restaurants r ON r.id = o.restaurant_id
WHERE s.id IS NULL OR r.id IS NULL;

SELECT oi.id FROM public.order_items oi
LEFT JOIN public.orders o ON o.id = oi.order_id
LEFT JOIN public.food_batches b ON b.id = oi.food_batch_id
WHERE o.id IS NULL OR b.id IS NULL;

SELECT p.id FROM public.payments p
LEFT JOIN public.orders o ON o.id = p.order_id
WHERE o.id IS NULL;
```

## 4. Cutover from In-Memory `store.ts` to PostgreSQL
1. Verify `DATABASE_URL` is configured strictly as a **private server environment variable** on Render (never `NEXT_PUBLIC_*`).
2. Deploy `voice-server`: when `DATABASE_URL` is set, all operational API endpoints and `/ws/dashboard` read/write directly through `PgMarketplaceRepository` (`voice-server/src/db/repository.ts`) using ACID transactions (`SELECT ... FOR UPDATE`).
3. Verify restart persistence: create a test order on staging, restart the service, confirm the order, payment, and audit log remain intact.
4. Keep `store.ts` strictly as an isolated unit-test fallback when `DATABASE_URL` is absent.

## 5. Rollback Procedure
If any issue arises after applying `006`:
1. Execute `supabase/migrations/006_p1_production_architecture_rollback.sql` (non-destructive; keeps all rows, columns, and P0 `delivery_pin` + `audit_logs` protections intact).
2. Revert the `voice-server` deployment to the previous commit or restore from `backup_pre_p1.dump` if data recovery is required.
