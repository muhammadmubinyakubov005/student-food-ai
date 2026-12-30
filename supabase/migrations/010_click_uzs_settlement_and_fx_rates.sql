-- ============================================================================
-- Migration 010: Click UZS Settlement, FX Rate Governance & Click Attempt Model
-- Implements TASK 254-257 finalized Gate 1 specification:
-- - Fail-closed prerequisite verification (005, 006, 008, 009).
-- - public.fx_rates (server-only SELECT, SECURITY DEFINER publish/deactivate,
--   immutable history, atomic audit_logs, no hardcoded fallback).
-- - public.orders nullable settlement/FX snapshot columns (preserves legacy USD),
--   cross-column CHECK constraints, click deadline constraint, immutability trigger.
-- - public.seq_click_merchant_prepare_id (32-bit signed int, collision-safe).
-- - public.click_payment_attempts (1:N per order, ON DELETE RESTRICT,
--   one_completed_per_order partial unique index, immutability & match triggers).
-- - public.payments settlement columns + winning_click_attempt_id + match trigger.
-- Non-destructive, zero-DROP, idempotent, fail-closed.
-- Wrapped by the Supabase migration runner transaction (no inner BEGIN/COMMIT).
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. FAIL-CLOSED PREREQUISITE CHECKS (requires 005, 006, 008, 009)
-- ----------------------------------------------------------------------------
DO $$
DECLARE
    v_missing_order_cols TEXT;
    v_has_outbox         BOOLEAN;
    v_has_lifecycle_trg  BOOLEAN;
    v_has_verified_col   BOOLEAN;
    v_payments_status_ty TEXT;
BEGIN
    SELECT (to_regclass('public.notification_outbox') IS NOT NULL)
    INTO v_has_outbox;

    IF NOT COALESCE(v_has_outbox, FALSE) THEN
        RAISE EXCEPTION
            'Migration 009 prerequisite missing: public.notification_outbox does not exist; refusing to apply 010';
    END IF;

    SELECT string_agg(req.col, ', ' ORDER BY req.col)
    INTO v_missing_order_cols
    FROM (VALUES
        ('payment_method'),
        ('payment_deadline_at'),
        ('inventory_restored_at')
    ) AS req(col)
    WHERE NOT EXISTS (
        SELECT 1
        FROM information_schema.columns
        WHERE table_schema = 'public'
          AND table_name = 'orders'
          AND column_name = req.col
    );

    IF v_missing_order_cols IS NOT NULL THEN
        RAISE EXCEPTION
            'Migration 009 prerequisite missing on public.orders (missing columns: %); refusing to apply 010',
            v_missing_order_cols;
    END IF;

    SELECT EXISTS (
        SELECT 1
        FROM information_schema.columns
        WHERE table_schema = 'public'
          AND table_name = 'payments'
          AND column_name = 'verified_by_admin'
    )
    INTO v_has_verified_col;

    IF NOT COALESCE(v_has_verified_col, FALSE) THEN
        RAISE EXCEPTION
            'Migration 009 prerequisite missing: public.payments.verified_by_admin does not exist; refusing to apply 010';
    END IF;

    SELECT EXISTS (
        SELECT 1
        FROM pg_trigger t
        JOIN pg_class c ON c.oid = t.tgrelid
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE NOT t.tgisinternal
          AND n.nspname = 'public'
          AND c.relname = 'orders'
          AND t.tgname = 'trg_orders_enforce_lifecycle'
          AND t.tgenabled <> 'D'
    )
    INTO v_has_lifecycle_trg;

    IF NOT COALESCE(v_has_lifecycle_trg, FALSE) THEN
        RAISE EXCEPTION
            'Migration 006 prerequisite missing: enabled trigger trg_orders_enforce_lifecycle not found on public.orders; refusing to apply 010';
    END IF;

    IF has_column_privilege('authenticated', 'public.orders', 'delivery_pin', 'SELECT') THEN
        RAISE EXCEPTION
            'Migration 005 prerequisite missing: authenticated still has SELECT on public.orders.delivery_pin; refusing to apply 010';
    END IF;

    IF has_column_privilege('authenticated', 'public.couriers', 'date_of_birth', 'SELECT') THEN
        RAISE EXCEPTION
            'Migration 008 prerequisite missing: authenticated still has SELECT on public.couriers.date_of_birth; refusing to apply 010';
    END IF;

    SELECT data_type
    INTO v_payments_status_ty
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'payments'
      AND column_name = 'status';

    IF v_payments_status_ty IS DISTINCT FROM 'text' THEN
        RAISE EXCEPTION
            'Unexpected public.payments.status type (%); expected text; refusing to apply 010',
            COALESCE(v_payments_status_ty, 'MISSING');
    END IF;
END $$;

-- ----------------------------------------------------------------------------
-- 2. FX RATES TABLE (USD -> UZS ONLY, IMMUTABLE HISTORY, TRUSTED FUNCTIONS)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.fx_rates (
    id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    base_currency      TEXT NOT NULL CHECK (base_currency = 'USD'),
    quote_currency     TEXT NOT NULL CHECK (quote_currency = 'UZS'),
    rate               NUMERIC(14, 4) NOT NULL CHECK (rate > 0),
    source             TEXT NOT NULL CHECK (source IN ('cbu_official', 'admin_manual')),
    effective_from     TIMESTAMPTZ NOT NULL,
    expires_at         TIMESTAMPTZ NOT NULL,
    approved_by_admin  UUID REFERENCES public.users(id) ON DELETE RESTRICT,
    approval_auth_mode TEXT NOT NULL CHECK (approval_auth_mode IN ('supabase_jwt', 'admin_api_key', 'system_cbu_sync')),
    approval_reason    TEXT NOT NULL CHECK (length(btrim(approval_reason)) >= 5),
    is_active          BOOLEAN NOT NULL DEFAULT TRUE,
    created_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT chk_fx_rates_window
        CHECK (expires_at > effective_from AND expires_at <= effective_from + INTERVAL '7 days'),
    CONSTRAINT chk_fx_rates_jwt_requires_admin
        CHECK (approval_auth_mode <> 'supabase_jwt' OR approved_by_admin IS NOT NULL),
    CONSTRAINT chk_fx_rates_apikey_null_admin
        CHECK (approval_auth_mode <> 'admin_api_key' OR approved_by_admin IS NULL)
);

CREATE INDEX IF NOT EXISTS idx_fx_rates_active_pair
    ON public.fx_rates (base_currency, quote_currency, effective_from DESC)
    WHERE is_active = TRUE;

CREATE OR REPLACE FUNCTION public.validate_fx_rate_insert()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
    v_is_valid_admin BOOLEAN;
BEGIN
    IF NEW.approved_by_admin IS NOT NULL THEN
        SELECT EXISTS (
            SELECT 1
            FROM public.users u
            WHERE u.id = NEW.approved_by_admin
              AND u.role = 'admin'::public.user_role
              AND u.is_active = TRUE
              AND u.auth_user_id IS NOT NULL
        )
        INTO v_is_valid_admin;

        IF NOT COALESCE(v_is_valid_admin, FALSE) THEN
            RAISE EXCEPTION 'approved_by_admin must reference an active admin user with auth_user_id'
                USING ERRCODE = 'check_violation';
        END IF;
    END IF;

    RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.validate_fx_rate_insert() FROM PUBLIC, anon, authenticated;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1
        FROM pg_trigger t
        JOIN pg_class c ON c.oid = t.tgrelid
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE NOT t.tgisinternal
          AND n.nspname = 'public'
          AND c.relname = 'fx_rates'
          AND t.tgname = 'trg_fx_rates_validate_insert'
    ) THEN
        CREATE TRIGGER trg_fx_rates_validate_insert
            BEFORE INSERT ON public.fx_rates
            FOR EACH ROW EXECUTE FUNCTION public.validate_fx_rate_insert();
    END IF;
END $$;

CREATE OR REPLACE FUNCTION public.protect_fx_rates_history()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION 'public.fx_rates historical rows cannot be deleted'
            USING ERRCODE = 'check_violation';
    END IF;

    IF NEW.id IS DISTINCT FROM OLD.id
       OR NEW.base_currency IS DISTINCT FROM OLD.base_currency
       OR NEW.quote_currency IS DISTINCT FROM OLD.quote_currency
       OR NEW.rate IS DISTINCT FROM OLD.rate
       OR NEW.source IS DISTINCT FROM OLD.source
       OR NEW.effective_from IS DISTINCT FROM OLD.effective_from
       OR NEW.approved_by_admin IS DISTINCT FROM OLD.approved_by_admin
       OR NEW.approval_auth_mode IS DISTINCT FROM OLD.approval_auth_mode
       OR NEW.approval_reason IS DISTINCT FROM OLD.approval_reason
       OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
        RAISE EXCEPTION 'public.fx_rates historical fields are immutable'
            USING ERRCODE = 'check_violation';
    END IF;

    IF OLD.is_active = FALSE AND NEW.is_active = TRUE THEN
        RAISE EXCEPTION 'Deactivated fx_rates row cannot be reactivated'
            USING ERRCODE = 'check_violation';
    END IF;

    IF NEW.expires_at > OLD.expires_at THEN
        RAISE EXCEPTION 'fx_rates.expires_at cannot be extended'
            USING ERRCODE = 'check_violation';
    END IF;

    RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.protect_fx_rates_history() FROM PUBLIC, anon, authenticated;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1
        FROM pg_trigger t
        JOIN pg_class c ON c.oid = t.tgrelid
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE NOT t.tgisinternal
          AND n.nspname = 'public'
          AND c.relname = 'fx_rates'
          AND t.tgname = 'trg_fx_rates_protect_history'
    ) THEN
        CREATE TRIGGER trg_fx_rates_protect_history
            BEFORE UPDATE OR DELETE ON public.fx_rates
            FOR EACH ROW EXECUTE FUNCTION public.protect_fx_rates_history();
    END IF;
END $$;

ALTER TABLE public.fx_rates ENABLE ROW LEVEL SECURITY;

-- Revoke ALL direct writes even from service_role; writes must go through
-- trusted SECURITY DEFINER functions that validate inputs and write audit_logs.
REVOKE ALL ON public.fx_rates FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON public.fx_rates TO service_role;

CREATE OR REPLACE FUNCTION public.admin_publish_fx_rate(
    p_rate           NUMERIC(14, 4),
    p_source         TEXT,
    p_effective_from TIMESTAMPTZ,
    p_expires_at     TIMESTAMPTZ,
    p_admin_user_id  UUID,
    p_auth_mode      TEXT,
    p_reason         TEXT
)
RETURNS UUID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_fx_id          UUID;
    v_clean_reason   TEXT;
    v_is_valid_admin BOOLEAN;
BEGIN
    IF p_rate IS NULL OR p_rate <= 0 THEN
        RAISE EXCEPTION 'FX rate must be strictly positive'
            USING ERRCODE = 'check_violation';
    END IF;

    IF p_source IS NULL OR p_source NOT IN ('cbu_official', 'admin_manual') THEN
        RAISE EXCEPTION 'Unsupported FX rate source: %', COALESCE(p_source, 'NULL')
            USING ERRCODE = 'check_violation';
    END IF;

    IF p_effective_from IS NULL OR p_expires_at IS NULL
       OR p_expires_at <= p_effective_from
       OR p_expires_at > p_effective_from + INTERVAL '7 days' THEN
        RAISE EXCEPTION 'Invalid FX rate validity window (must be > 0 and <= 7 days)'
            USING ERRCODE = 'check_violation';
    END IF;

    v_clean_reason := btrim(COALESCE(p_reason, ''));
    IF length(v_clean_reason) < 5 THEN
        RAISE EXCEPTION 'FX rate approval reason must be at least 5 characters'
            USING ERRCODE = 'check_violation';
    END IF;

    IF p_auth_mode IS NULL OR p_auth_mode NOT IN ('supabase_jwt', 'admin_api_key') THEN
        RAISE EXCEPTION 'Unsupported approval auth mode: %', COALESCE(p_auth_mode, 'NULL')
            USING ERRCODE = 'check_violation';
    END IF;

    IF p_auth_mode = 'supabase_jwt' THEN
        IF p_admin_user_id IS NULL THEN
            RAISE EXCEPTION 'supabase_jwt approval requires a non-null admin user ID'
                USING ERRCODE = 'check_violation';
        END IF;

        SELECT EXISTS (
            SELECT 1
            FROM public.users u
            WHERE u.id = p_admin_user_id
              AND u.role = 'admin'::public.user_role
              AND u.is_active = TRUE
              AND u.auth_user_id IS NOT NULL
        )
        INTO v_is_valid_admin;

        IF NOT COALESCE(v_is_valid_admin, FALSE) THEN
            RAISE EXCEPTION 'Invalid or inactive admin user for FX rate approval'
                USING ERRCODE = 'check_violation';
        END IF;
    ELSIF p_auth_mode = 'admin_api_key' THEN
        IF p_admin_user_id IS NOT NULL THEN
            RAISE EXCEPTION 'admin_api_key approval must pass NULL admin_user_id'
                USING ERRCODE = 'check_violation';
        END IF;
    END IF;

    INSERT INTO public.fx_rates (
        base_currency, quote_currency, rate, source,
        effective_from, expires_at, approved_by_admin,
        approval_auth_mode, approval_reason, is_active
    )
    VALUES (
        'USD', 'UZS', p_rate, p_source,
        p_effective_from, p_expires_at, p_admin_user_id,
        p_auth_mode, v_clean_reason, TRUE
    )
    RETURNING id INTO v_fx_id;

    INSERT INTO public.audit_logs (actor_user_id, entity_type, entity_id, action, payload)
    VALUES (
        p_admin_user_id,
        'fx_rate',
        v_fx_id::text,
        'FX_RATE_PUBLISHED',
        jsonb_build_object(
            'baseCurrency', 'USD',
            'quoteCurrency', 'UZS',
            'rate', p_rate::text,
            'source', p_source,
            'effectiveFrom', p_effective_from,
            'expiresAt', p_expires_at,
            'authMode', p_auth_mode,
            'reason', v_clean_reason
        )
    );

    RETURN v_fx_id;
END;
$$;

REVOKE ALL ON FUNCTION public.admin_publish_fx_rate(NUMERIC, TEXT, TIMESTAMPTZ, TIMESTAMPTZ, UUID, TEXT, TEXT)
    FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_publish_fx_rate(NUMERIC, TEXT, TIMESTAMPTZ, TIMESTAMPTZ, UUID, TEXT, TEXT)
    TO service_role;

CREATE OR REPLACE FUNCTION public.admin_deactivate_fx_rate(
    p_fx_rate_id    UUID,
    p_admin_user_id UUID,
    p_auth_mode     TEXT,
    p_reason        TEXT
)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_clean_reason   TEXT;
    v_is_valid_admin BOOLEAN;
    v_updated        INTEGER;
BEGIN
    IF p_fx_rate_id IS NULL THEN
        RAISE EXCEPTION 'p_fx_rate_id is required' USING ERRCODE = 'check_violation';
    END IF;

    v_clean_reason := btrim(COALESCE(p_reason, ''));
    IF length(v_clean_reason) < 5 THEN
        RAISE EXCEPTION 'Deactivation reason must be at least 5 characters'
            USING ERRCODE = 'check_violation';
    END IF;

    IF p_auth_mode IS NULL OR p_auth_mode NOT IN ('supabase_jwt', 'admin_api_key') THEN
        RAISE EXCEPTION 'Unsupported approval auth mode: %', COALESCE(p_auth_mode, 'NULL')
            USING ERRCODE = 'check_violation';
    END IF;

    IF p_auth_mode = 'supabase_jwt' THEN
        SELECT EXISTS (
            SELECT 1
            FROM public.users u
            WHERE u.id = p_admin_user_id
              AND u.role = 'admin'::public.user_role
              AND u.is_active = TRUE
              AND u.auth_user_id IS NOT NULL
        )
        INTO v_is_valid_admin;

        IF NOT COALESCE(v_is_valid_admin, FALSE) THEN
            RAISE EXCEPTION 'Invalid or inactive admin user for FX rate deactivation'
                USING ERRCODE = 'check_violation';
        END IF;
    ELSIF p_admin_user_id IS NOT NULL THEN
        RAISE EXCEPTION 'admin_api_key deactivation must pass NULL admin_user_id'
            USING ERRCODE = 'check_violation';
    END IF;

    UPDATE public.fx_rates
    SET is_active = FALSE,
        expires_at = LEAST(expires_at, NOW())
    WHERE id = p_fx_rate_id
      AND is_active = TRUE;

    GET DIAGNOSTICS v_updated = ROW_COUNT;

    IF v_updated = 1 THEN
        INSERT INTO public.audit_logs (actor_user_id, entity_type, entity_id, action, payload)
        VALUES (
            p_admin_user_id,
            'fx_rate',
            p_fx_rate_id::text,
            'FX_RATE_DEACTIVATED',
            jsonb_build_object(
                'authMode', p_auth_mode,
                'reason', v_clean_reason
            )
        );
        RETURN TRUE;
    END IF;

    RETURN FALSE;
END;
$$;

REVOKE ALL ON FUNCTION public.admin_deactivate_fx_rate(UUID, UUID, TEXT, TEXT)
    FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_deactivate_fx_rate(UUID, UUID, TEXT, TEXT)
    TO service_role;

-- ----------------------------------------------------------------------------
-- 3. ORDERS: Legacy-Safe Nullable Settlement & Immutable FX Snapshot
--    NOTE: Do NOT grant broad table-level SELECT on public.orders to authenticated!
-- ----------------------------------------------------------------------------
ALTER TABLE public.orders
    ADD COLUMN IF NOT EXISTS settlement_currency     TEXT,
    ADD COLUMN IF NOT EXISTS settlement_amount_minor BIGINT,
    ADD COLUMN IF NOT EXISTS fx_rate_uzs_per_usd     NUMERIC(14, 4),
    ADD COLUMN IF NOT EXISTS fx_rate_source          TEXT,
    ADD COLUMN IF NOT EXISTS fx_rate_captured_at     TIMESTAMPTZ;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conrelid = 'public.orders'::regclass
          AND conname = 'chk_orders_settlement_currency'
    ) THEN
        ALTER TABLE public.orders
            ADD CONSTRAINT chk_orders_settlement_currency
            CHECK (settlement_currency IS NULL OR settlement_currency IN ('UZS', 'USD'));
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conrelid = 'public.orders'::regclass
          AND conname = 'chk_orders_settlement_atomic'
    ) THEN
        ALTER TABLE public.orders
            ADD CONSTRAINT chk_orders_settlement_atomic
            CHECK (
                (settlement_currency IS NULL AND settlement_amount_minor IS NULL)
                OR (settlement_currency IS NOT NULL AND settlement_amount_minor IS NOT NULL AND settlement_amount_minor > 0)
            );
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conrelid = 'public.orders'::regclass
          AND conname = 'chk_orders_uzs_requires_fx_snapshot'
    ) THEN
        ALTER TABLE public.orders
            ADD CONSTRAINT chk_orders_uzs_requires_fx_snapshot
            CHECK (
                settlement_currency IS DISTINCT FROM 'UZS'
                OR (
                    fx_rate_uzs_per_usd IS NOT NULL
                    AND fx_rate_uzs_per_usd > 0
                    AND fx_rate_source IS NOT NULL
                    AND btrim(fx_rate_source) <> ''
                    AND fx_rate_captured_at IS NOT NULL
                )
            );
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conrelid = 'public.orders'::regclass
          AND conname = 'chk_orders_click_requires_deadline'
    ) THEN
        ALTER TABLE public.orders
            ADD CONSTRAINT chk_orders_click_requires_deadline
            CHECK (
                payment_method <> 'click'
                OR status::text <> 'pending_payment'
                OR payment_deadline_at IS NOT NULL
            ) NOT VALID;
    END IF;
END $$;

CREATE OR REPLACE FUNCTION public.protect_order_settlement_snapshot()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
    IF OLD.settlement_currency IS NOT NULL THEN
        IF NEW.settlement_currency IS DISTINCT FROM OLD.settlement_currency
           OR NEW.settlement_amount_minor IS DISTINCT FROM OLD.settlement_amount_minor
           OR NEW.fx_rate_uzs_per_usd IS DISTINCT FROM OLD.fx_rate_uzs_per_usd
           OR NEW.fx_rate_source IS DISTINCT FROM OLD.fx_rate_source
           OR NEW.fx_rate_captured_at IS DISTINCT FROM OLD.fx_rate_captured_at THEN
            RAISE EXCEPTION 'Order settlement amount and FX snapshot are immutable once recorded'
                USING ERRCODE = 'check_violation';
        END IF;
    END IF;
    RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.protect_order_settlement_snapshot() FROM PUBLIC, anon, authenticated;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1
        FROM pg_trigger t
        JOIN pg_class c ON c.oid = t.tgrelid
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE NOT t.tgisinternal
          AND n.nspname = 'public'
          AND c.relname = 'orders'
          AND t.tgname = 'trg_orders_protect_settlement_snapshot'
    ) THEN
        CREATE TRIGGER trg_orders_protect_settlement_snapshot
            BEFORE UPDATE ON public.orders
            FOR EACH ROW EXECUTE FUNCTION public.protect_order_settlement_snapshot();
    END IF;
END $$;

-- ----------------------------------------------------------------------------
-- 4. CLICK MERCHANT PREPARE/CONFIRM SEQUENCE (32-BIT SIGNED INT, NO CYCLE)
--    Preserved across rollback to prevent external Click ID collisions.
-- ----------------------------------------------------------------------------
CREATE SEQUENCE IF NOT EXISTS public.seq_click_merchant_prepare_id
    AS INTEGER
    START WITH 1000
    INCREMENT BY 1
    MINVALUE 1
    MAXVALUE 2147483647
    NO CYCLE;

REVOKE ALL ON SEQUENCE public.seq_click_merchant_prepare_id FROM PUBLIC, anon, authenticated;
GRANT USAGE, SELECT ON SEQUENCE public.seq_click_merchant_prepare_id TO service_role;

-- ----------------------------------------------------------------------------
-- 5. CLICK PAYMENT ATTEMPTS TABLE (1:N, ON DELETE RESTRICT, IMMUTABLE COMPLETED)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.click_payment_attempts (
    id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    order_id            UUID NOT NULL REFERENCES public.orders(id) ON DELETE RESTRICT,
    payment_id          UUID NOT NULL REFERENCES public.payments(id) ON DELETE RESTRICT,
    click_trans_id      TEXT NOT NULL CHECK (click_trans_id ~ '^[0-9]+$'),
    click_paydoc_id     TEXT,
    merchant_trans_id   TEXT NOT NULL CHECK (btrim(merchant_trans_id) <> ''),
    service_id          TEXT NOT NULL CHECK (service_id ~ '^[0-9]+$'),
    merchant_prepare_id INTEGER NOT NULL CHECK (merchant_prepare_id >= 1),
    merchant_confirm_id INTEGER CHECK (merchant_confirm_id IS NULL OR merchant_confirm_id >= 1),
    amount_tiyin        BIGINT NOT NULL CHECK (amount_tiyin > 0),
    sign_time           TEXT NOT NULL CHECK (btrim(sign_time) <> ''),
    status              TEXT NOT NULL DEFAULT 'prepared'
                        CHECK (status IN ('prepared', 'completed', 'cancelled', 'superseded', 'expired')),
    gateway_error_code  INTEGER,
    prepare_response    JSONB NOT NULL,
    complete_response   JSONB,
    prepared_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    completed_at        TIMESTAMPTZ,
    cancelled_at        TIMESTAMPTZ,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_click_attempts_click_trans_id
    ON public.click_payment_attempts (click_trans_id);

CREATE UNIQUE INDEX IF NOT EXISTS uq_click_attempts_prepare_id
    ON public.click_payment_attempts (merchant_prepare_id);

CREATE UNIQUE INDEX IF NOT EXISTS uq_click_attempts_confirm_id
    ON public.click_payment_attempts (merchant_confirm_id)
    WHERE merchant_confirm_id IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS uq_click_attempts_one_completed_per_order
    ON public.click_payment_attempts (order_id)
    WHERE status = 'completed';

CREATE INDEX IF NOT EXISTS idx_click_attempts_order_created
    ON public.click_payment_attempts (order_id, created_at DESC);

-- Collision-safe monotonic sequence synchronization (idempotent & reapply-safe)
SELECT setval(
    'public.seq_click_merchant_prepare_id',
    GREATEST(
        COALESCE((SELECT MAX(merchant_prepare_id) FROM public.click_payment_attempts), 999),
        COALESCE((SELECT MAX(merchant_confirm_id) FROM public.click_payment_attempts), 999),
        (SELECT CASE WHEN is_called THEN last_value ELSE 999 END
         FROM public.seq_click_merchant_prepare_id)
    ),
    TRUE
);

CREATE OR REPLACE FUNCTION public.enforce_click_attempt_order_match()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
    v_ord_code       TEXT;
    v_ord_method     TEXT;
    v_ord_currency   TEXT;
    v_ord_amount     BIGINT;
    v_pay_order_id   UUID;
BEGIN
    SELECT p.order_id
    INTO v_pay_order_id
    FROM public.payments p
    WHERE p.id = NEW.payment_id;

    IF v_pay_order_id IS DISTINCT FROM NEW.order_id THEN
        RAISE EXCEPTION 'click_payment_attempts.payment_id does not belong to order_id'
            USING ERRCODE = 'check_violation';
    END IF;

    SELECT o.order_code, o.payment_method, o.settlement_currency, o.settlement_amount_minor
    INTO v_ord_code, v_ord_method, v_ord_currency, v_ord_amount
    FROM public.orders o
    WHERE o.id = NEW.order_id;

    IF v_ord_code IS DISTINCT FROM NEW.merchant_trans_id THEN
        RAISE EXCEPTION 'click_payment_attempts.merchant_trans_id must match orders.order_code'
            USING ERRCODE = 'check_violation';
    END IF;

    IF v_ord_method IS DISTINCT FROM 'click' THEN
        RAISE EXCEPTION 'click_payment_attempts requires orders.payment_method = click'
            USING ERRCODE = 'check_violation';
    END IF;

    IF v_ord_currency IS DISTINCT FROM 'UZS' OR v_ord_amount IS NULL THEN
        RAISE EXCEPTION 'click_payment_attempts requires orders.settlement_currency = UZS with non-null minor amount'
            USING ERRCODE = 'check_violation';
    END IF;

    IF NEW.amount_tiyin IS DISTINCT FROM v_ord_amount THEN
        RAISE EXCEPTION 'click_payment_attempts.amount_tiyin (%) does not match orders.settlement_amount_minor (%)',
            NEW.amount_tiyin, v_ord_amount
            USING ERRCODE = 'check_violation';
    END IF;

    RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.enforce_click_attempt_order_match() FROM PUBLIC, anon, authenticated;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1
        FROM pg_trigger t
        JOIN pg_class c ON c.oid = t.tgrelid
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE NOT t.tgisinternal
          AND n.nspname = 'public'
          AND c.relname = 'click_payment_attempts'
          AND t.tgname = 'trg_click_attempts_match_order'
    ) THEN
        CREATE TRIGGER trg_click_attempts_match_order
            BEFORE INSERT OR UPDATE ON public.click_payment_attempts
            FOR EACH ROW EXECUTE FUNCTION public.enforce_click_attempt_order_match();
    END IF;
END $$;

CREATE OR REPLACE FUNCTION public.protect_click_attempt_immutability()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION 'click_payment_attempts rows cannot be deleted'
            USING ERRCODE = 'check_violation';
    END IF;

    -- Original Prepare identifiers and amount are always immutable
    IF NEW.id IS DISTINCT FROM OLD.id
       OR NEW.order_id IS DISTINCT FROM OLD.order_id
       OR NEW.payment_id IS DISTINCT FROM OLD.payment_id
       OR NEW.click_trans_id IS DISTINCT FROM OLD.click_trans_id
       OR NEW.merchant_trans_id IS DISTINCT FROM OLD.merchant_trans_id
       OR NEW.service_id IS DISTINCT FROM OLD.service_id
       OR NEW.merchant_prepare_id IS DISTINCT FROM OLD.merchant_prepare_id
       OR NEW.amount_tiyin IS DISTINCT FROM OLD.amount_tiyin
       OR NEW.sign_time IS DISTINCT FROM OLD.sign_time
       OR NEW.prepare_response IS DISTINCT FROM OLD.prepare_response
       OR NEW.prepared_at IS DISTINCT FROM OLD.prepared_at
       OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
        RAISE EXCEPTION 'click_payment_attempts original Prepare identifiers and amount are immutable'
            USING ERRCODE = 'check_violation';
    END IF;

    -- Completed attempts are strictly terminal and immutable
    IF OLD.status = 'completed' THEN
        IF NEW.status IS DISTINCT FROM 'completed'
           OR NEW.merchant_confirm_id IS DISTINCT FROM OLD.merchant_confirm_id
           OR NEW.click_paydoc_id IS DISTINCT FROM OLD.click_paydoc_id
           OR NEW.gateway_error_code IS DISTINCT FROM OLD.gateway_error_code
           OR NEW.complete_response IS DISTINCT FROM OLD.complete_response
           OR NEW.completed_at IS DISTINCT FROM OLD.completed_at
           OR NEW.cancelled_at IS DISTINCT FROM OLD.cancelled_at THEN
            RAISE EXCEPTION 'Completed click_payment_attempts row is terminal and immutable'
                USING ERRCODE = 'check_violation';
        END IF;
    ELSE
        -- Validate allowed non-completed transitions
        IF NEW.status IS DISTINCT FROM OLD.status THEN
            IF OLD.status = 'prepared'
               AND NEW.status IN ('completed', 'cancelled', 'superseded', 'expired') THEN
                NULL;
            ELSE
                RAISE EXCEPTION 'Invalid click_payment_attempts status transition from % to %',
                    OLD.status, NEW.status
                    USING ERRCODE = 'check_violation';
            END IF;
        END IF;
    END IF;

    NEW.updated_at := NOW();
    RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.protect_click_attempt_immutability() FROM PUBLIC, anon, authenticated;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1
        FROM pg_trigger t
        JOIN pg_class c ON c.oid = t.tgrelid
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE NOT t.tgisinternal
          AND n.nspname = 'public'
          AND c.relname = 'click_payment_attempts'
          AND t.tgname = 'trg_click_attempts_immutability'
    ) THEN
        CREATE TRIGGER trg_click_attempts_immutability
            BEFORE UPDATE OR DELETE ON public.click_payment_attempts
            FOR EACH ROW EXECUTE FUNCTION public.protect_click_attempt_immutability();
    END IF;
END $$;

ALTER TABLE public.click_payment_attempts ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.click_payment_attempts FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, INSERT, UPDATE ON public.click_payment_attempts TO service_role;

-- ----------------------------------------------------------------------------
-- 6. PAYMENTS: Settlement Columns, Winning Attempt Link & Cross-Table Match
-- ----------------------------------------------------------------------------
ALTER TABLE public.payments
    ADD COLUMN IF NOT EXISTS settlement_currency      TEXT,
    ADD COLUMN IF NOT EXISTS settlement_amount_minor  BIGINT,
    ADD COLUMN IF NOT EXISTS winning_click_attempt_id UUID REFERENCES public.click_payment_attempts(id) ON DELETE RESTRICT,
    ADD COLUMN IF NOT EXISTS gateway_completed_at     TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS gateway_cancelled_at     TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS gateway_error_code       INTEGER;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conrelid = 'public.payments'::regclass
          AND conname = 'chk_payments_settlement_currency'
    ) THEN
        ALTER TABLE public.payments
            ADD CONSTRAINT chk_payments_settlement_currency
            CHECK (settlement_currency IS NULL OR settlement_currency IN ('UZS', 'USD'));
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conrelid = 'public.payments'::regclass
          AND conname = 'chk_payments_settlement_atomic'
    ) THEN
        ALTER TABLE public.payments
            ADD CONSTRAINT chk_payments_settlement_atomic
            CHECK (
                (settlement_currency IS NULL AND settlement_amount_minor IS NULL)
                OR (settlement_currency IS NOT NULL AND settlement_amount_minor IS NOT NULL AND settlement_amount_minor > 0)
            );
    END IF;
END $$;

CREATE OR REPLACE FUNCTION public.enforce_payment_order_settlement_match()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
    v_ord_currency TEXT;
    v_ord_amount   BIGINT;
BEGIN
    SELECT o.settlement_currency, o.settlement_amount_minor
    INTO v_ord_currency, v_ord_amount
    FROM public.orders o
    WHERE o.id = NEW.order_id;

    IF NEW.settlement_currency IS DISTINCT FROM v_ord_currency
       OR NEW.settlement_amount_minor IS DISTINCT FROM v_ord_amount THEN
        RAISE EXCEPTION 'payments settlement currency/amount must exactly match parent orders row'
            USING ERRCODE = 'check_violation';
    END IF;

    RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.enforce_payment_order_settlement_match() FROM PUBLIC, anon, authenticated;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1
        FROM pg_trigger t
        JOIN pg_class c ON c.oid = t.tgrelid
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE NOT t.tgisinternal
          AND n.nspname = 'public'
          AND c.relname = 'payments'
          AND t.tgname = 'trg_payments_match_order_settlement'
    ) THEN
        CREATE TRIGGER trg_payments_match_order_settlement
            BEFORE INSERT OR UPDATE ON public.payments
            FOR EACH ROW EXECUTE FUNCTION public.enforce_payment_order_settlement_match();
    END IF;
END $$;

-- ----------------------------------------------------------------------------
-- 7. POST-APPLY SECURITY & INTEGRITY SELF-CHECK
-- ----------------------------------------------------------------------------
DO $$
DECLARE
    v_role    TEXT;
    v_priv    TEXT;
    v_trg_cnt INTEGER;
BEGIN
    IF has_column_privilege('authenticated', 'public.orders', 'delivery_pin', 'SELECT') THEN
        RAISE EXCEPTION 'Security regression: authenticated has SELECT on public.orders.delivery_pin';
    END IF;

    IF has_column_privilege('authenticated', 'public.couriers', 'date_of_birth', 'SELECT') THEN
        RAISE EXCEPTION 'Security regression: authenticated has SELECT on public.couriers.date_of_birth';
    END IF;

    FOREACH v_role IN ARRAY ARRAY['public', 'anon', 'authenticated'] LOOP
        FOREACH v_priv IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE'] LOOP
            IF has_table_privilege(v_role, 'public.notification_outbox', v_priv) THEN
                RAISE EXCEPTION 'Security regression: % has % on public.notification_outbox', v_role, v_priv;
            END IF;
            IF has_table_privilege(v_role, 'public.fx_rates', v_priv) THEN
                RAISE EXCEPTION 'Security regression: % has % on public.fx_rates', v_role, v_priv;
            END IF;
            IF has_table_privilege(v_role, 'public.click_payment_attempts', v_priv) THEN
                RAISE EXCEPTION 'Security regression: % has % on public.click_payment_attempts', v_role, v_priv;
            END IF;
        END LOOP;

        FOREACH v_priv IN ARRAY ARRAY['USAGE', 'SELECT', 'UPDATE'] LOOP
            IF has_sequence_privilege(v_role, 'public.seq_click_merchant_prepare_id', v_priv) THEN
                RAISE EXCEPTION 'Security regression: % has % on public.seq_click_merchant_prepare_id', v_role, v_priv;
            END IF;
        END LOOP;
    END LOOP;

    -- Verify service_role least-privilege boundaries
    IF NOT has_table_privilege('service_role', 'public.fx_rates', 'SELECT') THEN
        RAISE EXCEPTION 'Missing privilege: service_role lacks SELECT on public.fx_rates';
    END IF;
    FOREACH v_priv IN ARRAY ARRAY['INSERT', 'UPDATE', 'DELETE'] LOOP
        IF has_table_privilege('service_role', 'public.fx_rates', v_priv) THEN
            RAISE EXCEPTION 'Security regression: service_role has direct % on public.fx_rates', v_priv;
        END IF;
    END LOOP;

    IF has_table_privilege('service_role', 'public.click_payment_attempts', 'DELETE') THEN
        RAISE EXCEPTION 'Security regression: service_role has DELETE on public.click_payment_attempts';
    END IF;

    IF NOT has_sequence_privilege('service_role', 'public.seq_click_merchant_prepare_id', 'USAGE') THEN
        RAISE EXCEPTION 'Missing privilege: service_role lacks USAGE on public.seq_click_merchant_prepare_id';
    END IF;

    -- Verify all 6 Migration 010 triggers are attached and enabled
    SELECT COUNT(*)
    INTO v_trg_cnt
    FROM pg_trigger t
    JOIN pg_class c ON c.oid = t.tgrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE NOT t.tgisinternal
      AND n.nspname = 'public'
      AND t.tgenabled <> 'D'
      AND t.tgname IN (
          'trg_fx_rates_validate_insert',
          'trg_fx_rates_protect_history',
          'trg_orders_protect_settlement_snapshot',
          'trg_click_attempts_match_order',
          'trg_click_attempts_immutability',
          'trg_payments_match_order_settlement'
      );

    IF v_trg_cnt <> 6 THEN
        RAISE EXCEPTION 'Expected 6 enabled Migration 010 triggers, found %', v_trg_cnt;
    END IF;
END $$;
