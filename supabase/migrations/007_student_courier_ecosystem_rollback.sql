-- ============================================================================
-- RECOVERY ARTIFACT ONLY — NEVER RUN AS A FORWARD MIGRATION.
-- Rollback for 007_student_courier_ecosystem.sql.
-- Restores 006-level couriers_self_update and protect_courier_privileged_columns()
-- without weakening any 001–006 security hardening.
-- ============================================================================

-- 1. Restore 002 couriers_self_update policy definition (preserves owner scope)
DO $$
BEGIN
    IF EXISTS (
        SELECT 1 FROM pg_policies
        WHERE schemaname = 'public'
          AND tablename = 'couriers'
          AND policyname = 'couriers_self_update'
    ) THEN
        ALTER POLICY "couriers_self_update"
            ON public.couriers
            USING (
                EXISTS (
                    SELECT 1 FROM public.users u
                    WHERE u.id = user_id AND u.auth_user_id = (SELECT auth.uid())
                )
            )
            WITH CHECK (
                EXISTS (
                    SELECT 1 FROM public.users u
                    WHERE u.id = user_id AND u.auth_user_id = (SELECT auth.uid())
                )
            );
    END IF;
END $$;

-- 2. Remove 007 triggers & functions (keeping 006 trg_couriers_protect_privileged)
DROP TRIGGER IF EXISTS trg_orders_prevent_self_delivery ON public.orders;
DROP FUNCTION IF EXISTS public.prevent_order_self_delivery();

DROP TRIGGER IF EXISTS trg_couriers_enforce_eligibility ON public.couriers;
DROP FUNCTION IF EXISTS public.enforce_courier_eligibility();

-- 3. Restore 006 protect_courier_privileged_columns() & revoked EXECUTE ACL
CREATE OR REPLACE FUNCTION public.protect_courier_privileged_columns()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
    IF current_user NOT IN ('postgres', 'supabase_admin', 'service_role') THEN
        IF NEW.id IS DISTINCT FROM OLD.id
           OR NEW.user_id IS DISTINCT FROM OLD.user_id
           OR NEW.student_id IS DISTINCT FROM OLD.student_id
           OR NEW.trust_tier IS DISTINCT FROM OLD.trust_tier
           OR NEW.max_batch_size IS DISTINCT FROM OLD.max_batch_size
           OR NEW.completed_deliveries IS DISTINCT FROM OLD.completed_deliveries
           OR NEW.rating_avg IS DISTINCT FROM OLD.rating_avg
           OR NEW.rolling_reserve_usd IS DISTINCT FROM OLD.rolling_reserve_usd
           OR NEW.total_earnings_usd IS DISTINCT FROM OLD.total_earnings_usd THEN
            RAISE EXCEPTION 'Forbidden: courier metrics and balances are server-controlled';
        END IF;
    END IF;
    RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.protect_courier_privileged_columns() FROM PUBLIC, anon, authenticated;

-- 4. Remove 007 indexes & constraints
DROP INDEX IF EXISTS public.idx_couriers_status_online;
DROP INDEX IF EXISTS public.idx_orders_available_delivery;
DROP INDEX IF EXISTS public.idx_orders_courier_active;

ALTER TABLE public.couriers
    DROP CONSTRAINT IF EXISTS chk_couriers_non_approved_offline,
    DROP CONSTRAINT IF EXISTS chk_couriers_unpaid_debt_nonneg;

-- 5. Remove 007 columns & enum type (WARNING: drops data stored in 007 columns)
ALTER TABLE public.couriers
    DROP COLUMN IF EXISTS courier_status,
    DROP COLUMN IF EXISTS date_of_birth,
    DROP COLUMN IF EXISTS legal_eligibility_declared,
    DROP COLUMN IF EXISTS terms_version,
    DROP COLUMN IF EXISTS applied_at,
    DROP COLUMN IF EXISTS age_verified_at,
    DROP COLUMN IF EXISTS reviewed_by_admin,
    DROP COLUMN IF EXISTS reviewed_at,
    DROP COLUMN IF EXISTS review_note,
    DROP COLUMN IF EXISTS courier_suspended_until,
    DROP COLUMN IF EXISTS courier_suspension_reason,
    DROP COLUMN IF EXISTS courier_unpaid_debt,
    DROP COLUMN IF EXISTS updated_at;

DROP TYPE IF EXISTS public.courier_status;

-- 6. Preserve least-privilege 004/006 table ACL on public.couriers
REVOKE ALL ON public.couriers FROM PUBLIC, anon;
REVOKE INSERT, DELETE, TRUNCATE ON public.couriers FROM authenticated;
GRANT SELECT, UPDATE ON public.couriers TO authenticated;
