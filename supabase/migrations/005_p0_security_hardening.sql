-- ============================================================================
-- Migration 005: P0 Critical Security Hardening — Student Food AI
-- Non-destructive, idempotent. Preserves all existing rows and tables.
-- Wrapped by the Supabase migration runner transaction (no inner BEGIN/COMMIT).
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. USERS: Prevent self-privilege escalation (role, debt, suspension, trust)
-- ----------------------------------------------------------------------------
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
    );

-- Fail-closed trigger: even when auth.uid() is NULL, only trusted DB/server
-- roles may change privileged columns on public.users.
CREATE OR REPLACE FUNCTION public.protect_user_privileged_columns()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
    IF current_user NOT IN ('postgres', 'supabase_admin', 'service_role') THEN
        IF NEW.role IS DISTINCT FROM OLD.role
           OR NEW.is_active IS DISTINCT FROM OLD.is_active
           OR NEW.suspended_until IS DISTINCT FROM OLD.suspended_until
           OR NEW.unpaid_debt IS DISTINCT FROM OLD.unpaid_debt
           OR NEW.suspension_reason IS DISTINCT FROM OLD.suspension_reason
           OR NEW.trust_weight IS DISTINCT FROM OLD.trust_weight THEN
            RAISE EXCEPTION 'Forbidden: privileged user columns can only be modified by server role';
        END IF;
    END IF;
    NEW.updated_at := NOW();
    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_users_protect_privileged ON public.users;
CREATE TRIGGER trg_users_protect_privileged
    BEFORE UPDATE ON public.users
    FOR EACH ROW EXECUTE FUNCTION public.protect_user_privileged_columns();

-- ----------------------------------------------------------------------------
-- 2. ORDERS: Add cancellation, payment metadata & PIN brute-force lock columns
-- ----------------------------------------------------------------------------
ALTER TABLE public.orders
    ADD COLUMN IF NOT EXISTS cancel_deadline_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS cancelled_at       TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS payment_method     TEXT NOT NULL DEFAULT 'card_p2p',
    ADD COLUMN IF NOT EXISTS payment_ref        TEXT,
    ADD COLUMN IF NOT EXISTS pin_attempts       INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS pin_locked_until   TIMESTAMPTZ;

-- ----------------------------------------------------------------------------
-- 3. FOOD SAFETY: Separate dietary_tags (e.g. halal) from real allergens
--    Default allergens and dietary_tags are empty arrays so unverified items
--    are NEVER automatically marked as halal.
-- ----------------------------------------------------------------------------
ALTER TABLE public.foods
    ADD COLUMN IF NOT EXISTS dietary_tags TEXT[] NOT NULL DEFAULT '{}'::text[];
ALTER TABLE public.foods
    ALTER COLUMN allergens SET DEFAULT '{}'::text[];

ALTER TABLE public.food_batches
    ADD COLUMN IF NOT EXISTS dietary_tags TEXT[] NOT NULL DEFAULT '{}'::text[];
ALTER TABLE public.food_batches
    ALTER COLUMN allergens SET DEFAULT '{}'::text[];

-- Move ONLY explicitly previously tagged 'halal' entries (case/whitespace safe)
-- to dietary_tags and strip only 'halal' from allergens without touching non-halal rows.
UPDATE public.foods
SET dietary_tags = ARRAY(
        SELECT DISTINCT t FROM unnest(dietary_tags || ARRAY['halal']) AS t ORDER BY t
    ),
    allergens = COALESCE(
        ARRAY(SELECT a FROM unnest(allergens) AS a WHERE lower(btrim(a)) <> 'halal'),
        '{}'::text[]
    )
WHERE EXISTS (SELECT 1 FROM unnest(allergens) AS a WHERE lower(btrim(a)) = 'halal');

UPDATE public.food_batches
SET dietary_tags = ARRAY(
        SELECT DISTINCT t FROM unnest(dietary_tags || ARRAY['halal']) AS t ORDER BY t
    ),
    allergens = COALESCE(
        ARRAY(SELECT a FROM unnest(allergens) AS a WHERE lower(btrim(a)) <> 'halal'),
        '{}'::text[]
    )
WHERE EXISTS (SELECT 1 FROM unnest(allergens) AS a WHERE lower(btrim(a)) = 'halal');

-- ----------------------------------------------------------------------------
-- 4. DELIVERY PIN CONFIDENTIALITY: Hide delivery_pin from anon & direct SELECT
--    Couriers, restaurants, and anonymous callers can never read delivery_pin.
-- ----------------------------------------------------------------------------
REVOKE ALL ON public.orders FROM anon;
REVOKE SELECT ON public.orders FROM authenticated;
GRANT SELECT (
    id, order_code, student_id, restaurant_id, delivery_batch_id, courier_id,
    fulfillment_mode, bring_own_container, food_subtotal_usd, eco_discount_usd,
    delivery_fee_usd, total_paid_usd, pickup_qr_code, status, escrow_state,
    picked_up_at, delivered_at, pin_issue_flagged, source_channel, created_at,
    cancel_deadline_at, cancelled_at, payment_method, payment_ref, pin_attempts, pin_locked_until
) ON public.orders TO authenticated;

-- Safe RPC: only the active owning student can retrieve their own order's PIN
-- during active pre-delivery statuses, while unlocked, and within 24 hours.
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
      AND o.status IN ('reserved', 'batched_for_courier', 'courier_assigned', 'picked_up')
      AND (o.pin_locked_until IS NULL OR o.pin_locked_until <= NOW())
      AND o.created_at >= NOW() - INTERVAL '24 hours';

    RETURN v_pin;
END;
$$;

REVOKE ALL ON FUNCTION public.get_my_order_pin(UUID) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.get_my_order_pin(UUID) TO authenticated;
