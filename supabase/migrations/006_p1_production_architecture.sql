-- ============================================================================
-- Migration 006: P1 Production Database Architecture & Data Integrity
-- Student Food AI — Non-destructive, idempotent, zero data loss.
-- Wrapped by the Supabase migration runner transaction (no inner BEGIN/COMMIT).
-- Enum comparisons use ::text so ALTER TYPE ... ADD VALUE runs safely inside
-- the same transaction block on PostgreSQL 12+ / 16 / 17.
-- ============================================================================

ALTER TYPE public.order_status ADD VALUE IF NOT EXISTS 'confirmed';
ALTER TYPE public.order_status ADD VALUE IF NOT EXISTS 'expired';

-- Prevent creating/promoting any admin user without a real Supabase auth_user_id.
-- NOT VALID preserves compatibility with any legacy rows while enforcing all new writes.
ALTER TABLE public.users
    DROP CONSTRAINT IF EXISTS chk_users_admin_requires_auth_uid;
ALTER TABLE public.users
    ADD CONSTRAINT chk_users_admin_requires_auth_uid
    CHECK (role <> 'admin' OR auth_user_id IS NOT NULL) NOT VALID;

-- ----------------------------------------------------------------------------
-- 1. ORDERS: Idempotency key, updated_at, and strict lifecycle enforcement
-- ----------------------------------------------------------------------------
ALTER TABLE public.orders
    ADD COLUMN IF NOT EXISTS idempotency_key TEXT,
    ADD COLUMN IF NOT EXISTS updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW();

CREATE UNIQUE INDEX IF NOT EXISTS uq_orders_idempotency_key
    ON public.orders (idempotency_key)
    WHERE idempotency_key IS NOT NULL;

CREATE OR REPLACE FUNCTION public.enforce_order_status_transition()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
    v_allowed BOOLEAN := FALSE;
BEGIN
    IF NEW.status IS NOT DISTINCT FROM OLD.status THEN
        NEW.updated_at := NOW();
        RETURN NEW;
    END IF;

    v_allowed := CASE OLD.status::text
        WHEN 'pending_payment'     THEN NEW.status::text IN ('confirmed', 'reserved', 'cancelled', 'expired')
        WHEN 'reserved'            THEN NEW.status::text IN ('confirmed', 'batched_for_courier', 'courier_assigned', 'picked_up', 'cancelled', 'expired', 'disputed')
        WHEN 'confirmed'           THEN NEW.status::text IN ('batched_for_courier', 'courier_assigned', 'picked_up', 'cancelled', 'expired', 'disputed')
        WHEN 'batched_for_courier' THEN NEW.status::text IN ('courier_assigned', 'cancelled', 'expired', 'disputed')
        WHEN 'courier_assigned'    THEN NEW.status::text IN ('picked_up', 'cancelled', 'expired', 'disputed')
        WHEN 'picked_up'           THEN NEW.status::text IN ('delivered', 'disputed')
        WHEN 'delivered'           THEN NEW.status::text IN ('disputed', 'refunded')
        WHEN 'disputed'            THEN NEW.status::text IN ('refunded', 'delivered')
        WHEN 'cancelled'           THEN FALSE
        WHEN 'expired'             THEN FALSE
        WHEN 'refunded'            THEN FALSE
        ELSE FALSE
    END;

    IF NOT v_allowed THEN
        RAISE EXCEPTION 'Invalid order status transition from % to %', OLD.status, NEW.status
            USING ERRCODE = 'check_violation';
    END IF;

    NEW.updated_at := NOW();
    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_orders_enforce_lifecycle ON public.orders;
CREATE TRIGGER trg_orders_enforce_lifecycle
    BEFORE UPDATE OF status ON public.orders
    FOR EACH ROW EXECUTE FUNCTION public.enforce_order_status_transition();

-- ----------------------------------------------------------------------------
-- 2. STUDENTS: Normalized unique Student ID + manual verification audit columns
-- ----------------------------------------------------------------------------
ALTER TABLE public.students
    ADD COLUMN IF NOT EXISTS verification_note TEXT,
    ADD COLUMN IF NOT EXISTS verified_by_admin UUID REFERENCES public.users(id) ON DELETE SET NULL,
    ADD COLUMN IF NOT EXISTS verified_at       TIMESTAMPTZ;

CREATE UNIQUE INDEX IF NOT EXISTS uq_students_student_id_code_norm
    ON public.students (UPPER(BTRIM(student_id_code)));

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
        AND verified_by_admin IS NULL
        AND verified_at IS NULL
    );

DROP POLICY IF EXISTS "students_self_update" ON public.students;
CREATE POLICY "students_self_update"
    ON public.students FOR UPDATE
    TO authenticated
    USING (
        EXISTS (
            SELECT 1 FROM public.users u
            WHERE u.id = user_id AND u.auth_user_id = (SELECT auth.uid())
        )
        AND verification_state = 'pending'
    )
    WITH CHECK (
        EXISTS (
            SELECT 1 FROM public.users u
            WHERE u.id = user_id AND u.auth_user_id = (SELECT auth.uid())
        )
        AND verification_state = 'pending'
    );

CREATE OR REPLACE FUNCTION public.protect_student_privileged_columns()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
    IF current_user NOT IN ('postgres', 'supabase_admin', 'service_role') THEN
        IF OLD.verification_state = 'verified' AND (
            NEW.student_id_code IS DISTINCT FROM OLD.student_id_code
            OR NEW.university_name IS DISTINCT FROM OLD.university_name
            OR NEW.university_email IS DISTINCT FROM OLD.university_email
        ) THEN
            RAISE EXCEPTION 'Forbidden: verified student identity fields cannot be modified by student';
        END IF;

        IF NEW.verification_state IS DISTINCT FROM OLD.verification_state
           OR NEW.verified_by_admin IS DISTINCT FROM OLD.verified_by_admin
           OR NEW.verified_at IS DISTINCT FROM OLD.verified_at
           OR NEW.daily_order_limit IS DISTINCT FROM OLD.daily_order_limit
           OR NEW.zero_waste_points IS DISTINCT FROM OLD.zero_waste_points
           OR NEW.total_saved_usd IS DISTINCT FROM OLD.total_saved_usd
           OR NEW.meals_rescued IS DISTINCT FROM OLD.meals_rescued
           OR NEW.false_report_count IS DISTINCT FROM OLD.false_report_count THEN
            RAISE EXCEPTION 'Forbidden: student verification and metrics are server-controlled';
        END IF;
    END IF;
    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_students_protect_privileged ON public.students;
CREATE TRIGGER trg_students_protect_privileged
    BEFORE UPDATE ON public.students
    FOR EACH ROW EXECUTE FUNCTION public.protect_student_privileged_columns();

-- ----------------------------------------------------------------------------
-- 3. COURIERS: Protect reputation, earnings, reserve & batch caps
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.protect_courier_privileged_columns()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
    IF current_user NOT IN ('postgres', 'supabase_admin', 'service_role') THEN
        IF NEW.trust_tier IS DISTINCT FROM OLD.trust_tier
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

DROP TRIGGER IF EXISTS trg_couriers_protect_privileged ON public.couriers;
CREATE TRIGGER trg_couriers_protect_privileged
    BEFORE UPDATE ON public.couriers
    FOR EACH ROW EXECUTE FUNCTION public.protect_courier_privileged_columns();

-- ----------------------------------------------------------------------------
-- 4. RESTAURANTS: Owner-scoped onboarding & privileged column protection
-- ----------------------------------------------------------------------------
DROP POLICY IF EXISTS "restaurants_owner_select" ON public.restaurants;
CREATE POLICY "restaurants_owner_select"
    ON public.restaurants FOR SELECT
    TO authenticated
    USING (
        EXISTS (
            SELECT 1 FROM public.users u
            WHERE u.id = owner_user_id AND u.auth_user_id = (SELECT auth.uid())
        )
    );

DROP POLICY IF EXISTS "restaurants_owner_insert" ON public.restaurants;
CREATE POLICY "restaurants_owner_insert"
    ON public.restaurants FOR INSERT
    TO authenticated
    WITH CHECK (
        EXISTS (
            SELECT 1 FROM public.users u
            WHERE u.id = owner_user_id AND u.auth_user_id = (SELECT auth.uid())
        )
        AND verification_state = 'pending'
        AND red_strikes = 0
        AND total_recovered_usd = 0
        AND commission_rate = 0.12
    );

CREATE OR REPLACE FUNCTION public.protect_restaurant_privileged_columns()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
    IF current_user NOT IN ('postgres', 'supabase_admin', 'service_role') THEN
        IF NEW.commission_rate IS DISTINCT FROM OLD.commission_rate
           OR NEW.verification_state IS DISTINCT FROM OLD.verification_state
           OR NEW.red_strikes IS DISTINCT FROM OLD.red_strikes
           OR NEW.freshness_score IS DISTINCT FROM OLD.freshness_score
           OR NEW.verified_fresh IS DISTINCT FROM OLD.verified_fresh
           OR NEW.total_recovered_usd IS DISTINCT FROM OLD.total_recovered_usd THEN
            RAISE EXCEPTION 'Forbidden: restaurant verification and financial fields are server-controlled';
        END IF;
    END IF;
    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_restaurants_protect_privileged ON public.restaurants;
CREATE TRIGGER trg_restaurants_protect_privileged
    BEFORE UPDATE ON public.restaurants
    FOR EACH ROW EXECUTE FUNCTION public.protect_restaurant_privileged_columns();

-- ----------------------------------------------------------------------------
-- 4B. PERSISTENT IDEMPOTENCY KEYS & PAYMENT PAYOUT/REFUND TRACKING
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.idempotency_keys (
    key             TEXT PRIMARY KEY,
    scope           TEXT NOT NULL,
    response_status INTEGER NOT NULL,
    response_body   JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE public.idempotency_keys ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.idempotency_keys FROM anon, authenticated;

ALTER TABLE public.payments
    ADD COLUMN IF NOT EXISTS payout_batch_id     UUID REFERENCES public.payouts(id) ON DELETE SET NULL,
    ADD COLUMN IF NOT EXISTS refunded_amount_usd NUMERIC(10, 2) NOT NULL DEFAULT 0 CHECK (refunded_amount_usd >= 0),
    ADD COLUMN IF NOT EXISTS updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW();

CREATE INDEX IF NOT EXISTS idx_payments_unsettled
    ON public.payments (status, payout_batch_id)
    WHERE payout_batch_id IS NULL;

-- ----------------------------------------------------------------------------
-- 5. FINANCIAL & AUDIT TABLE MINIMAL PRIVILEGES (Deny-by-default for anon)
-- ----------------------------------------------------------------------------
REVOKE ALL ON public.audit_logs FROM anon;
REVOKE INSERT, UPDATE, DELETE ON public.audit_logs FROM authenticated;
REVOKE ALL ON public.payments, public.transactions, public.payouts, public.refunds FROM anon;
REVOKE INSERT, UPDATE, DELETE ON public.payments, public.transactions, public.payouts, public.refunds FROM authenticated;
REVOKE INSERT, UPDATE, DELETE ON public.orders, public.order_items FROM authenticated;
REVOKE ALL ON public.users, public.students, public.couriers, public.voice_logs FROM anon;

-- ----------------------------------------------------------------------------
-- 5B. REALTIME PIN LEAK FIX & COMPLAINTS RLS HARDENING
-- ----------------------------------------------------------------------------
DO $$
BEGIN
    IF EXISTS (
        SELECT 1
        FROM pg_publication_tables
        WHERE pubname = 'supabase_realtime'
          AND schemaname = 'public'
          AND tablename = 'orders'
    ) THEN
        ALTER PUBLICATION supabase_realtime DROP TABLE public.orders;
    END IF;
EXCEPTION WHEN undefined_object THEN
    NULL;
END $$;

DROP POLICY IF EXISTS "orders_student_insert" ON public.orders;
DROP POLICY IF EXISTS "order_items_student_insert" ON public.order_items;

REVOKE ALL ON public.complaints FROM anon;
REVOKE UPDATE, DELETE ON public.complaints FROM authenticated;

DROP POLICY IF EXISTS "complaints_reporter_insert" ON public.complaints;
CREATE POLICY "complaints_reporter_insert"
    ON public.complaints FOR INSERT
    TO authenticated
    WITH CHECK (
        EXISTS (
            SELECT 1 FROM public.users u
            WHERE u.id = reporter_user_id AND u.auth_user_id = (SELECT auth.uid())
        )
        AND status = 'open'
        AND resolved_at IS NULL
        AND resolution_note IS NULL
        AND reviewed_by_admin IS NULL
        AND appeal_state = 'none'
    );

-- ----------------------------------------------------------------------------
-- 6. PIN RPC UPDATE: Allow 'confirmed' status alongside active pre-delivery states
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.get_my_order_pin(p_order_id UUID)
RETURNS TEXT
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_pin TEXT;
BEGIN
    IF auth.uid() IS NULL THEN
        RETURN NULL;
    END IF;

    SELECT o.delivery_pin INTO v_pin
    FROM public.orders o
    JOIN public.students s ON s.id = o.student_id
    JOIN public.users u ON u.id = s.user_id
    WHERE o.id = p_order_id
      AND u.auth_user_id = auth.uid()
      AND u.is_active = TRUE
      AND o.status::text IN ('reserved', 'confirmed', 'batched_for_courier', 'courier_assigned', 'picked_up')
      AND (o.pin_locked_until IS NULL OR o.pin_locked_until <= NOW())
      AND o.created_at >= NOW() - INTERVAL '24 hours';

    RETURN v_pin;
END;
$$;

REVOKE ALL ON FUNCTION public.get_my_order_pin(UUID) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.get_my_order_pin(UUID) TO authenticated;
