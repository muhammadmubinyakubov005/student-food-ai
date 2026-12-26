-- ============================================================================
-- RECOVERY ARTIFACT ONLY — NEVER RUN AS A FORWARD MIGRATION.
-- Rollback for Migration 005: P0 Security Hardening — Student Food AI
-- Preserves all tables, columns, rows, 004 onboarding restrictions, AND
-- delivery_pin confidentiality. Does NOT re-grant broad SELECT on public.orders
-- or access to anon.
-- ============================================================================

BEGIN;

-- Drop PIN RPC and privileged-column update trigger
DROP FUNCTION IF EXISTS public.get_my_order_pin(UUID);

DROP TRIGGER IF EXISTS trg_users_protect_privileged ON public.users;
DROP FUNCTION IF EXISTS public.protect_user_privileged_columns();

-- Restore hardened migration 004 users_self_insert policy (never weaken it)
DROP POLICY IF EXISTS "users_self_insert" ON public.users;
CREATE POLICY "users_self_insert"
    ON public.users FOR INSERT
    TO authenticated
    WITH CHECK (
        auth_user_id = (SELECT auth.uid())
        AND role IN ('student', 'restaurant', 'courier')
        AND is_active = TRUE
        AND unpaid_debt = 0
        AND suspended_until IS NULL
        AND suspension_reason IS NULL
        AND trust_weight = 1.00
    );

-- IMPORTANT: Intentionally NOT restoring anon privileges or full SELECT
-- (which would expose delivery_pin to couriers and restaurants).
-- All added columns (cancel_deadline_at, cancelled_at, payment_method,
-- payment_ref, pin_attempts, pin_locked_until, dietary_tags) are preserved
-- so zero order or batch data is lost during rollback.

COMMIT;
