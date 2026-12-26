-- ============================================================================
-- Migration 006: P1 Production Database Architecture & Data Integrity
-- Student Food AI — Non-destructive, zero-DROP, idempotent, fail-closed.
-- Wrapped by the Supabase migration runner transaction (no inner BEGIN/COMMIT).
-- Enum comparisons use ::text so ALTER TYPE ... ADD VALUE runs safely inside
-- the same transaction block on PostgreSQL 12+ / 16 / 17.
-- ============================================================================

ALTER TYPE public.order_status ADD VALUE IF NOT EXISTS 'confirmed';
ALTER TYPE public.order_status ADD VALUE IF NOT EXISTS 'expired';

-- Fail-closed check constraint: prevent creating/promoting any admin user
-- without a real Supabase auth_user_id (NOT VALID preserves legacy rows).
DO $$
DECLARE
    v_contype CHAR;
    v_condef  TEXT;
BEGIN
    SELECT c.contype, pg_get_constraintdef(c.oid)
    INTO v_contype, v_condef
    FROM pg_constraint c
    WHERE c.conrelid = 'public.users'::regclass
      AND c.conname = 'chk_users_admin_requires_auth_uid';

    IF NOT FOUND THEN
        ALTER TABLE public.users
            ADD CONSTRAINT chk_users_admin_requires_auth_uid
            CHECK (role <> 'admin' OR auth_user_id IS NOT NULL) NOT VALID;
    ELSIF v_contype IS DISTINCT FROM 'c'
       OR v_condef NOT ILIKE '%admin%'
       OR v_condef NOT ILIKE '%auth_user_id IS NOT NULL%' THEN
        RAISE EXCEPTION
            'Constraint definition mismatch for chk_users_admin_requires_auth_uid (refusing automatic modification). Actual: type=%, def=%',
            v_contype, v_condef;
    END IF;
END $$;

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

REVOKE ALL ON FUNCTION public.enforce_order_status_transition() FROM PUBLIC, anon, authenticated;

DO $$
DECLARE
    v_match_count INTEGER;
    v_table_name  TEXT;
    v_func_name   TEXT;
    v_tgtype      SMALLINT;
    v_tgenabled   TEXT;
    v_has_when    BOOLEAN;
    v_tgattr_txt  TEXT;
    v_trigger_def TEXT;
BEGIN
    SELECT COUNT(*)
    INTO v_match_count
    FROM pg_trigger t
    WHERE NOT t.tgisinternal
      AND t.tgname = 'trg_orders_enforce_lifecycle';

    IF v_match_count = 0 THEN
        CREATE TRIGGER trg_orders_enforce_lifecycle
            BEFORE UPDATE ON public.orders
            FOR EACH ROW EXECUTE FUNCTION public.enforce_order_status_transition();
    ELSIF v_match_count > 1 THEN
        RAISE EXCEPTION
            'Trigger definition conflict: found % triggers named trg_orders_enforce_lifecycle; refusing automatic modification',
            v_match_count;
    ELSE
        SELECT
            n.nspname || '.' || c.relname,
            pn.nspname || '.' || p.proname,
            t.tgtype,
            t.tgenabled::text,
            (t.tgqual IS NOT NULL),
            COALESCE(NULLIF(btrim(t.tgattr::text), ''), ''),
            pg_get_triggerdef(t.oid)
        INTO
            v_table_name, v_func_name, v_tgtype, v_tgenabled, v_has_when, v_tgattr_txt, v_trigger_def
        FROM pg_trigger t
        JOIN pg_class c ON c.oid = t.tgrelid
        JOIN pg_namespace n ON n.oid = c.relnamespace
        JOIN pg_proc p ON p.oid = t.tgfoid
        JOIN pg_namespace pn ON pn.oid = p.pronamespace
        WHERE NOT t.tgisinternal
          AND t.tgname = 'trg_orders_enforce_lifecycle';

        -- Expected tgtype = 19: ROW (1) + BEFORE (2) + UPDATE (16) on ALL columns (updated_at always maintained)
        IF v_table_name IS DISTINCT FROM 'public.orders'
           OR v_func_name IS DISTINCT FROM 'public.enforce_order_status_transition'
           OR v_tgtype IS DISTINCT FROM 19::smallint
           OR v_tgenabled = 'D'
           OR v_has_when
           OR v_tgattr_txt <> '' THEN
            RAISE EXCEPTION
                'Trigger definition mismatch for trg_orders_enforce_lifecycle (refusing automatic modification). Actual: table=%, function=%, tgtype=%, enabled=%, has_when=%, col_filter=%, def=%',
                v_table_name, v_func_name, v_tgtype, v_tgenabled, v_has_when, v_tgattr_txt, v_trigger_def;
        END IF;
    END IF;
END $$;

-- ----------------------------------------------------------------------------
-- 2. STUDENTS: Normalized unique Student ID + manual verification audit columns
-- ----------------------------------------------------------------------------
ALTER TABLE public.students
    ADD COLUMN IF NOT EXISTS verification_note TEXT,
    ADD COLUMN IF NOT EXISTS verified_by_admin UUID REFERENCES public.users(id) ON DELETE SET NULL,
    ADD COLUMN IF NOT EXISTS verified_at       TIMESTAMPTZ;

CREATE UNIQUE INDEX IF NOT EXISTS uq_students_student_id_code_norm
    ON public.students (UPPER(BTRIM(student_id_code)));

DO $$
DECLARE
    v_actual_cmd   TEXT;
    v_actual_roles TEXT[];
    v_actual_qual  TEXT;
    v_actual_check TEXT;
BEGIN
    -- students_self_insert: preserve all 004 restrictions + add verification_note/admin/at NULL checks
    SELECT p.cmd, ARRAY(SELECT unnest(p.roles::text[]) ORDER BY 1), p.qual, p.with_check
    INTO v_actual_cmd, v_actual_roles, v_actual_qual, v_actual_check
    FROM pg_policies p
    WHERE p.schemaname = 'public' AND p.tablename = 'students' AND p.policyname = 'students_self_insert';

    IF NOT FOUND THEN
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
                AND verification_note IS NULL
                AND verified_by_admin IS NULL
                AND verified_at IS NULL
            );
    ELSIF v_actual_cmd IS DISTINCT FROM 'INSERT'
       OR v_actual_roles IS DISTINCT FROM ARRAY['authenticated']::text[]
       OR v_actual_qual IS NOT NULL
       OR v_actual_check IS NULL
       OR v_actual_check NOT ILIKE '%auth.uid%'
       OR v_actual_check NOT ILIKE '%pending%'
       OR v_actual_check NOT ILIKE '%daily_order_limit%'
       OR v_actual_check NOT ILIKE '%false_report_count%'
       OR v_actual_check NOT ILIKE '%zero_waste_points%'
       OR v_actual_check NOT ILIKE '%total_saved_usd%'
       OR v_actual_check NOT ILIKE '%meals_rescued%' THEN
        RAISE EXCEPTION
            'Policy definition mismatch for public.students.students_self_insert (refusing automatic modification). Actual: cmd=%, roles=%, with_check=%',
            v_actual_cmd, v_actual_roles, v_actual_check;
    ELSIF v_actual_check NOT ILIKE '%verification_note%'
       OR v_actual_check NOT ILIKE '%verified_by_admin%'
       OR v_actual_check NOT ILIKE '%verified_at%' THEN
        -- Expected upgrade from hardened 004 policy via ALTER POLICY (zero DROP)
        ALTER POLICY "students_self_insert"
            ON public.students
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
                AND verification_note IS NULL
                AND verified_by_admin IS NULL
                AND verified_at IS NULL
            );
    END IF;

    -- students_self_update: owner can edit non-privileged fields ONLY while pending
    SELECT p.cmd, ARRAY(SELECT unnest(p.roles::text[]) ORDER BY 1), p.qual, p.with_check
    INTO v_actual_cmd, v_actual_roles, v_actual_qual, v_actual_check
    FROM pg_policies p
    WHERE p.schemaname = 'public' AND p.tablename = 'students' AND p.policyname = 'students_self_update';

    IF NOT FOUND THEN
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
    ELSIF v_actual_cmd IS DISTINCT FROM 'UPDATE'
       OR v_actual_roles IS DISTINCT FROM ARRAY['authenticated']::text[]
       OR v_actual_qual IS NULL
       OR v_actual_check IS NULL
       OR v_actual_qual NOT ILIKE '%auth.uid%'
       OR v_actual_qual NOT ILIKE '%pending%'
       OR v_actual_check NOT ILIKE '%auth.uid%'
       OR v_actual_check NOT ILIKE '%pending%' THEN
        RAISE EXCEPTION
            'Policy definition mismatch for public.students.students_self_update (refusing automatic modification). Actual: cmd=%, roles=%, qual=%, with_check=%',
            v_actual_cmd, v_actual_roles, v_actual_qual, v_actual_check;
    END IF;
END $$;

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

        IF NEW.id IS DISTINCT FROM OLD.id
           OR NEW.user_id IS DISTINCT FROM OLD.user_id
           OR NEW.verification_method IS DISTINCT FROM OLD.verification_method
           OR NEW.verification_note IS DISTINCT FROM OLD.verification_note
           OR NEW.verification_state IS DISTINCT FROM OLD.verification_state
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

REVOKE ALL ON FUNCTION public.protect_student_privileged_columns() FROM PUBLIC, anon, authenticated;

DO $$
DECLARE
    v_match_count INTEGER;
    v_table_name  TEXT;
    v_func_name   TEXT;
    v_tgtype      SMALLINT;
    v_tgenabled   TEXT;
    v_has_when    BOOLEAN;
    v_tgattr_txt  TEXT;
    v_trigger_def TEXT;
BEGIN
    SELECT COUNT(*)
    INTO v_match_count
    FROM pg_trigger t
    WHERE NOT t.tgisinternal
      AND t.tgname = 'trg_students_protect_privileged';

    IF v_match_count = 0 THEN
        CREATE TRIGGER trg_students_protect_privileged
            BEFORE UPDATE ON public.students
            FOR EACH ROW EXECUTE FUNCTION public.protect_student_privileged_columns();
    ELSIF v_match_count > 1 THEN
        RAISE EXCEPTION
            'Trigger definition conflict: found % triggers named trg_students_protect_privileged; refusing automatic modification',
            v_match_count;
    ELSE
        SELECT
            n.nspname || '.' || c.relname,
            pn.nspname || '.' || p.proname,
            t.tgtype,
            t.tgenabled::text,
            (t.tgqual IS NOT NULL),
            COALESCE(NULLIF(btrim(t.tgattr::text), ''), ''),
            pg_get_triggerdef(t.oid)
        INTO
            v_table_name, v_func_name, v_tgtype, v_tgenabled, v_has_when, v_tgattr_txt, v_trigger_def
        FROM pg_trigger t
        JOIN pg_class c ON c.oid = t.tgrelid
        JOIN pg_namespace n ON n.oid = c.relnamespace
        JOIN pg_proc p ON p.oid = t.tgfoid
        JOIN pg_namespace pn ON pn.oid = p.pronamespace
        WHERE NOT t.tgisinternal
          AND t.tgname = 'trg_students_protect_privileged';

        IF v_table_name IS DISTINCT FROM 'public.students'
           OR v_func_name IS DISTINCT FROM 'public.protect_student_privileged_columns'
           OR v_tgtype IS DISTINCT FROM 19::smallint
           OR v_tgenabled = 'D'
           OR v_has_when
           OR v_tgattr_txt <> '' THEN
            RAISE EXCEPTION
                'Trigger definition mismatch for trg_students_protect_privileged (refusing automatic modification). Actual: table=%, function=%, tgtype=%, enabled=%, has_when=%, col_filter=%, def=%',
                v_table_name, v_func_name, v_tgtype, v_tgenabled, v_has_when, v_tgattr_txt, v_trigger_def;
        END IF;
    END IF;
END $$;

-- ----------------------------------------------------------------------------
-- 3. COURIERS: Protect identity, reputation, earnings, reserve & batch caps
-- ----------------------------------------------------------------------------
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

DO $$
DECLARE
    v_match_count INTEGER;
    v_table_name  TEXT;
    v_func_name   TEXT;
    v_tgtype      SMALLINT;
    v_tgenabled   TEXT;
    v_has_when    BOOLEAN;
    v_tgattr_txt  TEXT;
    v_trigger_def TEXT;
BEGIN
    SELECT COUNT(*)
    INTO v_match_count
    FROM pg_trigger t
    WHERE NOT t.tgisinternal
      AND t.tgname = 'trg_couriers_protect_privileged';

    IF v_match_count = 0 THEN
        CREATE TRIGGER trg_couriers_protect_privileged
            BEFORE UPDATE ON public.couriers
            FOR EACH ROW EXECUTE FUNCTION public.protect_courier_privileged_columns();
    ELSIF v_match_count > 1 THEN
        RAISE EXCEPTION
            'Trigger definition conflict: found % triggers named trg_couriers_protect_privileged; refusing automatic modification',
            v_match_count;
    ELSE
        SELECT
            n.nspname || '.' || c.relname,
            pn.nspname || '.' || p.proname,
            t.tgtype,
            t.tgenabled::text,
            (t.tgqual IS NOT NULL),
            COALESCE(NULLIF(btrim(t.tgattr::text), ''), ''),
            pg_get_triggerdef(t.oid)
        INTO
            v_table_name, v_func_name, v_tgtype, v_tgenabled, v_has_when, v_tgattr_txt, v_trigger_def
        FROM pg_trigger t
        JOIN pg_class c ON c.oid = t.tgrelid
        JOIN pg_namespace n ON n.oid = c.relnamespace
        JOIN pg_proc p ON p.oid = t.tgfoid
        JOIN pg_namespace pn ON pn.oid = p.pronamespace
        WHERE NOT t.tgisinternal
          AND t.tgname = 'trg_couriers_protect_privileged';

        IF v_table_name IS DISTINCT FROM 'public.couriers'
           OR v_func_name IS DISTINCT FROM 'public.protect_courier_privileged_columns'
           OR v_tgtype IS DISTINCT FROM 19::smallint
           OR v_tgenabled = 'D'
           OR v_has_when
           OR v_tgattr_txt <> '' THEN
            RAISE EXCEPTION
                'Trigger definition mismatch for trg_couriers_protect_privileged (refusing automatic modification). Actual: table=%, function=%, tgtype=%, enabled=%, has_when=%, col_filter=%, def=%',
                v_table_name, v_func_name, v_tgtype, v_tgenabled, v_has_when, v_tgattr_txt, v_trigger_def;
        END IF;
    END IF;
END $$;

-- ----------------------------------------------------------------------------
-- 4. RESTAURANTS: Owner-scoped access & privileged column protection
--    NOTE: Merchant onboarding is executed via backend service_role; 004
--    intentionally omits GRANT INSERT ON public.restaurants TO authenticated.
--    restaurants_owner_insert is kept strictly hardened as defense-in-depth.
-- ----------------------------------------------------------------------------
DO $$
DECLARE
    v_actual_cmd   TEXT;
    v_actual_roles TEXT[];
    v_actual_qual  TEXT;
    v_actual_check TEXT;
BEGIN
    SELECT p.cmd, ARRAY(SELECT unnest(p.roles::text[]) ORDER BY 1), p.qual, p.with_check
    INTO v_actual_cmd, v_actual_roles, v_actual_qual, v_actual_check
    FROM pg_policies p
    WHERE p.schemaname = 'public' AND p.tablename = 'restaurants' AND p.policyname = 'restaurants_owner_select';

    IF NOT FOUND THEN
        CREATE POLICY "restaurants_owner_select"
            ON public.restaurants FOR SELECT
            TO authenticated
            USING (
                EXISTS (
                    SELECT 1 FROM public.users u
                    WHERE u.id = owner_user_id AND u.auth_user_id = (SELECT auth.uid())
                )
            );
    ELSIF v_actual_cmd IS DISTINCT FROM 'SELECT'
       OR v_actual_roles IS DISTINCT FROM ARRAY['authenticated']::text[]
       OR v_actual_qual IS NULL
       OR v_actual_check IS NOT NULL
       OR v_actual_qual NOT ILIKE '%auth.uid%'
       OR v_actual_qual NOT ILIKE '%owner_user_id%' THEN
        RAISE EXCEPTION
            'Policy definition mismatch for public.restaurants.restaurants_owner_select (refusing automatic modification). Actual: cmd=%, roles=%, qual=%',
            v_actual_cmd, v_actual_roles, v_actual_qual;
    END IF;

    SELECT p.cmd, ARRAY(SELECT unnest(p.roles::text[]) ORDER BY 1), p.qual, p.with_check
    INTO v_actual_cmd, v_actual_roles, v_actual_qual, v_actual_check
    FROM pg_policies p
    WHERE p.schemaname = 'public' AND p.tablename = 'restaurants' AND p.policyname = 'restaurants_owner_insert';

    IF NOT FOUND THEN
        CREATE POLICY "restaurants_owner_insert"
            ON public.restaurants FOR INSERT
            TO authenticated
            WITH CHECK (
                EXISTS (
                    SELECT 1 FROM public.users u
                    WHERE u.id = owner_user_id
                      AND u.auth_user_id = (SELECT auth.uid())
                      AND u.role = 'restaurant'
                      AND u.is_active = TRUE
                )
                AND verification_state = 'pending'
                AND red_strikes = 0
                AND strike_expires_at IS NULL
                AND verified_fresh = FALSE
                AND freshness_score = 98.00
                AND payout_hold_hours = 24
                AND contract_accepted_at IS NULL
                AND total_recovered_usd = 0
                AND commission_rate = 0.12
            );
    ELSIF v_actual_cmd IS DISTINCT FROM 'INSERT'
       OR v_actual_roles IS DISTINCT FROM ARRAY['authenticated']::text[]
       OR v_actual_qual IS NOT NULL
       OR v_actual_check IS NULL
       OR v_actual_check NOT ILIKE '%auth.uid%'
       OR v_actual_check NOT ILIKE '%restaurant%'
       OR v_actual_check NOT ILIKE '%pending%'
       OR v_actual_check NOT ILIKE '%verified_fresh%'
       OR v_actual_check NOT ILIKE '%payout_hold_hours%'
       OR v_actual_check NOT ILIKE '%strike_expires_at%'
       OR v_actual_check NOT ILIKE '%commission_rate%' THEN
        RAISE EXCEPTION
            'Policy definition mismatch for public.restaurants.restaurants_owner_insert (refusing automatic modification). Actual: cmd=%, roles=%, with_check=%',
            v_actual_cmd, v_actual_roles, v_actual_check;
    END IF;
END $$;

CREATE OR REPLACE FUNCTION public.protect_restaurant_privileged_columns()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
    IF current_user NOT IN ('postgres', 'supabase_admin', 'service_role') THEN
        IF NEW.id IS DISTINCT FROM OLD.id
           OR NEW.owner_user_id IS DISTINCT FROM OLD.owner_user_id
           OR NEW.commission_rate IS DISTINCT FROM OLD.commission_rate
           OR NEW.verification_state IS DISTINCT FROM OLD.verification_state
           OR NEW.red_strikes IS DISTINCT FROM OLD.red_strikes
           OR NEW.strike_expires_at IS DISTINCT FROM OLD.strike_expires_at
           OR NEW.freshness_score IS DISTINCT FROM OLD.freshness_score
           OR NEW.verified_fresh IS DISTINCT FROM OLD.verified_fresh
           OR NEW.payout_hold_hours IS DISTINCT FROM OLD.payout_hold_hours
           OR NEW.contract_accepted_at IS DISTINCT FROM OLD.contract_accepted_at
           OR NEW.total_recovered_usd IS DISTINCT FROM OLD.total_recovered_usd THEN
            RAISE EXCEPTION 'Forbidden: restaurant verification and financial fields are server-controlled';
        END IF;
    END IF;
    RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.protect_restaurant_privileged_columns() FROM PUBLIC, anon, authenticated;

DO $$
DECLARE
    v_match_count INTEGER;
    v_table_name  TEXT;
    v_func_name   TEXT;
    v_tgtype      SMALLINT;
    v_tgenabled   TEXT;
    v_has_when    BOOLEAN;
    v_tgattr_txt  TEXT;
    v_trigger_def TEXT;
BEGIN
    SELECT COUNT(*)
    INTO v_match_count
    FROM pg_trigger t
    WHERE NOT t.tgisinternal
      AND t.tgname = 'trg_restaurants_protect_privileged';

    IF v_match_count = 0 THEN
        CREATE TRIGGER trg_restaurants_protect_privileged
            BEFORE UPDATE ON public.restaurants
            FOR EACH ROW EXECUTE FUNCTION public.protect_restaurant_privileged_columns();
    ELSIF v_match_count > 1 THEN
        RAISE EXCEPTION
            'Trigger definition conflict: found % triggers named trg_restaurants_protect_privileged; refusing automatic modification',
            v_match_count;
    ELSE
        SELECT
            n.nspname || '.' || c.relname,
            pn.nspname || '.' || p.proname,
            t.tgtype,
            t.tgenabled::text,
            (t.tgqual IS NOT NULL),
            COALESCE(NULLIF(btrim(t.tgattr::text), ''), ''),
            pg_get_triggerdef(t.oid)
        INTO
            v_table_name, v_func_name, v_tgtype, v_tgenabled, v_has_when, v_tgattr_txt, v_trigger_def
        FROM pg_trigger t
        JOIN pg_class c ON c.oid = t.tgrelid
        JOIN pg_namespace n ON n.oid = c.relnamespace
        JOIN pg_proc p ON p.oid = t.tgfoid
        JOIN pg_namespace pn ON pn.oid = p.pronamespace
        WHERE NOT t.tgisinternal
          AND t.tgname = 'trg_restaurants_protect_privileged';

        IF v_table_name IS DISTINCT FROM 'public.restaurants'
           OR v_func_name IS DISTINCT FROM 'public.protect_restaurant_privileged_columns'
           OR v_tgtype IS DISTINCT FROM 19::smallint
           OR v_tgenabled = 'D'
           OR v_has_when
           OR v_tgattr_txt <> '' THEN
            RAISE EXCEPTION
                'Trigger definition mismatch for trg_restaurants_protect_privileged (refusing automatic modification). Actual: table=%, function=%, tgtype=%, enabled=%, has_when=%, col_filter=%, def=%',
                v_table_name, v_func_name, v_tgtype, v_tgenabled, v_has_when, v_tgattr_txt, v_trigger_def;
        END IF;
    END IF;
END $$;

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
REVOKE ALL ON public.idempotency_keys FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.idempotency_keys TO service_role;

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
REVOKE ALL ON public.complaints FROM anon;
REVOKE UPDATE, DELETE ON public.complaints FROM authenticated;

-- ----------------------------------------------------------------------------
-- 5B. REALTIME PIN LEAK GUARD, LEGACY POLICY CHECK & COMPLAINTS HARDENING
-- ----------------------------------------------------------------------------
DO $$
DECLARE
    v_actual_cmd   TEXT;
    v_actual_roles TEXT[];
    v_actual_qual  TEXT;
    v_actual_check TEXT;
BEGIN
    IF EXISTS (
        SELECT 1
        FROM pg_publication_tables
        WHERE pubname = 'supabase_realtime'
          AND schemaname = 'public'
          AND tablename = 'orders'
    ) THEN
        RAISE EXCEPTION 'Unsafe publication state: public.orders found in supabase_realtime; refusing automatic modification';
    END IF;

    IF EXISTS (
        SELECT 1 FROM pg_policies
        WHERE schemaname = 'public' AND tablename = 'orders' AND policyname = 'orders_student_insert'
    ) THEN
        RAISE EXCEPTION 'Unsafe legacy policy public.orders.orders_student_insert exists; refusing automatic modification';
    END IF;

    IF EXISTS (
        SELECT 1 FROM pg_policies
        WHERE schemaname = 'public' AND tablename = 'order_items' AND policyname = 'order_items_student_insert'
    ) THEN
        RAISE EXCEPTION 'Unsafe legacy policy public.order_items.order_items_student_insert exists; refusing automatic modification';
    END IF;

    SELECT p.cmd, ARRAY(SELECT unnest(p.roles::text[]) ORDER BY 1), p.qual, p.with_check
    INTO v_actual_cmd, v_actual_roles, v_actual_qual, v_actual_check
    FROM pg_policies p
    WHERE p.schemaname = 'public' AND p.tablename = 'complaints' AND p.policyname = 'complaints_reporter_insert';

    IF NOT FOUND THEN
        CREATE POLICY "complaints_reporter_insert"
            ON public.complaints FOR INSERT
            TO authenticated
            WITH CHECK (
                EXISTS (
                    SELECT 1 FROM public.users u
                    WHERE u.id = reporter_user_id AND u.auth_user_id = (SELECT auth.uid())
                )
                AND EXISTS (
                    SELECT 1 FROM public.orders o
                    WHERE o.id = order_id
                )
                AND status = 'open'
                AND resolved_at IS NULL
                AND resolution_note IS NULL
                AND reviewed_by_admin IS NULL
                AND appeal_state = 'none'
                AND appeal_note IS NULL
                AND trust_weight_used = 1.00
                AND collusion_flag = FALSE
                AND cross_buyer_yes = 0
                AND cross_buyer_no = 0
            );
    ELSIF v_actual_cmd IS DISTINCT FROM 'INSERT'
       OR v_actual_roles IS DISTINCT FROM ARRAY['authenticated']::text[]
       OR v_actual_qual IS NOT NULL
       OR v_actual_check IS NULL
       OR v_actual_check NOT ILIKE '%auth.uid%'
       OR v_actual_check NOT ILIKE '%reporter_user_id%' THEN
        RAISE EXCEPTION
            'Policy definition mismatch for public.complaints.complaints_reporter_insert (refusing automatic modification). Actual: cmd=%, roles=%, with_check=%',
            v_actual_cmd, v_actual_roles, v_actual_check;
    ELSIF v_actual_check NOT ILIKE '%orders%'
       OR v_actual_check NOT ILIKE '%resolved_at%'
       OR v_actual_check NOT ILIKE '%resolution_note%'
       OR v_actual_check NOT ILIKE '%reviewed_by_admin%'
       OR v_actual_check NOT ILIKE '%appeal_state%'
       OR v_actual_check NOT ILIKE '%appeal_note%'
       OR v_actual_check NOT ILIKE '%trust_weight_used%'
       OR v_actual_check NOT ILIKE '%collusion_flag%'
       OR v_actual_check NOT ILIKE '%cross_buyer_yes%'
       OR v_actual_check NOT ILIKE '%cross_buyer_no%' THEN
        -- Expected upgrade from 002 complaints_reporter_insert via ALTER POLICY (zero DROP)
        ALTER POLICY "complaints_reporter_insert"
            ON public.complaints
            WITH CHECK (
                EXISTS (
                    SELECT 1 FROM public.users u
                    WHERE u.id = reporter_user_id AND u.auth_user_id = (SELECT auth.uid())
                )
                AND EXISTS (
                    SELECT 1 FROM public.orders o
                    WHERE o.id = order_id
                )
                AND status = 'open'
                AND resolved_at IS NULL
                AND resolution_note IS NULL
                AND reviewed_by_admin IS NULL
                AND appeal_state = 'none'
                AND appeal_note IS NULL
                AND trust_weight_used = 1.00
                AND collusion_flag = FALSE
                AND cross_buyer_yes = 0
                AND cross_buyer_no = 0
            );
    END IF;
END $$;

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

REVOKE ALL ON FUNCTION public.get_my_order_pin(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_my_order_pin(UUID) TO authenticated, service_role;
