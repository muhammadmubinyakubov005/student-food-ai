-- ============================================================================
-- RECOVERY ARTIFACT ONLY — NEVER RUN AS A FORWARD MIGRATION.
-- Rollback for Migration 006: P1 Production Architecture
-- Non-destructive: preserves ALL tables, columns, rows, enum values, 004
-- onboarding restrictions, AND P0 security protections from Migration 005
-- (delivery_pin, audit_logs immutability, users privileged trigger, PIN RPC ACL).
-- ============================================================================

BEGIN;

DROP TRIGGER IF EXISTS trg_orders_enforce_lifecycle ON public.orders;
DROP FUNCTION IF EXISTS public.enforce_order_status_transition();

DROP TRIGGER IF EXISTS trg_students_protect_privileged ON public.students;
DROP FUNCTION IF EXISTS public.protect_student_privileged_columns();

DROP TRIGGER IF EXISTS trg_couriers_protect_privileged ON public.couriers;
DROP FUNCTION IF EXISTS public.protect_courier_privileged_columns();

DROP TRIGGER IF EXISTS trg_restaurants_protect_privileged ON public.restaurants;
DROP FUNCTION IF EXISTS public.protect_restaurant_privileged_columns();

DROP POLICY IF EXISTS "students_self_update" ON public.students;
DROP POLICY IF EXISTS "restaurants_owner_select" ON public.restaurants;
DROP POLICY IF EXISTS "restaurants_owner_insert" ON public.restaurants;

-- Restore hardened migration 004 students_self_insert policy (never weaken it)
DROP POLICY IF EXISTS "students_self_insert" ON public.students;
CREATE POLICY "students_self_insert"
    ON public.students FOR INSERT
    TO authenticated
    WITH CHECK (
        EXISTS (
            SELECT 1 FROM public.users u
            WHERE u.id = user_id AND u.auth_user_id = (SELECT auth.uid())
        )
        AND verification_state = 'pending'
        AND daily_order_limit <= 2
        AND false_report_count = 0
        AND zero_waste_points = 0
        AND total_saved_usd = 0
        AND meals_rescued = 0
    );

-- Intentionally preserves:
-- - migration 005 delivery_pin column-level revocation and get_my_order_pin ACL
-- - migration 005 users_self_insert and trg_users_protect_privileged trigger
-- - public.orders exclusion from supabase_realtime publication
-- - public.complaints minimal privileges (anon revoked, authenticated UPDATE/DELETE revoked)
-- - audit_logs write revocation and immutability trigger
-- - idempotency_keys table and deny-by-default privileges (PUBLIC, anon, authenticated revoked)
-- - all added columns & unique indexes (zero data loss)

COMMIT;
