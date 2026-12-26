-- ============================================================================
-- Migration 008: Courier Order-Assignment Defense-in-Depth & Column Privacy
-- Addresses TASK 008 P2-1 and P3-3 without modifying Migration 007.
-- Non-destructive, zero-DROP, idempotent, fail-closed.
-- Wrapped by the Supabase migration runner transaction (no inner BEGIN/COMMIT).
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. FAIL-CLOSED PREREQUISITE CHECKS (requires Migration 007)
-- ----------------------------------------------------------------------------
DO $$
DECLARE
    v_missing_cols TEXT;
BEGIN
    SELECT string_agg(req.col, ', ' ORDER BY req.col)
    INTO v_missing_cols
    FROM (VALUES
        ('courier_status'),
        ('date_of_birth'),
        ('legal_eligibility_declared'),
        ('age_verified_at'),
        ('reviewed_by_admin'),
        ('review_note'),
        ('courier_unpaid_debt'),
        ('courier_suspended_until')
    ) AS req(col)
    WHERE NOT EXISTS (
        SELECT 1
        FROM information_schema.columns
        WHERE table_schema = 'public'
          AND table_name = 'couriers'
          AND column_name = req.col
    );

    IF v_missing_cols IS NOT NULL THEN
        RAISE EXCEPTION
            'Migration 007 prerequisite missing on public.couriers (missing columns: %); refusing to apply 008',
            v_missing_cols;
    END IF;
END $$;

-- ----------------------------------------------------------------------------
-- 2. P2-1: HARDEN public.prevent_order_self_delivery() WITH FULL ELIGIBILITY
--    - Separates INSERT vs UPDATE handling (never references OLD on INSERT).
--    - Acquires FOR SHARE on public.couriers following orders -> couriers
--      lock ordering (matching acceptOrderAsCourier & verifyDeliveryPin).
--    - Runs eligibility checks strictly when assigning or changing courier_id,
--      preserving legitimate in-flight order transitions (picked_up -> delivered,
--      disputed, cancelled, expired, refunded) even if courier later gets locked.
--    - Validates adult (18+) unambiguously, rejecting NULL & future DOBs.
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.prevent_order_self_delivery()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
    v_assigning_courier          BOOLEAN := FALSE;
    v_student_user_id            UUID;
    v_courier_user_id            UUID;
    v_courier_status             TEXT;
    v_date_of_birth              DATE;
    v_legal_eligibility_declared BOOLEAN;
    v_age_verified_at            TIMESTAMPTZ;
    v_courier_agreement_accepted TIMESTAMPTZ;
    v_courier_unpaid_debt        NUMERIC(10, 2);
    v_courier_suspended_until    TIMESTAMPTZ;
BEGIN
    IF NEW.courier_id IS NULL THEN
        RETURN NEW;
    END IF;

    IF TG_OP = 'INSERT' THEN
        v_assigning_courier := TRUE;
    ELSIF TG_OP = 'UPDATE' THEN
        v_assigning_courier := (NEW.courier_id IS DISTINCT FROM OLD.courier_id);
    END IF;

    SELECT s.user_id
    INTO v_student_user_id
    FROM public.students s
    WHERE s.id = NEW.student_id;

    IF v_assigning_courier THEN
        SELECT c.user_id,
               c.courier_status::text,
               c.date_of_birth,
               c.legal_eligibility_declared,
               c.age_verified_at,
               c.courier_agreement_accepted_at,
               c.courier_unpaid_debt,
               c.courier_suspended_until
        INTO v_courier_user_id,
             v_courier_status,
             v_date_of_birth,
             v_legal_eligibility_declared,
             v_age_verified_at,
             v_courier_agreement_accepted,
             v_courier_unpaid_debt,
             v_courier_suspended_until
        FROM public.couriers c
        WHERE c.id = NEW.courier_id
        FOR SHARE;
    ELSE
        -- In-flight status transitions: avoid FOR SHARE lock contention on couriers
        -- while still validating self-delivery on every INSERT/UPDATE.
        SELECT c.user_id
        INTO v_courier_user_id
        FROM public.couriers c
        WHERE c.id = NEW.courier_id;
    END IF;

    -- Self-delivery is ALWAYS forbidden whenever courier_id is set
    IF v_student_user_id IS NOT NULL
       AND v_courier_user_id IS NOT NULL
       AND v_student_user_id = v_courier_user_id THEN
        RAISE EXCEPTION 'Forbidden: self-delivery is not allowed (courier cannot deliver own order)'
            USING ERRCODE = 'check_violation';
    END IF;

    -- Eligibility defense-in-depth runs strictly on courier assignment/reassignment
    IF v_assigning_courier THEN
        IF v_courier_status IS NULL OR v_courier_status <> 'approved' THEN
            RAISE EXCEPTION 'Forbidden: only approved couriers may be assigned to orders'
                USING ERRCODE = 'check_violation';
        END IF;

        IF v_date_of_birth IS NULL
           OR v_date_of_birth > CURRENT_DATE
           OR v_date_of_birth > (CURRENT_DATE - INTERVAL '18 years')::date THEN
            RAISE EXCEPTION 'Forbidden: assigned courier must be a verified adult (18+)'
                USING ERRCODE = 'check_violation';
        END IF;

        IF v_legal_eligibility_declared IS DISTINCT FROM TRUE
           OR v_age_verified_at IS NULL THEN
            RAISE EXCEPTION 'Forbidden: assigned courier lacks legal declaration or age verification'
                USING ERRCODE = 'check_violation';
        END IF;

        IF v_courier_agreement_accepted IS NULL THEN
            RAISE EXCEPTION 'Forbidden: assigned courier has not signed courier agreement'
                USING ERRCODE = 'check_violation';
        END IF;

        IF COALESCE(v_courier_unpaid_debt, 0) > 0 THEN
            RAISE EXCEPTION 'Forbidden: courier with unpaid debt cannot be assigned to orders'
                USING ERRCODE = 'check_violation';
        END IF;

        IF v_courier_suspended_until IS NOT NULL
           AND NOW() < v_courier_suspended_until THEN
            RAISE EXCEPTION 'Forbidden: suspended courier cannot be assigned to orders'
                USING ERRCODE = 'check_violation';
        END IF;
    END IF;

    RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.prevent_order_self_delivery() FROM PUBLIC, anon, authenticated;

-- Fail-closed verification that trg_orders_prevent_self_delivery is attached & enabled
DO $$
DECLARE
    v_match_count INTEGER;
    v_table_name  TEXT;
    v_func_name   TEXT;
    v_tgtype      SMALLINT;
    v_tgenabled   TEXT;
    v_has_when    BOOLEAN;
    v_tgattr_txt  TEXT;
BEGIN
    SELECT COUNT(*)
    INTO v_match_count
    FROM pg_trigger t
    WHERE NOT t.tgisinternal
      AND t.tgname = 'trg_orders_prevent_self_delivery';

    IF v_match_count <> 1 THEN
        RAISE EXCEPTION
            'Expected exactly 1 trigger trg_orders_prevent_self_delivery, found %; refusing to continue',
            v_match_count;
    END IF;

    SELECT
        n.nspname || '.' || c.relname,
        pn.nspname || '.' || p.proname,
        t.tgtype,
        t.tgenabled::text,
        (t.tgqual IS NOT NULL),
        COALESCE(NULLIF(btrim(t.tgattr::text), ''), '')
    INTO
        v_table_name, v_func_name, v_tgtype, v_tgenabled, v_has_when, v_tgattr_txt
    FROM pg_trigger t
    JOIN pg_class c ON c.oid = t.tgrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    JOIN pg_proc p ON p.oid = t.tgfoid
    JOIN pg_namespace pn ON pn.oid = p.pronamespace
    WHERE NOT t.tgisinternal
      AND t.tgname = 'trg_orders_prevent_self_delivery';

    IF v_table_name IS DISTINCT FROM 'public.orders'
       OR v_func_name IS DISTINCT FROM 'public.prevent_order_self_delivery'
       OR v_tgtype IS DISTINCT FROM 23::smallint
       OR v_tgenabled = 'D'
       OR v_has_when
       OR v_tgattr_txt <> '' THEN
        RAISE EXCEPTION
            'Trigger definition mismatch for trg_orders_prevent_self_delivery. Actual: table=%, function=%, tgtype=%, enabled=%',
            v_table_name, v_func_name, v_tgtype, v_tgenabled;
    END IF;
END $$;

-- ----------------------------------------------------------------------------
-- 3. P2-1 & P3-3: COLUMN-LEVEL SELECT & UPDATE PRIVACY ON public.couriers
--    - Revokes table-level SELECT & UPDATE from authenticated.
--    - Grants SELECT only on minimal safe self-profile columns (excluding
--      date_of_birth, review_note, reviewed_by_admin).
--    - Grants UPDATE only on (is_online, transport_mode, current_zone),
--      closing created_at and adding ACL-layer defense before triggers.
--    - Preserves existing RLS policies & service_role/admin permissions.
-- ----------------------------------------------------------------------------
REVOKE ALL ON public.couriers FROM PUBLIC, anon;
REVOKE SELECT, INSERT, UPDATE, DELETE, TRUNCATE ON public.couriers FROM authenticated;

GRANT SELECT (
    id,
    user_id,
    student_id,
    is_online,
    transport_mode,
    current_zone,
    trust_tier,
    max_batch_size,
    completed_deliveries,
    rating_avg,
    courier_agreement_accepted_at,
    rolling_reserve_usd,
    total_earnings_usd,
    courier_status,
    legal_eligibility_declared,
    terms_version,
    applied_at,
    age_verified_at,
    reviewed_at,
    courier_suspended_until,
    courier_suspension_reason,
    courier_unpaid_debt,
    created_at,
    updated_at
) ON public.couriers TO authenticated;

GRANT UPDATE (
    is_online,
    transport_mode,
    current_zone
) ON public.couriers TO authenticated;

-- Fail-closed check: couriers_self_select & couriers_self_update RLS policies intact
DO $$
DECLARE
    v_pol_count INTEGER;
BEGIN
    SELECT COUNT(*)
    INTO v_pol_count
    FROM pg_policies
    WHERE schemaname = 'public'
      AND tablename = 'couriers'
      AND policyname IN ('couriers_self_select', 'couriers_self_update');

    IF v_pol_count <> 2 THEN
        RAISE EXCEPTION
            'Expected couriers_self_select and couriers_self_update policies on public.couriers (found %)',
            v_pol_count;
    END IF;
END $$;
