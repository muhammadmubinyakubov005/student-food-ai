-- ============================================================================
-- Rollback for Migration 006: P1 Production Architecture
-- Non-destructive: preserves ALL tables, columns, rows, enum values, AND
-- P0 security protections (delivery_pin, audit_logs immutability, users trigger).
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

-- Restore students_self_insert with pending-only safety intact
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
    );

-- Intentionally preserves:
-- - delivery_pin column-level revocation from Migration 005
-- - public.orders removal from supabase_realtime publication (prevents PIN WAL broadcast leak)
-- - public.complaints minimal privileges (anon revoked, authenticated UPDATE/DELETE revoked)
-- - audit_logs write revocation and immutability trigger
-- - idempotency_keys table and deny-by-default privileges
-- - all added columns & unique indexes (zero data loss)

COMMIT;
