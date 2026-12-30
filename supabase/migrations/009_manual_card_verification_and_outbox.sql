-- ============================================================================
-- Migration 009: Manual Card Payment Verification & Durable Telegram Outbox
-- Implements TASK 196 frozen specification:
-- - Fail-closed prerequisite verification (005, 006, 007, 008).
-- - orders.payment_deadline_at & orders.inventory_restored_at (single-restore guard).
-- - Partial unique index uq_orders_card_p2p_payment_ref_norm (duplicate ref block).
-- - payments.verified_by_admin (nullable for api_key), verified_at, rejection_reason.
-- - public.notification_outbox (durable lease/claim outbox, RLS + service_role ONLY).
-- Non-destructive, zero-DROP, idempotent, fail-closed.
-- Wrapped by the Supabase migration runner transaction (no inner BEGIN/COMMIT).
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. FAIL-CLOSED PREREQUISITE CHECKS (requires Step 0 + 005 + 006 + 007 + 008)
-- ----------------------------------------------------------------------------
DO $$
DECLARE
    v_missing_order_cols   TEXT;
    v_missing_courier_cols TEXT;
    v_has_idem_table       BOOLEAN;
    v_has_transition_trg   BOOLEAN;
    v_payments_status_type TEXT;
BEGIN
    -- Verify 005 & 006 columns on public.orders
    SELECT string_agg(req.col, ', ' ORDER BY req.col)
    INTO v_missing_order_cols
    FROM (VALUES
        ('payment_method'),
        ('payment_ref'),
        ('cancel_deadline_at'),
        ('pin_locked_until'),
        ('idempotency_key')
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
            'Migration 005/006 prerequisite missing on public.orders (missing columns: %); refusing to apply 009',
            v_missing_order_cols;
    END IF;

    -- Verify 006 public.idempotency_keys & enforce_order_status_transition trigger
    SELECT (to_regclass('public.idempotency_keys') IS NOT NULL)
    INTO v_has_idem_table;

    IF NOT COALESCE(v_has_idem_table, FALSE) THEN
        RAISE EXCEPTION
            'Migration 006 prerequisite missing: public.idempotency_keys does not exist; refusing to apply 009';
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
    INTO v_has_transition_trg;

    IF NOT COALESCE(v_has_transition_trg, FALSE) THEN
        RAISE EXCEPTION
            'Migration 006 prerequisite missing: enabled trigger trg_orders_enforce_lifecycle not found on public.orders; refusing to apply 009';
    END IF;

    -- Verify 007/008 columns on public.couriers
    SELECT string_agg(req.col, ', ' ORDER BY req.col)
    INTO v_missing_courier_cols
    FROM (VALUES ('courier_status'), ('date_of_birth'), ('courier_unpaid_debt')) AS req(col)
    WHERE NOT EXISTS (
        SELECT 1
        FROM information_schema.columns
        WHERE table_schema = 'public'
          AND table_name = 'couriers'
          AND column_name = req.col
    );

    IF v_missing_courier_cols IS NOT NULL THEN
        RAISE EXCEPTION
            'Migration 007/008 prerequisite missing on public.couriers (missing columns: %); refusing to apply 009',
            v_missing_courier_cols;
    END IF;

    -- Verify 008 privacy hardening: authenticated must NOT have SELECT on public.couriers.date_of_birth
    IF has_column_privilege('authenticated', 'public.couriers', 'date_of_birth', 'SELECT') THEN
        RAISE EXCEPTION
            'Migration 008 prerequisite missing: authenticated still has SELECT on public.couriers.date_of_birth; refusing to apply 009';
    END IF;

    -- Verify public.payments.status is TEXT (compatible with pending_verification/rejected/expired)
    SELECT data_type
    INTO v_payments_status_type
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'payments'
      AND column_name = 'status';

    IF v_payments_status_type IS DISTINCT FROM 'text' THEN
        RAISE EXCEPTION
            'Unexpected public.payments.status type (%); expected text; refusing to apply 009',
            COALESCE(v_payments_status_type, 'MISSING');
    END IF;
END $$;

-- ----------------------------------------------------------------------------
-- 2. ORDERS: Payment verification deadline, single-restore guard & ref dedup
-- ----------------------------------------------------------------------------
ALTER TABLE public.orders
    ADD COLUMN IF NOT EXISTS payment_deadline_at   TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS inventory_restored_at TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS idx_orders_pending_payment_deadline
    ON public.orders (payment_deadline_at)
    WHERE status = 'pending_payment' AND payment_deadline_at IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS uq_orders_card_p2p_payment_ref_norm
    ON public.orders (lower(btrim(payment_ref)))
    WHERE payment_method = 'card_p2p'
      AND payment_ref IS NOT NULL
      AND btrim(payment_ref) <> ''
      AND status NOT IN ('cancelled', 'expired');

-- ----------------------------------------------------------------------------
-- 3. PAYMENTS: Manual admin verification metadata (nullable admin UUID for api_key)
-- ----------------------------------------------------------------------------
ALTER TABLE public.payments
    ADD COLUMN IF NOT EXISTS verified_by_admin UUID REFERENCES public.users(id) ON DELETE SET NULL,
    ADD COLUMN IF NOT EXISTS verified_at       TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS rejection_reason  TEXT;

-- ----------------------------------------------------------------------------
-- 4. DURABLE NOTIFICATION OUTBOX (Server-Only, Lease/Claim Concurrency Safe)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.notification_outbox (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    dedup_key       TEXT UNIQUE NOT NULL,
    channel         TEXT NOT NULL CHECK (channel IN ('telegram_admin')),
    order_id        UUID REFERENCES public.orders(id) ON DELETE CASCADE,
    payload         JSONB NOT NULL DEFAULT '{}'::jsonb,
    status          TEXT NOT NULL DEFAULT 'pending'
                    CHECK (status IN ('pending', 'processing', 'sent', 'dead_letter')),
    attempts        INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
    locked_until    TIMESTAMPTZ,
    next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    last_error      TEXT,
    sent_at         TIMESTAMPTZ,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_notification_outbox_claim
    ON public.notification_outbox (next_attempt_at)
    WHERE status IN ('pending', 'processing');

CREATE INDEX IF NOT EXISTS idx_notification_outbox_stale_lease
    ON public.notification_outbox (locked_until)
    WHERE status = 'processing';

ALTER TABLE public.notification_outbox ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.notification_outbox FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON public.notification_outbox TO service_role;

-- ----------------------------------------------------------------------------
-- 5. POST-APPLY SELF-CHECK: Ensure delivery_pin & outbox ACLs have zero regressions
-- ----------------------------------------------------------------------------
DO $$
DECLARE
    v_role TEXT;
    v_priv TEXT;
BEGIN
    IF has_column_privilege('authenticated', 'public.orders', 'delivery_pin', 'SELECT') THEN
        RAISE EXCEPTION 'Security regression: authenticated still has SELECT on public.orders.delivery_pin';
    END IF;
    FOREACH v_role IN ARRAY ARRAY['public', 'anon', 'authenticated'] LOOP
        FOREACH v_priv IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE'] LOOP
            IF has_table_privilege(v_role, 'public.notification_outbox', v_priv) THEN
                RAISE EXCEPTION
                    'Security regression: role % still has % on public.notification_outbox',
                    v_role, v_priv;
            END IF;
        END LOOP;
    END LOOP;
END $$;
