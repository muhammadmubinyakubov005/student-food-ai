-- ============================================================================
-- Migration 001: Core Schema — Student Food AI
-- 7 Enums, 16 Core Tables, Security-Invoker Access View, Immutable Audit Log
-- ============================================================================

CREATE EXTENSION IF NOT EXISTS "pgcrypto";

-- ----------------------------------------------------------------------------
-- ENUMS
-- ----------------------------------------------------------------------------
DO $$ BEGIN
    CREATE TYPE public.user_role AS ENUM ('student', 'restaurant', 'courier', 'admin');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
    CREATE TYPE public.verification_status AS ENUM ('pending', 'verified', 'rejected');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
    CREATE TYPE public.storage_condition AS ENUM ('hot', 'chilled', 'bakery', 'ambient');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
    CREATE TYPE public.fulfillment_mode AS ENUM ('self_pickup', 'student_delivery');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
    CREATE TYPE public.order_status AS ENUM (
        'pending_payment',
        'reserved',
        'batched_for_courier',
        'courier_assigned',
        'picked_up',
        'delivered',
        'cancelled',
        'disputed',
        'refunded'
    );
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
    CREATE TYPE public.escrow_status AS ENUM ('held', 'released', 'refunded', 'disputed_hold');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
    CREATE TYPE public.appeal_status AS ENUM ('none', 'submitted', 'under_review', 'approved', 'rejected');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- ----------------------------------------------------------------------------
-- 1. USERS (Unified Identity + Dual-Condition Suspension Rule)
-- Account unlocks ONLY when: NOW() >= suspended_until AND unpaid_debt = 0
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.users (
    id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    auth_user_id        UUID UNIQUE REFERENCES auth.users(id) ON DELETE SET NULL,
    email               TEXT UNIQUE NOT NULL,
    phone               TEXT UNIQUE,
    full_name           TEXT NOT NULL,
    role                public.user_role NOT NULL DEFAULT 'student',
    is_active           BOOLEAN NOT NULL DEFAULT TRUE,
    suspended_until     TIMESTAMPTZ,
    unpaid_debt         NUMERIC(10, 2) NOT NULL DEFAULT 0 CHECK (unpaid_debt >= 0),
    suspension_reason   TEXT,
    trust_weight        NUMERIC(4, 2) NOT NULL DEFAULT 1.00 CHECK (trust_weight BETWEEN 0.05 AND 1.50),
    created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Security-invoker view enforcing exact dual-unlock rule without bypassing RLS
CREATE OR REPLACE VIEW public.v_user_access_status
WITH (security_invoker = true) AS
SELECT
    id,
    full_name,
    role,
    suspended_until,
    unpaid_debt,
    CASE
        WHEN (suspended_until IS NULL OR NOW() >= suspended_until) AND unpaid_debt = 0
            THEN TRUE
        ELSE FALSE
    END AS is_unlocked
FROM public.users;

-- ----------------------------------------------------------------------------
-- 2. STUDENTS (Verified Student Access - 3rd-Degree Price Discrimination)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.students (
    id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id             UUID UNIQUE NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
    university_name     TEXT NOT NULL,
    university_email    TEXT UNIQUE,
    student_id_code     TEXT UNIQUE NOT NULL,
    dorm_name           TEXT,
    dorm_room           TEXT,
    verification_method TEXT NOT NULL DEFAULT 'university_email',
    verification_state  public.verification_status NOT NULL DEFAULT 'pending',
    daily_order_limit   INTEGER NOT NULL DEFAULT 2,
    zero_waste_points   INTEGER NOT NULL DEFAULT 0,
    total_saved_usd     NUMERIC(10, 2) NOT NULL DEFAULT 0,
    meals_rescued       INTEGER NOT NULL DEFAULT 0,
    false_report_count  INTEGER NOT NULL DEFAULT 0,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- ----------------------------------------------------------------------------
-- 3. RESTAURANTS (Choyxona / Oshxona / Cafe / Bakery Partners)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.restaurants (
    id                   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    owner_user_id        UUID NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
    name                 TEXT NOT NULL,
    category             TEXT NOT NULL DEFAULT 'Choyxona',
    address              TEXT NOT NULL,
    campus_zone          TEXT NOT NULL,
    distance_km          NUMERIC(4, 2) NOT NULL DEFAULT 0.4,
    phone                TEXT NOT NULL,
    commission_rate      NUMERIC(4, 2) NOT NULL DEFAULT 0.12,
    freshness_score      NUMERIC(5, 2) NOT NULL DEFAULT 98.00 CHECK (freshness_score BETWEEN 0 AND 100),
    red_strikes          INTEGER NOT NULL DEFAULT 0,
    strike_expires_at    TIMESTAMPTZ,
    verified_fresh       BOOLEAN NOT NULL DEFAULT TRUE,
    verification_state   public.verification_status NOT NULL DEFAULT 'verified',
    payout_hold_hours    INTEGER NOT NULL DEFAULT 24,
    contract_accepted_at TIMESTAMPTZ,
    total_recovered_usd  NUMERIC(12, 2) NOT NULL DEFAULT 0,
    created_at           TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- ----------------------------------------------------------------------------
-- 4. COURIERS (Campus Runners — Students Delivering Between Classes/Dorms)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.couriers (
    id                            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id                       UUID UNIQUE NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
    student_id                    UUID UNIQUE NOT NULL REFERENCES public.students(id) ON DELETE CASCADE,
    is_online                     BOOLEAN NOT NULL DEFAULT FALSE,
    transport_mode                TEXT NOT NULL DEFAULT 'walk',
    current_zone                  TEXT NOT NULL DEFAULT 'Main Campus',
    trust_tier                    INTEGER NOT NULL DEFAULT 1 CHECK (trust_tier BETWEEN 1 AND 3),
    max_batch_size                INTEGER NOT NULL DEFAULT 1,
    completed_deliveries          INTEGER NOT NULL DEFAULT 0,
    rating_avg                    NUMERIC(3, 2) NOT NULL DEFAULT 5.00,
    courier_agreement_accepted_at TIMESTAMPTZ,
    rolling_reserve_usd           NUMERIC(10, 2) NOT NULL DEFAULT 0,
    total_earnings_usd            NUMERIC(10, 2) NOT NULL DEFAULT 0,
    created_at                    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- ----------------------------------------------------------------------------
-- 5. FOODS (Reusable Catalog Templates per Restaurant)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.foods (
    id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    restaurant_id       UUID NOT NULL REFERENCES public.restaurants(id) ON DELETE CASCADE,
    name                TEXT NOT NULL,
    description         TEXT,
    category            TEXT NOT NULL DEFAULT 'Hot Meal',
    portion_weight_kg   NUMERIC(5, 3) NOT NULL DEFAULT 0.450,
    co2_kg_per_portion  NUMERIC(5, 3) NOT NULL DEFAULT 1.150,
    storage_type        public.storage_condition NOT NULL DEFAULT 'hot',
    allergens           TEXT[] NOT NULL DEFAULT ARRAY['halal'],
    base_price_usd      NUMERIC(8, 2) NOT NULL CHECK (base_price_usd > 0),
    min_floor_price_usd NUMERIC(8, 2) NOT NULL CHECK (min_floor_price_usd > 0),
    image_url           TEXT,
    is_mystery_box      BOOLEAN NOT NULL DEFAULT FALSE,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- ----------------------------------------------------------------------------
-- 6. FOOD BATCHES (Surplus Drops with Mandatory Food Safety Fields)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.food_batches (
    id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    restaurant_id       UUID NOT NULL REFERENCES public.restaurants(id) ON DELETE CASCADE,
    food_id             UUID REFERENCES public.foods(id) ON DELETE SET NULL,
    title               TEXT NOT NULL,
    storage_type        public.storage_condition NOT NULL DEFAULT 'hot',
    allergens           TEXT[] NOT NULL DEFAULT ARRAY['halal'],
    cooked_at           TIMESTAMPTZ NOT NULL,
    expires_at          TIMESTAMPTZ NOT NULL,
    pickup_window_start TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    pickup_window_end   TIMESTAMPTZ NOT NULL,
    original_price_usd  NUMERIC(8, 2) NOT NULL CHECK (original_price_usd > 0),
    min_price_usd       NUMERIC(8, 2) NOT NULL CHECK (min_price_usd > 0 AND min_price_usd <= original_price_usd),
    initial_qty         INTEGER NOT NULL CHECK (initial_qty > 0),
    remaining_qty       INTEGER NOT NULL CHECK (remaining_qty >= 0),
    decay_alpha         NUMERIC(4, 2) NOT NULL DEFAULT 0.85,
    inventory_gamma     NUMERIC(4, 2) NOT NULL DEFAULT 0.25,
    packaging_photo_url TEXT,
    source_channel      TEXT NOT NULL DEFAULT 'voice_ai',
    status              TEXT NOT NULL DEFAULT 'active',
    created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT chk_expiry_after_cooked CHECK (expires_at > cooked_at)
);

-- ----------------------------------------------------------------------------
-- 7. DELIVERY BATCHES (Dorm Batching Economics: 1 Runner -> 2-4 Dorm Orders)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.delivery_batches (
    id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    restaurant_id       UUID NOT NULL REFERENCES public.restaurants(id) ON DELETE CASCADE,
    courier_id          UUID REFERENCES public.couriers(id) ON DELETE SET NULL,
    target_dorm         TEXT NOT NULL,
    order_count         INTEGER NOT NULL DEFAULT 0,
    estimated_walk_min  INTEGER NOT NULL DEFAULT 6,
    courier_payout_usd  NUMERIC(8, 2) NOT NULL DEFAULT 0,
    status              TEXT NOT NULL DEFAULT 'forming',
    dispatched_at       TIMESTAMPTZ,
    accepted_at         TIMESTAMPTZ,
    safety_call_at      TIMESTAMPTZ,
    completed_at        TIMESTAMPTZ,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- ----------------------------------------------------------------------------
-- 8. ORDERS (Dual-Handshake Pickup QR + Delivery 4-Digit PIN)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.orders (
    id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    order_code          TEXT UNIQUE NOT NULL,
    student_id          UUID NOT NULL REFERENCES public.students(id) ON DELETE RESTRICT,
    restaurant_id       UUID NOT NULL REFERENCES public.restaurants(id) ON DELETE RESTRICT,
    delivery_batch_id   UUID REFERENCES public.delivery_batches(id) ON DELETE SET NULL,
    courier_id          UUID REFERENCES public.couriers(id) ON DELETE SET NULL,
    fulfillment_mode    public.fulfillment_mode NOT NULL DEFAULT 'self_pickup',
    bring_own_container BOOLEAN NOT NULL DEFAULT FALSE,
    food_subtotal_usd   NUMERIC(8, 2) NOT NULL,
    eco_discount_usd    NUMERIC(8, 2) NOT NULL DEFAULT 0,
    delivery_fee_usd    NUMERIC(8, 2) NOT NULL DEFAULT 0,
    total_paid_usd      NUMERIC(8, 2) NOT NULL,
    pickup_qr_code      TEXT UNIQUE NOT NULL,
    delivery_pin        CHAR(4) NOT NULL,
    status              public.order_status NOT NULL DEFAULT 'reserved',
    escrow_state        public.escrow_status NOT NULL DEFAULT 'held',
    picked_up_at        TIMESTAMPTZ,
    delivered_at        TIMESTAMPTZ,
    pin_issue_flagged   BOOLEAN NOT NULL DEFAULT FALSE,
    source_channel      TEXT NOT NULL DEFAULT 'web',
    created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- ----------------------------------------------------------------------------
-- 9. ORDER ITEMS
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.order_items (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    order_id        UUID NOT NULL REFERENCES public.orders(id) ON DELETE CASCADE,
    food_batch_id   UUID NOT NULL REFERENCES public.food_batches(id) ON DELETE RESTRICT,
    quantity        INTEGER NOT NULL CHECK (quantity > 0),
    unit_price_usd  NUMERIC(8, 2) NOT NULL,
    line_total_usd  NUMERIC(8, 2) NOT NULL
);

-- ----------------------------------------------------------------------------
-- 10. PAYMENTS (Cashless Only — Demo Wallet / Split-Payment Ready)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.payments (
    id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    order_id         UUID UNIQUE NOT NULL REFERENCES public.orders(id) ON DELETE CASCADE,
    provider         TEXT NOT NULL DEFAULT 'demo_escrow',
    provider_tx_id   TEXT UNIQUE,
    amount_usd       NUMERIC(10, 2) NOT NULL,
    currency         CHAR(3) NOT NULL DEFAULT 'USD',
    status           TEXT NOT NULL DEFAULT 'held',
    webhook_verified BOOLEAN NOT NULL DEFAULT FALSE,
    created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- ----------------------------------------------------------------------------
-- 11. TRANSACTIONS (Double-Entry Ledger)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.transactions (
    id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id       UUID REFERENCES public.users(id) ON DELETE SET NULL,
    restaurant_id UUID REFERENCES public.restaurants(id) ON DELETE SET NULL,
    order_id      UUID REFERENCES public.orders(id) ON DELETE SET NULL,
    tx_type       TEXT NOT NULL,
    amount_usd    NUMERIC(10, 2) NOT NULL,
    direction     TEXT NOT NULL CHECK (direction IN ('credit', 'debit')),
    note          TEXT,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- ----------------------------------------------------------------------------
-- 12. PAYOUTS (Weekly Sunday Settlement Cycle)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.payouts (
    id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    recipient_type     TEXT NOT NULL CHECK (recipient_type IN ('restaurant', 'courier')),
    restaurant_id      UUID REFERENCES public.restaurants(id) ON DELETE SET NULL,
    courier_id         UUID REFERENCES public.couriers(id) ON DELETE SET NULL,
    period_start       DATE NOT NULL,
    period_end         DATE NOT NULL,
    gross_amount_usd   NUMERIC(12, 2) NOT NULL,
    commission_usd     NUMERIC(12, 2) NOT NULL DEFAULT 0,
    penalty_deduct_usd NUMERIC(12, 2) NOT NULL DEFAULT 0,
    net_amount_usd     NUMERIC(12, 2) NOT NULL,
    status             TEXT NOT NULL DEFAULT 'scheduled',
    scheduled_for      TIMESTAMPTZ NOT NULL,
    paid_at            TIMESTAMPTZ,
    created_at         TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- ----------------------------------------------------------------------------
-- 13. REFUNDS (Zero-Profit Rule: Max 100% of original paid amount)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.refunds (
    id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    order_id          UUID NOT NULL REFERENCES public.orders(id) ON DELETE RESTRICT,
    payment_id        UUID REFERENCES public.payments(id) ON DELETE SET NULL,
    amount_usd        NUMERIC(10, 2) NOT NULL CHECK (amount_usd >= 0),
    reason            TEXT NOT NULL,
    funded_by         TEXT NOT NULL DEFAULT 'escrow_hold',
    status            TEXT NOT NULL DEFAULT 'pending',
    approved_by_admin UUID REFERENCES public.users(id) ON DELETE SET NULL,
    created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- ----------------------------------------------------------------------------
-- 14. COMPLAINTS (Batch Consensus + Anti-Collusion + Appeal Workflow)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.complaints (
    id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    order_id          UUID NOT NULL REFERENCES public.orders(id) ON DELETE CASCADE,
    food_batch_id     UUID REFERENCES public.food_batches(id) ON DELETE SET NULL,
    reporter_user_id  UUID NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
    target_role       public.user_role NOT NULL,
    category          TEXT NOT NULL,
    description       TEXT NOT NULL,
    evidence_url      TEXT,
    reporter_ip_hash  TEXT,
    trust_weight_used NUMERIC(4, 2) NOT NULL DEFAULT 1.00,
    collusion_flag    BOOLEAN NOT NULL DEFAULT FALSE,
    cross_buyer_yes   INTEGER NOT NULL DEFAULT 0,
    cross_buyer_no    INTEGER NOT NULL DEFAULT 0,
    status            TEXT NOT NULL DEFAULT 'open',
    appeal_state      public.appeal_status NOT NULL DEFAULT 'none',
    appeal_note       TEXT,
    reviewed_by_admin UUID REFERENCES public.users(id) ON DELETE SET NULL,
    resolution_note   TEXT,
    created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    resolved_at       TIMESTAMPTZ
);

-- ----------------------------------------------------------------------------
-- 15. VOICE LOGS (Twilio ConversationRelay + Gemini Function Calling History)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.voice_logs (
    id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id      UUID REFERENCES public.users(id) ON DELETE SET NULL,
    call_sid     TEXT,
    session_id   TEXT,
    role         TEXT NOT NULL,
    direction    TEXT NOT NULL DEFAULT 'inbound',
    from_number  TEXT,
    to_number    TEXT,
    transcript   JSONB NOT NULL DEFAULT '[]'::jsonb,
    tool_calls   JSONB NOT NULL DEFAULT '[]'::jsonb,
    duration_sec INTEGER DEFAULT 0,
    outcome      TEXT,
    created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- ----------------------------------------------------------------------------
-- 16. AUDIT LOGS (Immutable Financial & Safety Event Journal)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.audit_logs (
    id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    actor_user_id UUID REFERENCES public.users(id) ON DELETE SET NULL,
    entity_type   TEXT NOT NULL,
    entity_id     TEXT NOT NULL,
    action        TEXT NOT NULL,
    payload       JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE OR REPLACE FUNCTION public.prevent_audit_log_mutation()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
    RAISE EXCEPTION 'audit_logs is immutable and cannot be modified or deleted';
END;
$$;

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
      AND t.tgname = 'trg_audit_immutable_update';

    IF v_match_count = 0 THEN
        CREATE TRIGGER trg_audit_immutable_update
            BEFORE UPDATE OR DELETE ON public.audit_logs
            FOR EACH ROW EXECUTE FUNCTION public.prevent_audit_log_mutation();
    ELSIF v_match_count > 1 THEN
        RAISE EXCEPTION
            'Trigger definition conflict: found % triggers named trg_audit_immutable_update; refusing automatic modification',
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
            v_table_name,
            v_func_name,
            v_tgtype,
            v_tgenabled,
            v_has_when,
            v_tgattr_txt,
            v_trigger_def
        FROM pg_trigger t
        JOIN pg_class c ON c.oid = t.tgrelid
        JOIN pg_namespace n ON n.oid = c.relnamespace
        JOIN pg_proc p ON p.oid = t.tgfoid
        JOIN pg_namespace pn ON pn.oid = p.pronamespace
        WHERE NOT t.tgisinternal
          AND t.tgname = 'trg_audit_immutable_update';

        -- Expected tgtype = 27: ROW (1) + BEFORE (2) + DELETE (8) + UPDATE (16)
        IF v_table_name IS DISTINCT FROM 'public.audit_logs'
           OR v_func_name IS DISTINCT FROM 'public.prevent_audit_log_mutation'
           OR v_tgtype IS DISTINCT FROM 27::smallint
           OR v_tgenabled = 'D'
           OR v_has_when
           OR v_tgattr_txt <> '' THEN
            RAISE EXCEPTION
                'Trigger definition mismatch for trg_audit_immutable_update (refusing automatic modification). Actual: table=%, function=%, tgtype=%, enabled=%, has_when=%, col_filter=%, def=% | Expected: table=public.audit_logs, function=public.prevent_audit_log_mutation, tgtype=27 (BEFORE UPDATE OR DELETE FOR EACH ROW), enabled<>D, no WHEN/column filter',
                v_table_name,
                v_func_name,
                v_tgtype,
                v_tgenabled,
                v_has_when,
                v_tgattr_txt,
                v_trigger_def;
        END IF;
    END IF;
END $$;

-- ----------------------------------------------------------------------------
-- PERFORMANCE INDEXES
-- ----------------------------------------------------------------------------
CREATE INDEX IF NOT EXISTS idx_users_auth_uid ON public.users(auth_user_id);
CREATE INDEX IF NOT EXISTS idx_restaurants_owner ON public.restaurants(owner_user_id);
CREATE INDEX IF NOT EXISTS idx_foods_restaurant ON public.foods(restaurant_id);
CREATE INDEX IF NOT EXISTS idx_food_batches_restaurant ON public.food_batches(restaurant_id);
CREATE INDEX IF NOT EXISTS idx_food_batches_active_exp ON public.food_batches(status, expires_at);
CREATE INDEX IF NOT EXISTS idx_delivery_batches_courier ON public.delivery_batches(courier_id);
CREATE INDEX IF NOT EXISTS idx_orders_status ON public.orders(status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_orders_student ON public.orders(student_id);
CREATE INDEX IF NOT EXISTS idx_orders_restaurant ON public.orders(restaurant_id);
CREATE INDEX IF NOT EXISTS idx_orders_courier ON public.orders(courier_id);
CREATE INDEX IF NOT EXISTS idx_order_items_order ON public.order_items(order_id);
CREATE INDEX IF NOT EXISTS idx_transactions_user ON public.transactions(user_id);
CREATE INDEX IF NOT EXISTS idx_payouts_restaurant ON public.payouts(restaurant_id);
CREATE INDEX IF NOT EXISTS idx_refunds_order ON public.refunds(order_id);
CREATE INDEX IF NOT EXISTS idx_complaints_batch ON public.complaints(food_batch_id, status);
CREATE INDEX IF NOT EXISTS idx_complaints_reporter ON public.complaints(reporter_user_id);
CREATE INDEX IF NOT EXISTS idx_voice_logs_created ON public.voice_logs(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_logs_entity ON public.audit_logs(entity_type, entity_id);
