-- ============================================================================
-- Migration 004: Supabase Realtime, Hardened Onboarding & Least-Privilege ACL
-- - Enrolls ONLY public.food_batches in supabase_realtime (fail-closed check).
-- - Never exposes public.orders (or delivery_pin) via Realtime WAL broadcasts.
-- - No legacy direct-insert policies for orders/order_items (server-only).
-- - No destructive policy drops; inspects pg_policies and fails closed on drift.
-- - No SECURITY DEFINER functions; zero inner BEGIN/COMMIT statements.
-- - Replaces Supabase default ALL table grants with least-privilege ACLs.
-- ============================================================================

-- 1. Fail-closed verification & idempotent enrollment for supabase_realtime
DO $$
DECLARE
    v_pub_exists   BOOLEAN;
    v_all_tables   BOOLEAN;
    v_bad_tables   TEXT;
    v_has_batches  BOOLEAN;
    v_actual_cmd   TEXT;
    v_actual_roles TEXT[];
    v_actual_qual  TEXT;
    v_actual_check TEXT;
BEGIN
    SELECT TRUE, p.puballtables
    INTO v_pub_exists, v_all_tables
    FROM pg_publication p
    WHERE p.pubname = 'supabase_realtime';

    IF NOT COALESCE(v_pub_exists, FALSE) THEN
        RAISE EXCEPTION 'Publication supabase_realtime does not exist';
    END IF;

    IF v_all_tables THEN
        RAISE EXCEPTION 'Unsafe publication: supabase_realtime has FOR ALL TABLES enabled (refusing to expose orders/PINs)';
    END IF;

    SELECT string_agg(schemaname || '.' || tablename, ', ' ORDER BY schemaname, tablename)
    INTO v_bad_tables
    FROM pg_publication_tables
    WHERE pubname = 'supabase_realtime'
      AND (schemaname <> 'public' OR tablename <> 'food_batches');

    IF v_bad_tables IS NOT NULL THEN
        RAISE EXCEPTION 'Unsafe publication state: unexpected tables (%) in supabase_realtime; refusing automatic modification', v_bad_tables;
    END IF;

    SELECT EXISTS (
        SELECT 1
        FROM pg_publication_tables
        WHERE pubname = 'supabase_realtime'
          AND schemaname = 'public'
          AND tablename = 'food_batches'
    )
    INTO v_has_batches;

    IF NOT v_has_batches THEN
        ALTER PUBLICATION supabase_realtime ADD TABLE public.food_batches;
    END IF;

    -- 2. Refuse unsafe legacy direct-insert policies on server-owned order tables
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

    -- 3. Create or fail-closed verify hardened onboarding INSERT policies
    SELECT
        p.cmd,
        ARRAY(SELECT unnest(p.roles::text[]) ORDER BY 1),
        p.qual,
        p.with_check
    INTO
        v_actual_cmd,
        v_actual_roles,
        v_actual_qual,
        v_actual_check
    FROM pg_policies p
    WHERE p.schemaname = 'public'
      AND p.tablename = 'users'
      AND p.policyname = 'users_self_insert';

    IF NOT FOUND THEN
        CREATE POLICY "users_self_insert"
            ON public.users FOR INSERT
            TO authenticated
            WITH CHECK (
                auth_user_id = (SELECT auth.uid())
                AND role IN ('student', 'restaurant', 'courier')
                AND is_active = TRUE
                AND unpaid_debt = 0
                AND suspended_until IS NULL
                AND suspension_reason IS NULL
                AND trust_weight = 1.00
            );
    ELSIF v_actual_cmd IS DISTINCT FROM 'INSERT'
       OR v_actual_roles IS DISTINCT FROM ARRAY['authenticated']::text[]
       OR v_actual_qual IS NOT NULL
       OR v_actual_check IS NULL
       OR v_actual_check NOT ILIKE '%auth.uid%'
       OR v_actual_check NOT ILIKE '%student%'
       OR v_actual_check NOT ILIKE '%is_active%'
       OR v_actual_check NOT ILIKE '%unpaid_debt%'
       OR v_actual_check NOT ILIKE '%suspended_until%'
       OR v_actual_check NOT ILIKE '%trust_weight%' THEN
        RAISE EXCEPTION 'Policy definition mismatch for public.users.users_self_insert (refusing automatic modification). Actual: cmd=%, roles=%, with_check=%',
            v_actual_cmd, v_actual_roles, v_actual_check;
    END IF;

    SELECT
        p.cmd,
        ARRAY(SELECT unnest(p.roles::text[]) ORDER BY 1),
        p.qual,
        p.with_check
    INTO
        v_actual_cmd,
        v_actual_roles,
        v_actual_qual,
        v_actual_check
    FROM pg_policies p
    WHERE p.schemaname = 'public'
      AND p.tablename = 'students'
      AND p.policyname = 'students_self_insert';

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
            );
    ELSIF v_actual_cmd IS DISTINCT FROM 'INSERT'
       OR v_actual_roles IS DISTINCT FROM ARRAY['authenticated']::text[]
       OR v_actual_qual IS NOT NULL
       OR v_actual_check IS NULL
       OR v_actual_check NOT ILIKE '%auth.uid%'
       OR v_actual_check NOT ILIKE '%pending%'
       OR v_actual_check NOT ILIKE '%daily_order_limit%'
       OR v_actual_check NOT ILIKE '%zero_waste_points%'
       OR v_actual_check NOT ILIKE '%total_saved_usd%'
       OR v_actual_check NOT ILIKE '%meals_rescued%' THEN
        RAISE EXCEPTION 'Policy definition mismatch for public.students.students_self_insert (refusing automatic modification). Actual: cmd=%, roles=%, with_check=%',
            v_actual_cmd, v_actual_roles, v_actual_check;
    END IF;
END $$;

-- 4. Least-privilege table ACLs (closes Supabase default ALL/TRUNCATE/MAINTAIN grants)
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM anon;
GRANT SELECT ON public.restaurants, public.foods, public.food_batches TO anon;

REVOKE ALL ON ALL TABLES IN SCHEMA public FROM authenticated;
GRANT SELECT, INSERT, UPDATE ON public.users, public.students TO authenticated;
GRANT SELECT, UPDATE ON public.restaurants, public.couriers TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.foods, public.food_batches TO authenticated;
GRANT SELECT, INSERT ON public.complaints TO authenticated;
GRANT SELECT ON
    public.orders, public.order_items, public.payments, public.transactions,
    public.payouts, public.refunds, public.delivery_batches, public.voice_logs,
    public.audit_logs, public.v_user_access_status
TO authenticated;
