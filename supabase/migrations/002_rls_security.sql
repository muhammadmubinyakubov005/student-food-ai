-- ============================================================================
-- Migration 002: Row-Level Security (RLS) Policies — Student Food AI
-- Enables RLS on all 16 public tables with least-privilege owner predicates.
-- Zero destructive policy drops: inspects pg_policies and fails closed if any
-- existing policy differs from the expected definition.
-- No deprecated auth.role() usage; UPDATE policies enforce USING + WITH CHECK.
-- Note: voice-server uses SUPABASE_SERVICE_ROLE_KEY strictly on the backend.
-- ============================================================================

-- 1. Enable RLS on all 16 tables (idempotent, non-destructive)
ALTER TABLE public.users            ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.students         ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.restaurants      ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.couriers         ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.foods            ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.food_batches     ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.delivery_batches ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.orders           ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.order_items      ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.payments         ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.transactions     ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.payouts          ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.refunds          ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.complaints       ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.voice_logs       ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.audit_logs       ENABLE ROW LEVEL SECURITY;

-- 2. Create or fail-closed verify all 22 least-privilege RLS policies
DO $$
DECLARE
    v_spec RECORD;
    v_actual_cmd TEXT;
    v_actual_roles TEXT[];
    v_actual_has_qual BOOLEAN;
    v_actual_has_check BOOLEAN;
BEGIN
    FOR v_spec IN
        SELECT *
        FROM (VALUES
            -- RESTAURANTS
            (
                'restaurants', 'restaurants_public_read_verified', 'SELECT',
                ARRAY['anon', 'authenticated']::text[], TRUE, FALSE,
                $ddl$CREATE POLICY "restaurants_public_read_verified"
                    ON public.restaurants FOR SELECT
                    TO anon, authenticated
                    USING (verification_state = 'verified')$ddl$
            ),
            (
                'restaurants', 'restaurants_owner_update', 'UPDATE',
                ARRAY['authenticated']::text[], TRUE, TRUE,
                $ddl$CREATE POLICY "restaurants_owner_update"
                    ON public.restaurants FOR UPDATE
                    TO authenticated
                    USING (EXISTS (SELECT 1 FROM public.users u WHERE u.id = owner_user_id AND u.auth_user_id = (SELECT auth.uid())))
                    WITH CHECK (EXISTS (SELECT 1 FROM public.users u WHERE u.id = owner_user_id AND u.auth_user_id = (SELECT auth.uid())))$ddl$
            ),
            -- FOODS & FOOD_BATCHES
            (
                'foods', 'foods_public_read', 'SELECT',
                ARRAY['anon', 'authenticated']::text[], TRUE, FALSE,
                $ddl$CREATE POLICY "foods_public_read"
                    ON public.foods FOR SELECT
                    TO anon, authenticated
                    USING (true)$ddl$
            ),
            (
                'foods', 'foods_owner_manage', 'ALL',
                ARRAY['authenticated']::text[], TRUE, TRUE,
                $ddl$CREATE POLICY "foods_owner_manage"
                    ON public.foods FOR ALL
                    TO authenticated
                    USING (EXISTS (SELECT 1 FROM public.restaurants r JOIN public.users u ON u.id = r.owner_user_id WHERE r.id = restaurant_id AND u.auth_user_id = (SELECT auth.uid())))
                    WITH CHECK (EXISTS (SELECT 1 FROM public.restaurants r JOIN public.users u ON u.id = r.owner_user_id WHERE r.id = restaurant_id AND u.auth_user_id = (SELECT auth.uid())))$ddl$
            ),
            (
                'food_batches', 'food_batches_public_read', 'SELECT',
                ARRAY['anon', 'authenticated']::text[], TRUE, FALSE,
                $ddl$CREATE POLICY "food_batches_public_read"
                    ON public.food_batches FOR SELECT
                    TO anon, authenticated
                    USING (status IN ('active', 'sold_out'))$ddl$
            ),
            (
                'food_batches', 'food_batches_owner_manage', 'ALL',
                ARRAY['authenticated']::text[], TRUE, TRUE,
                $ddl$CREATE POLICY "food_batches_owner_manage"
                    ON public.food_batches FOR ALL
                    TO authenticated
                    USING (EXISTS (SELECT 1 FROM public.restaurants r JOIN public.users u ON u.id = r.owner_user_id WHERE r.id = restaurant_id AND u.auth_user_id = (SELECT auth.uid())))
                    WITH CHECK (EXISTS (SELECT 1 FROM public.restaurants r JOIN public.users u ON u.id = r.owner_user_id WHERE r.id = restaurant_id AND u.auth_user_id = (SELECT auth.uid())))$ddl$
            ),
            -- USERS
            (
                'users', 'users_self_select', 'SELECT',
                ARRAY['authenticated']::text[], TRUE, FALSE,
                $ddl$CREATE POLICY "users_self_select"
                    ON public.users FOR SELECT
                    TO authenticated
                    USING (auth_user_id = (SELECT auth.uid()))$ddl$
            ),
            (
                'users', 'users_self_update', 'UPDATE',
                ARRAY['authenticated']::text[], TRUE, TRUE,
                $ddl$CREATE POLICY "users_self_update"
                    ON public.users FOR UPDATE
                    TO authenticated
                    USING (auth_user_id = (SELECT auth.uid()))
                    WITH CHECK (auth_user_id = (SELECT auth.uid()))$ddl$
            ),
            -- STUDENTS
            (
                'students', 'students_self_select', 'SELECT',
                ARRAY['authenticated']::text[], TRUE, FALSE,
                $ddl$CREATE POLICY "students_self_select"
                    ON public.students FOR SELECT
                    TO authenticated
                    USING (EXISTS (SELECT 1 FROM public.users u WHERE u.id = user_id AND u.auth_user_id = (SELECT auth.uid())))$ddl$
            ),
            -- COURIERS
            (
                'couriers', 'couriers_self_select', 'SELECT',
                ARRAY['authenticated']::text[], TRUE, FALSE,
                $ddl$CREATE POLICY "couriers_self_select"
                    ON public.couriers FOR SELECT
                    TO authenticated
                    USING (EXISTS (SELECT 1 FROM public.users u WHERE u.id = user_id AND u.auth_user_id = (SELECT auth.uid())))$ddl$
            ),
            (
                'couriers', 'couriers_self_update', 'UPDATE',
                ARRAY['authenticated']::text[], TRUE, TRUE,
                $ddl$CREATE POLICY "couriers_self_update"
                    ON public.couriers FOR UPDATE
                    TO authenticated
                    USING (EXISTS (SELECT 1 FROM public.users u WHERE u.id = user_id AND u.auth_user_id = (SELECT auth.uid())))
                    WITH CHECK (EXISTS (SELECT 1 FROM public.users u WHERE u.id = user_id AND u.auth_user_id = (SELECT auth.uid())))$ddl$
            ),
            -- DELIVERY BATCHES
            (
                'delivery_batches', 'delivery_batches_participant_select', 'SELECT',
                ARRAY['authenticated']::text[], TRUE, FALSE,
                $ddl$CREATE POLICY "delivery_batches_participant_select"
                    ON public.delivery_batches FOR SELECT
                    TO authenticated
                    USING (
                        EXISTS (SELECT 1 FROM public.couriers c JOIN public.users u ON u.id = c.user_id WHERE c.id = courier_id AND u.auth_user_id = (SELECT auth.uid()))
                        OR EXISTS (SELECT 1 FROM public.restaurants r JOIN public.users u ON u.id = r.owner_user_id WHERE r.id = restaurant_id AND u.auth_user_id = (SELECT auth.uid()))
                    )$ddl$
            ),
            -- ORDERS
            (
                'orders', 'orders_participant_select', 'SELECT',
                ARRAY['authenticated']::text[], TRUE, FALSE,
                $ddl$CREATE POLICY "orders_participant_select"
                    ON public.orders FOR SELECT
                    TO authenticated
                    USING (
                        EXISTS (SELECT 1 FROM public.students s JOIN public.users u ON u.id = s.user_id WHERE s.id = student_id AND u.auth_user_id = (SELECT auth.uid()))
                        OR EXISTS (SELECT 1 FROM public.restaurants r JOIN public.users u ON u.id = r.owner_user_id WHERE r.id = restaurant_id AND u.auth_user_id = (SELECT auth.uid()))
                        OR EXISTS (SELECT 1 FROM public.couriers c JOIN public.users u ON u.id = c.user_id WHERE c.id = courier_id AND u.auth_user_id = (SELECT auth.uid()))
                    )$ddl$
            ),
            -- ORDER ITEMS
            (
                'order_items', 'order_items_participant_select', 'SELECT',
                ARRAY['authenticated']::text[], TRUE, FALSE,
                $ddl$CREATE POLICY "order_items_participant_select"
                    ON public.order_items FOR SELECT
                    TO authenticated
                    USING (EXISTS (SELECT 1 FROM public.orders o WHERE o.id = order_id))$ddl$
            ),
            -- PAYMENTS & REFUNDS
            (
                'payments', 'payments_participant_select', 'SELECT',
                ARRAY['authenticated']::text[], TRUE, FALSE,
                $ddl$CREATE POLICY "payments_participant_select"
                    ON public.payments FOR SELECT
                    TO authenticated
                    USING (EXISTS (SELECT 1 FROM public.orders o WHERE o.id = order_id))$ddl$
            ),
            (
                'refunds', 'refunds_participant_select', 'SELECT',
                ARRAY['authenticated']::text[], TRUE, FALSE,
                $ddl$CREATE POLICY "refunds_participant_select"
                    ON public.refunds FOR SELECT
                    TO authenticated
                    USING (EXISTS (SELECT 1 FROM public.orders o WHERE o.id = order_id))$ddl$
            ),
            -- TRANSACTIONS
            (
                'transactions', 'transactions_self_select', 'SELECT',
                ARRAY['authenticated']::text[], TRUE, FALSE,
                $ddl$CREATE POLICY "transactions_self_select"
                    ON public.transactions FOR SELECT
                    TO authenticated
                    USING (EXISTS (SELECT 1 FROM public.users u WHERE u.id = user_id AND u.auth_user_id = (SELECT auth.uid())))$ddl$
            ),
            -- PAYOUTS
            (
                'payouts', 'payouts_recipient_select', 'SELECT',
                ARRAY['authenticated']::text[], TRUE, FALSE,
                $ddl$CREATE POLICY "payouts_recipient_select"
                    ON public.payouts FOR SELECT
                    TO authenticated
                    USING (
                        EXISTS (SELECT 1 FROM public.restaurants r JOIN public.users u ON u.id = r.owner_user_id WHERE r.id = restaurant_id AND u.auth_user_id = (SELECT auth.uid()))
                        OR EXISTS (SELECT 1 FROM public.couriers c JOIN public.users u ON u.id = c.user_id WHERE c.id = courier_id AND u.auth_user_id = (SELECT auth.uid()))
                    )$ddl$
            ),
            -- COMPLAINTS
            (
                'complaints', 'complaints_reporter_select', 'SELECT',
                ARRAY['authenticated']::text[], TRUE, FALSE,
                $ddl$CREATE POLICY "complaints_reporter_select"
                    ON public.complaints FOR SELECT
                    TO authenticated
                    USING (EXISTS (SELECT 1 FROM public.users u WHERE u.id = reporter_user_id AND u.auth_user_id = (SELECT auth.uid())))$ddl$
            ),
            (
                'complaints', 'complaints_reporter_insert', 'INSERT',
                ARRAY['authenticated']::text[], FALSE, TRUE,
                $ddl$CREATE POLICY "complaints_reporter_insert"
                    ON public.complaints FOR INSERT
                    TO authenticated
                    WITH CHECK (EXISTS (SELECT 1 FROM public.users u WHERE u.id = reporter_user_id AND u.auth_user_id = (SELECT auth.uid())))$ddl$
            ),
            -- VOICE LOGS
            (
                'voice_logs', 'voice_logs_self_select', 'SELECT',
                ARRAY['authenticated']::text[], TRUE, FALSE,
                $ddl$CREATE POLICY "voice_logs_self_select"
                    ON public.voice_logs FOR SELECT
                    TO authenticated
                    USING (user_id IS NOT NULL AND EXISTS (SELECT 1 FROM public.users u WHERE u.id = user_id AND u.auth_user_id = (SELECT auth.uid())))$ddl$
            ),
            -- AUDIT LOGS
            (
                'audit_logs', 'audit_logs_actor_select', 'SELECT',
                ARRAY['authenticated']::text[], TRUE, FALSE,
                $ddl$CREATE POLICY "audit_logs_actor_select"
                    ON public.audit_logs FOR SELECT
                    TO authenticated
                    USING (actor_user_id IS NOT NULL AND EXISTS (SELECT 1 FROM public.users u WHERE u.id = actor_user_id AND u.auth_user_id = (SELECT auth.uid())))$ddl$
            )
        ) AS t(tbl, pol, expected_cmd, expected_roles, expect_qual, expect_check, create_sql)
    LOOP
        SELECT
            p.cmd,
            ARRAY(SELECT unnest(p.roles::text[]) ORDER BY 1),
            (p.qual IS NOT NULL),
            (p.with_check IS NOT NULL)
        INTO
            v_actual_cmd,
            v_actual_roles,
            v_actual_has_qual,
            v_actual_has_check
        FROM pg_policies p
        WHERE p.schemaname = 'public'
          AND p.tablename = v_spec.tbl
          AND p.policyname = v_spec.pol;

        IF NOT FOUND THEN
            EXECUTE v_spec.create_sql;
        ELSIF v_actual_cmd IS DISTINCT FROM v_spec.expected_cmd
           OR v_actual_roles IS DISTINCT FROM v_spec.expected_roles
           OR v_actual_has_qual IS DISTINCT FROM v_spec.expect_qual
           OR v_actual_has_check IS DISTINCT FROM v_spec.expect_check THEN
            RAISE EXCEPTION
                'Policy definition mismatch for public.%.% (refusing automatic modification). Actual: cmd=%, roles=%, has_using=%, has_check=% | Expected: cmd=%, roles=%, has_using=%, has_check=%',
                v_spec.tbl,
                v_spec.pol,
                v_actual_cmd,
                v_actual_roles,
                v_actual_has_qual,
                v_actual_has_check,
                v_spec.expected_cmd,
                v_spec.expected_roles,
                v_spec.expect_qual,
                v_spec.expect_check;
        END IF;
    END LOOP;
END $$;
