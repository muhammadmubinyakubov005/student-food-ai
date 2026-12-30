-- ============================================================================
-- RECOVERY ARTIFACT ONLY — NEVER RUN AS A FORWARD MIGRATION.
-- Rollback for 010_click_uzs_settlement_and_fx_rates.sql.
--
-- FAIL-CLOSED FINANCIAL HISTORY GUARD (TASK 260 P1-2):
-- This rollback is ONLY permitted on an unused, pre-traffic installation.
-- If ANY Click attempt, UZS settlement order, UZS settlement payment, or FX
-- rate history exists, rollback immediately aborts with SQLSTATE 23514 before
-- executing any destructive DDL.
--
-- PRESERVED:
-- - Existing orders and payments rows (including legacy USD rows).
-- - public.seq_click_merchant_prepare_id (INTENTIONALLY NOT DROPPED so
--   re-applying Migration 010 cannot collide with external Click IDs).
-- ============================================================================

-- 0. FAIL-CLOSED PRE-TRAFFIC FINANCIAL DATA GUARD (runs BEFORE any DDL)
DO $$
DECLARE
    v_has_data BOOLEAN := FALSE;
BEGIN
    IF to_regclass('public.click_payment_attempts') IS NOT NULL THEN
        EXECUTE 'SELECT EXISTS (SELECT 1 FROM public.click_payment_attempts LIMIT 1)' INTO v_has_data;
        IF v_has_data THEN
            RAISE EXCEPTION
                'Refusing Migration 010 rollback: public.click_payment_attempts contains financial history'
                USING ERRCODE = 'check_violation';
        END IF;
    END IF;

    IF EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'orders' AND column_name = 'settlement_currency'
    ) THEN
        EXECUTE 'SELECT EXISTS (SELECT 1 FROM public.orders WHERE settlement_currency IS NOT NULL LIMIT 1)' INTO v_has_data;
        IF v_has_data THEN
            RAISE EXCEPTION
                'Refusing Migration 010 rollback: public.orders contains recorded settlement_currency data'
                USING ERRCODE = 'check_violation';
        END IF;
    END IF;

    IF EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'payments' AND column_name = 'settlement_currency'
    ) THEN
        EXECUTE 'SELECT EXISTS (SELECT 1 FROM public.payments WHERE settlement_currency IS NOT NULL LIMIT 1)' INTO v_has_data;
        IF v_has_data THEN
            RAISE EXCEPTION
                'Refusing Migration 010 rollback: public.payments contains recorded settlement_currency data'
                USING ERRCODE = 'check_violation';
        END IF;
    END IF;

    IF to_regclass('public.fx_rates') IS NOT NULL THEN
        EXECUTE 'SELECT EXISTS (SELECT 1 FROM public.fx_rates LIMIT 1)' INTO v_has_data;
        IF v_has_data THEN
            RAISE EXCEPTION
                'Refusing Migration 010 rollback: public.fx_rates contains recorded FX rate history'
                USING ERRCODE = 'check_violation';
        END IF;
    END IF;
END $$;

-- 1. Remove payments 010 trigger, function, FK column (respects ON DELETE RESTRICT), and columns
DROP TRIGGER IF EXISTS trg_payments_match_order_settlement ON public.payments;
DROP FUNCTION IF EXISTS public.enforce_payment_order_settlement_match();

ALTER TABLE public.payments
    DROP CONSTRAINT IF EXISTS chk_payments_settlement_atomic,
    DROP CONSTRAINT IF EXISTS chk_payments_settlement_currency,
    DROP COLUMN IF EXISTS winning_click_attempt_id,
    DROP COLUMN IF EXISTS gateway_completed_at,
    DROP COLUMN IF EXISTS gateway_cancelled_at,
    DROP COLUMN IF EXISTS gateway_error_code,
    DROP COLUMN IF EXISTS settlement_amount_minor,
    DROP COLUMN IF EXISTS settlement_currency;

-- 2. Remove click_payment_attempts triggers, functions, indexes, and table
DROP TRIGGER IF EXISTS trg_click_attempts_immutability ON public.click_payment_attempts;
DROP FUNCTION IF EXISTS public.protect_click_attempt_immutability();

DROP TRIGGER IF EXISTS trg_click_attempts_match_order ON public.click_payment_attempts;
DROP FUNCTION IF EXISTS public.enforce_click_attempt_order_match();

DROP INDEX IF EXISTS public.idx_click_attempts_order_created;
DROP INDEX IF EXISTS public.uq_click_attempts_one_completed_per_order;
DROP INDEX IF EXISTS public.uq_click_attempts_confirm_id;
DROP INDEX IF EXISTS public.uq_click_attempts_prepare_id;
DROP INDEX IF EXISTS public.uq_click_attempts_click_trans_id;
DROP TABLE IF EXISTS public.click_payment_attempts;

-- 3. Remove orders 010 trigger, function, constraints, and columns
DROP TRIGGER IF EXISTS trg_orders_protect_settlement_snapshot ON public.orders;
DROP FUNCTION IF EXISTS public.protect_order_settlement_snapshot();

ALTER TABLE public.orders
    DROP CONSTRAINT IF EXISTS chk_orders_click_requires_deadline,
    DROP CONSTRAINT IF EXISTS chk_orders_uzs_requires_fx_snapshot,
    DROP CONSTRAINT IF EXISTS chk_orders_settlement_atomic,
    DROP CONSTRAINT IF EXISTS chk_orders_settlement_currency,
    DROP COLUMN IF EXISTS fx_rate_captured_at,
    DROP COLUMN IF EXISTS fx_rate_source,
    DROP COLUMN IF EXISTS fx_rate_uzs_per_usd,
    DROP COLUMN IF EXISTS settlement_amount_minor,
    DROP COLUMN IF EXISTS settlement_currency;

-- 4. Remove fx_rates trusted functions, triggers, index, and table
DROP FUNCTION IF EXISTS public.admin_deactivate_fx_rate(UUID, UUID, TEXT, TEXT);
DROP FUNCTION IF EXISTS public.admin_publish_fx_rate(NUMERIC, TEXT, TIMESTAMPTZ, TIMESTAMPTZ, UUID, TEXT, TEXT);

DROP TRIGGER IF EXISTS trg_fx_rates_protect_history ON public.fx_rates;
DROP FUNCTION IF EXISTS public.protect_fx_rates_history();

DROP TRIGGER IF EXISTS trg_fx_rates_validate_insert ON public.fx_rates;
DROP FUNCTION IF EXISTS public.validate_fx_rate_insert();

DROP INDEX IF EXISTS public.idx_fx_rates_active_pair;
DROP TABLE IF EXISTS public.fx_rates;

-- 5. INTENTIONALLY PRESERVED: public.seq_click_merchant_prepare_id
--    Never DROP this sequence so external Click IDs remain strictly monotonic.
