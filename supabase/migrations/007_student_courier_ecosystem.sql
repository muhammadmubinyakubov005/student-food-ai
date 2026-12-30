-- ============================================================================
-- Migration 007: Student-Courier Ecosystem (Phase 1 — DB Schema & Security)
-- One Student — One Account — Two Capabilities.
-- Non-destructive, zero-DROP, idempotent, fail-closed.
-- Wrapped by the Supabase migration runner transaction (no inner BEGIN/COMMIT).
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. ENUM: public.courier_status (fail-closed creation/verification)
-- ----------------------------------------------------------------------------
DO $$
DECLARE
    v_missing TEXT;
BEGIN
    IF NOT EXISTS (
        SELECT 1
        FROM pg_type t
        JOIN pg_namespace n ON n.oid = t.typnamespace
        WHERE n.nspname = 'public'
          AND t.typname = 'courier_status'
    ) THEN
        CREATE TYPE public.courier_status AS ENUM (
            'not_applied',
            'pending',
            'approved',
            'rejected',
            'suspended'
        );
    ELSE
        SELECT string_agg(req.lbl, ', ' ORDER BY req.lbl)
        INTO v_missing
        FROM (VALUES ('pending'), ('approved'), ('rejected'), ('suspended')) AS req(lbl)
        WHERE NOT EXISTS (
            SELECT 1
            FROM pg_enum e
            JOIN pg_type t ON t.oid = e.enumtypid
            JOIN pg_namespace n ON n.oid = t.typnamespace
            WHERE n.nspname = 'public'
              AND t.typname = 'courier_status'
              AND e.enumlabel = req.lbl
        );

        IF v_missing IS NOT NULL THEN
            RAISE EXCEPTION
                'Enum definition mismatch for public.courier_status (missing labels: %); refusing automatic modification',
                v_missing;
        END IF;
    END IF;
END $$;

-- ----------------------------------------------------------------------------
-- 2. COURIERS: Application, legal eligibility (18+), admin review & isolation
--    NOTE: Courier-specific debt/suspension columns keep customer ordering
--    completely unaffected when courier privileges are suspended or rejected.
-- ----------------------------------------------------------------------------
ALTER TABLE public.couriers
    ADD COLUMN IF NOT EXISTS courier_status             public.courier_status NOT NULL DEFAULT 'pending',
    ADD COLUMN IF NOT EXISTS date_of_birth              DATE,
    ADD COLUMN IF NOT EXISTS legal_eligibility_declared BOOLEAN NOT NULL DEFAULT FALSE,
    ADD COLUMN IF NOT EXISTS terms_version              TEXT,
    ADD COLUMN IF NOT EXISTS applied_at                 TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    ADD COLUMN IF NOT EXISTS age_verified_at            TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS reviewed_by_admin          UUID REFERENCES public.users(id) ON DELETE SET NULL,
    ADD COLUMN IF NOT EXISTS reviewed_at                TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS review_note                TEXT,
    ADD COLUMN IF NOT EXISTS courier_suspended_until    TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS courier_suspension_reason  TEXT,
    ADD COLUMN IF NOT EXISTS courier_unpaid_debt        NUMERIC(10, 2) NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS updated_at                 TIMESTAMPTZ NOT NULL DEFAULT NOW();

-- Fail-closed normalization: non-approved couriers cannot remain online
UPDATE public.couriers
SET is_online = FALSE,
    updated_at = NOW()
WHERE courier_status::text <> 'approved'
  AND is_online = TRUE;

-- Fail-closed CHECK constraints on public.couriers
DO $$
DECLARE
    v_contype CHAR;
    v_condef  TEXT;
BEGIN
    SELECT c.contype, pg_get_constraintdef(c.oid)
    INTO v_contype, v_condef
    FROM pg_constraint c
    WHERE c.conrelid = 'public.couriers'::regclass
      AND c.conname = 'chk_couriers_unpaid_debt_nonneg';

    IF NOT FOUND THEN
        ALTER TABLE public.couriers
            ADD CONSTRAINT chk_couriers_unpaid_debt_nonneg
            CHECK (courier_unpaid_debt >= 0);
    ELSIF v_contype IS DISTINCT FROM 'c'
       OR v_condef NOT ILIKE '%courier_unpaid_debt%'
       OR v_condef NOT ILIKE '%>=%' THEN
        RAISE EXCEPTION
            'Constraint definition mismatch for chk_couriers_unpaid_debt_nonneg (refusing automatic modification). Actual: type=%, def=%',
            v_contype, v_condef;
    END IF;

    SELECT c.contype, pg_get_constraintdef(c.oid)
    INTO v_contype, v_condef
    FROM pg_constraint c
    WHERE c.conrelid = 'public.couriers'::regclass
      AND c.conname = 'chk_couriers_non_approved_offline';

    IF NOT FOUND THEN
        ALTER TABLE public.couriers
            ADD CONSTRAINT chk_couriers_non_approved_offline
            CHECK (courier_status = 'approved'::public.courier_status OR is_online = FALSE);
    ELSIF v_contype IS DISTINCT FROM 'c'
       OR v_condef NOT ILIKE '%courier_status%'
       OR v_condef NOT ILIKE '%approved%'
       OR v_condef NOT ILIKE '%is_online%' THEN
        RAISE EXCEPTION
            'Constraint definition mismatch for chk_couriers_non_approved_offline (refusing automatic modification). Actual: type=%, def=%',
            v_contype, v_condef;
    END IF;
END $$;

-- ----------------------------------------------------------------------------
-- 3. INDEXES: Courier status/online & delivery order dispatch
-- ----------------------------------------------------------------------------
CREATE INDEX IF NOT EXISTS idx_couriers_status_online
    ON public.couriers (courier_status, is_online);

CREATE INDEX IF NOT EXISTS idx_orders_available_delivery
    ON public.orders (status, fulfillment_mode)
    WHERE courier_id IS NULL AND fulfillment_mode = 'student_delivery';

CREATE INDEX IF NOT EXISTS idx_orders_courier_active
    ON public.orders (courier_id, status)
    WHERE courier_id IS NOT NULL AND status IN ('courier_assigned', 'picked_up');

-- ----------------------------------------------------------------------------
-- 4. SELF-DELIVERY & APPROVED-COURIER ASSIGNMENT GUARD ON public.orders
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.prevent_order_self_delivery()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
    v_student_user_id UUID;
    v_courier_user_id UUID;
    v_courier_status  TEXT;
BEGIN
    IF NEW.courier_id IS NULL THEN
        RETURN NEW;
    END IF;

    SELECT s.user_id
    INTO v_student_user_id
    FROM public.students s
    WHERE s.id = NEW.student_id;

    SELECT c.user_id, c.courier_status::text
    INTO v_courier_user_id, v_courier_status
    FROM public.couriers c
    WHERE c.id = NEW.courier_id;

    IF v_student_user_id IS NOT NULL
       AND v_courier_user_id IS NOT NULL
       AND v_student_user_id = v_courier_user_id THEN
        RAISE EXCEPTION 'Forbidden: self-delivery is not allowed (courier cannot deliver own order)'
            USING ERRCODE = 'check_violation';
    END IF;

    IF (TG_OP = 'INSERT' OR NEW.courier_id IS DISTINCT FROM OLD.courier_id)
       AND (v_courier_status IS NULL OR v_courier_status <> 'approved') THEN
        RAISE EXCEPTION 'Forbidden: only approved couriers may be assigned to orders'
            USING ERRCODE = 'check_violation';
    END IF;

    RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.prevent_order_self_delivery() FROM PUBLIC, anon, authenticated;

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
      AND t.tgname = 'trg_orders_prevent_self_delivery';

    IF v_match_count = 0 THEN
        CREATE TRIGGER trg_orders_prevent_self_delivery
            BEFORE INSERT OR UPDATE ON public.orders
            FOR EACH ROW EXECUTE FUNCTION public.prevent_order_self_delivery();
    ELSIF v_match_count > 1 THEN
        RAISE EXCEPTION
            'Trigger definition conflict: found % triggers named trg_orders_prevent_self_delivery; refusing automatic modification',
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
          AND t.tgname = 'trg_orders_prevent_self_delivery';

        -- Expected tgtype = 23: ROW (1) + BEFORE (2) + INSERT (4) + UPDATE (16)
        IF v_table_name IS DISTINCT FROM 'public.orders'
           OR v_func_name IS DISTINCT FROM 'public.prevent_order_self_delivery'
           OR v_tgtype IS DISTINCT FROM 23::smallint
           OR v_tgenabled = 'D'
           OR v_has_when
           OR v_tgattr_txt <> '' THEN
            RAISE EXCEPTION
                'Trigger definition mismatch for trg_orders_prevent_self_delivery (refusing automatic modification). Actual: table=%, function=%, tgtype=%, enabled=%, has_when=%, col_filter=%, def=%',
                v_table_name, v_func_name, v_tgtype, v_tgenabled, v_has_when, v_tgattr_txt, v_trigger_def;
        END IF;
    END IF;
END $$;

-- ----------------------------------------------------------------------------
-- 5. COURIER ELIGIBILITY, LEGAL AGE (>= 18) & APPROVED-ONLY ONLINE TRIGGER
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.enforce_courier_eligibility()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
    v_student_user_id   UUID;
    v_student_ver_state TEXT;
BEGIN
    SELECT s.user_id, s.verification_state::text
    INTO v_student_user_id, v_student_ver_state
    FROM public.students s
    WHERE s.id = NEW.student_id;

    IF v_student_user_id IS NULL OR v_student_user_id IS DISTINCT FROM NEW.user_id THEN
        RAISE EXCEPTION 'Forbidden: courier student_id must belong to the same user_id'
            USING ERRCODE = 'check_violation';
    END IF;

    -- Underage applicants may not enter or remain in pending with DOB < 18
    IF NEW.courier_status::text = 'pending'
       AND (
           TG_OP = 'INSERT'
           OR NEW.courier_status IS DISTINCT FROM OLD.courier_status
           OR NEW.date_of_birth IS DISTINCT FROM OLD.date_of_birth
       )
       AND NEW.date_of_birth IS NOT NULL
       AND (NEW.date_of_birth > CURRENT_DATE OR age(CURRENT_DATE, NEW.date_of_birth) < INTERVAL '18 years') THEN
        RAISE EXCEPTION 'Forbidden: courier applicant must be at least 18 years old'
            USING ERRCODE = 'check_violation';
    END IF;

    -- Approval strictly requires verified student, DOB >= 18, legal declaration & age verification
    IF NEW.courier_status::text = 'approved' THEN
        IF v_student_ver_state IS DISTINCT FROM 'verified'
           OR NEW.date_of_birth IS NULL
           OR NEW.date_of_birth > CURRENT_DATE
           OR age(CURRENT_DATE, NEW.date_of_birth) < INTERVAL '18 years'
           OR NEW.legal_eligibility_declared IS DISTINCT FROM TRUE
           OR NEW.age_verified_at IS NULL THEN
            RAISE EXCEPTION 'Forbidden: courier approval requires verified student, age >= 18, legal declaration, and age verification'
                USING ERRCODE = 'check_violation';
        END IF;
    END IF;

    -- Going online requires approved, verified, unlocked courier with signed agreement
    IF NEW.is_online = TRUE THEN
        IF NEW.courier_status::text <> 'approved'
           OR NEW.courier_agreement_accepted_at IS NULL
           OR NEW.age_verified_at IS NULL
           OR NEW.date_of_birth IS NULL
           OR NEW.date_of_birth > CURRENT_DATE
           OR age(CURRENT_DATE, NEW.date_of_birth) < INTERVAL '18 years'
           OR NEW.courier_unpaid_debt > 0
           OR (NEW.courier_suspended_until IS NOT NULL AND NOW() < NEW.courier_suspended_until) THEN
            RAISE EXCEPTION 'Forbidden: only approved, eligible, unlocked couriers with signed agreement may go online'
                USING ERRCODE = 'check_violation';
        END IF;
    END IF;

    NEW.updated_at := NOW();
    RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.enforce_courier_eligibility() FROM PUBLIC, anon, authenticated;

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
      AND t.tgname = 'trg_couriers_enforce_eligibility';

    IF v_match_count = 0 THEN
        CREATE TRIGGER trg_couriers_enforce_eligibility
            BEFORE INSERT OR UPDATE ON public.couriers
            FOR EACH ROW EXECUTE FUNCTION public.enforce_courier_eligibility();
    ELSIF v_match_count > 1 THEN
        RAISE EXCEPTION
            'Trigger definition conflict: found % triggers named trg_couriers_enforce_eligibility; refusing automatic modification',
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
          AND t.tgname = 'trg_couriers_enforce_eligibility';

        -- Expected tgtype = 23: ROW (1) + BEFORE (2) + INSERT (4) + UPDATE (16)
        IF v_table_name IS DISTINCT FROM 'public.couriers'
           OR v_func_name IS DISTINCT FROM 'public.enforce_courier_eligibility'
           OR v_tgtype IS DISTINCT FROM 23::smallint
           OR v_tgenabled = 'D'
           OR v_has_when
           OR v_tgattr_txt <> '' THEN
            RAISE EXCEPTION
                'Trigger definition mismatch for trg_couriers_enforce_eligibility (refusing automatic modification). Actual: table=%, function=%, tgtype=%, enabled=%, has_when=%, col_filter=%, def=%',
                v_table_name, v_func_name, v_tgtype, v_tgenabled, v_has_when, v_tgattr_txt, v_trigger_def;
        END IF;
    END IF;
END $$;

-- ----------------------------------------------------------------------------
-- 6. HARDEN public.protect_courier_privileged_columns() (006 trigger preserved)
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
           OR NEW.total_earnings_usd IS DISTINCT FROM OLD.total_earnings_usd
           OR NEW.courier_status IS DISTINCT FROM OLD.courier_status
           OR NEW.date_of_birth IS DISTINCT FROM OLD.date_of_birth
           OR NEW.legal_eligibility_declared IS DISTINCT FROM OLD.legal_eligibility_declared
           OR NEW.terms_version IS DISTINCT FROM OLD.terms_version
           OR NEW.applied_at IS DISTINCT FROM OLD.applied_at
           OR NEW.age_verified_at IS DISTINCT FROM OLD.age_verified_at
           OR NEW.reviewed_by_admin IS DISTINCT FROM OLD.reviewed_by_admin
           OR NEW.reviewed_at IS DISTINCT FROM OLD.reviewed_at
           OR NEW.review_note IS DISTINCT FROM OLD.review_note
           OR NEW.courier_suspended_until IS DISTINCT FROM OLD.courier_suspended_until
           OR NEW.courier_suspension_reason IS DISTINCT FROM OLD.courier_suspension_reason
           OR NEW.courier_unpaid_debt IS DISTINCT FROM OLD.courier_unpaid_debt
           OR NEW.courier_agreement_accepted_at IS DISTINCT FROM OLD.courier_agreement_accepted_at THEN
            RAISE EXCEPTION 'Forbidden: courier metrics, status, and eligibility fields are server-controlled';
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
-- 7. FAIL-CLOSED RLS POLICY HARDENING, ACLs & REALTIME LEAK GUARD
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
    WHERE p.schemaname = 'public'
      AND p.tablename = 'couriers'
      AND p.policyname = 'couriers_self_update';

    IF NOT FOUND THEN
        CREATE POLICY "couriers_self_update"
            ON public.couriers FOR UPDATE
            TO authenticated
            USING (
                EXISTS (
                    SELECT 1 FROM public.users u
                    WHERE u.id = user_id AND u.auth_user_id = (SELECT auth.uid())
                )
                AND courier_status = 'approved'::public.courier_status
            )
            WITH CHECK (
                EXISTS (
                    SELECT 1 FROM public.users u
                    WHERE u.id = user_id AND u.auth_user_id = (SELECT auth.uid())
                )
                AND courier_status = 'approved'::public.courier_status
            );
    ELSIF v_actual_cmd IS DISTINCT FROM 'UPDATE'
       OR v_actual_roles IS DISTINCT FROM ARRAY['authenticated']::text[]
       OR v_actual_qual IS NULL
       OR v_actual_check IS NULL
       OR v_actual_qual NOT ILIKE '%auth.uid%'
       OR v_actual_qual NOT ILIKE '%user_id%'
       OR v_actual_check NOT ILIKE '%auth.uid%'
       OR v_actual_check NOT ILIKE '%user_id%' THEN
        RAISE EXCEPTION
            'Policy definition mismatch for public.couriers.couriers_self_update (refusing automatic modification). Actual: cmd=%, roles=%, qual=%, with_check=%',
            v_actual_cmd, v_actual_roles, v_actual_qual, v_actual_check;
    ELSIF v_actual_qual NOT ILIKE '%courier_status%'
       OR v_actual_check NOT ILIKE '%courier_status%' THEN
        -- Expected upgrade from 002 couriers_self_update via ALTER POLICY (zero DROP)
        ALTER POLICY "couriers_self_update"
            ON public.couriers
            USING (
                EXISTS (
                    SELECT 1 FROM public.users u
                    WHERE u.id = user_id AND u.auth_user_id = (SELECT auth.uid())
                )
                AND courier_status = 'approved'::public.courier_status
            )
            WITH CHECK (
                EXISTS (
                    SELECT 1 FROM public.users u
                    WHERE u.id = user_id AND u.auth_user_id = (SELECT auth.uid())
                )
                AND courier_status = 'approved'::public.courier_status
            );
    END IF;

    IF EXISTS (
        SELECT 1
        FROM pg_publication_tables
        WHERE pubname = 'supabase_realtime'
          AND schemaname = 'public'
          AND tablename IN ('orders', 'couriers')
    ) THEN
        RAISE EXCEPTION 'Unsafe publication state: public.orders or public.couriers found in supabase_realtime; refusing automatic modification';
    END IF;
END $$;

REVOKE ALL ON public.couriers FROM PUBLIC, anon;
REVOKE INSERT, DELETE, TRUNCATE ON public.couriers FROM authenticated;
GRANT SELECT, UPDATE ON public.couriers TO authenticated;
