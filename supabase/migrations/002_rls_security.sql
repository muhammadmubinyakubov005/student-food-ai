-- ============================================================================
-- Migration 002: Row-Level Security (RLS) Policies — Student Food AI
-- Enables RLS on all 16 public tables with least-privilege owner predicates.
-- No deprecated auth.role() usage; UPDATE policies enforce USING + WITH CHECK.
-- Note: voice-server uses SUPABASE_SERVICE_ROLE_KEY strictly on the backend.
-- ============================================================================

-- 1. Enable RLS on all 16 tables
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

-- 2. RESTAURANTS (public read for verified partners; owner write)
DROP POLICY IF EXISTS "restaurants_public_read_verified" ON public.restaurants;
CREATE POLICY "restaurants_public_read_verified"
    ON public.restaurants FOR SELECT
    TO anon, authenticated
    USING (verification_state = 'verified');

DROP POLICY IF EXISTS "restaurants_owner_update" ON public.restaurants;
CREATE POLICY "restaurants_owner_update"
    ON public.restaurants FOR UPDATE
    TO authenticated
    USING (
        EXISTS (
            SELECT 1 FROM public.users u
            WHERE u.id = owner_user_id AND u.auth_user_id = (SELECT auth.uid())
        )
    )
    WITH CHECK (
        EXISTS (
            SELECT 1 FROM public.users u
            WHERE u.id = owner_user_id AND u.auth_user_id = (SELECT auth.uid())
        )
    );

-- 3. FOODS & FOOD_BATCHES (public read; owning restaurant manages)
DROP POLICY IF EXISTS "foods_public_read" ON public.foods;
CREATE POLICY "foods_public_read"
    ON public.foods FOR SELECT
    TO anon, authenticated
    USING (true);

DROP POLICY IF EXISTS "foods_owner_manage" ON public.foods;
CREATE POLICY "foods_owner_manage"
    ON public.foods FOR ALL
    TO authenticated
    USING (
        EXISTS (
            SELECT 1 FROM public.restaurants r
            JOIN public.users u ON u.id = r.owner_user_id
            WHERE r.id = restaurant_id AND u.auth_user_id = (SELECT auth.uid())
        )
    )
    WITH CHECK (
        EXISTS (
            SELECT 1 FROM public.restaurants r
            JOIN public.users u ON u.id = r.owner_user_id
            WHERE r.id = restaurant_id AND u.auth_user_id = (SELECT auth.uid())
        )
    );

DROP POLICY IF EXISTS "food_batches_public_read" ON public.food_batches;
CREATE POLICY "food_batches_public_read"
    ON public.food_batches FOR SELECT
    TO anon, authenticated
    USING (status IN ('active', 'sold_out'));

DROP POLICY IF EXISTS "food_batches_owner_manage" ON public.food_batches;
CREATE POLICY "food_batches_owner_manage"
    ON public.food_batches FOR ALL
    TO authenticated
    USING (
        EXISTS (
            SELECT 1 FROM public.restaurants r
            JOIN public.users u ON u.id = r.owner_user_id
            WHERE r.id = restaurant_id AND u.auth_user_id = (SELECT auth.uid())
        )
    )
    WITH CHECK (
        EXISTS (
            SELECT 1 FROM public.restaurants r
            JOIN public.users u ON u.id = r.owner_user_id
            WHERE r.id = restaurant_id AND u.auth_user_id = (SELECT auth.uid())
        )
    );

-- 4. USERS (own profile only)
DROP POLICY IF EXISTS "users_self_select" ON public.users;
CREATE POLICY "users_self_select"
    ON public.users FOR SELECT
    TO authenticated
    USING (auth_user_id = (SELECT auth.uid()));

DROP POLICY IF EXISTS "users_self_update" ON public.users;
CREATE POLICY "users_self_update"
    ON public.users FOR UPDATE
    TO authenticated
    USING (auth_user_id = (SELECT auth.uid()))
    WITH CHECK (auth_user_id = (SELECT auth.uid()));

-- 5. STUDENTS (own student record only)
DROP POLICY IF EXISTS "students_self_select" ON public.students;
CREATE POLICY "students_self_select"
    ON public.students FOR SELECT
    TO authenticated
    USING (
        EXISTS (
            SELECT 1 FROM public.users u
            WHERE u.id = user_id AND u.auth_user_id = (SELECT auth.uid())
        )
    );

-- 6. COURIERS (own courier record only)
DROP POLICY IF EXISTS "couriers_self_select" ON public.couriers;
CREATE POLICY "couriers_self_select"
    ON public.couriers FOR SELECT
    TO authenticated
    USING (
        EXISTS (
            SELECT 1 FROM public.users u
            WHERE u.id = user_id AND u.auth_user_id = (SELECT auth.uid())
        )
    );

DROP POLICY IF EXISTS "couriers_self_update" ON public.couriers;
CREATE POLICY "couriers_self_update"
    ON public.couriers FOR UPDATE
    TO authenticated
    USING (
        EXISTS (
            SELECT 1 FROM public.users u
            WHERE u.id = user_id AND u.auth_user_id = (SELECT auth.uid())
        )
    )
    WITH CHECK (
        EXISTS (
            SELECT 1 FROM public.users u
            WHERE u.id = user_id AND u.auth_user_id = (SELECT auth.uid())
        )
    );

-- 7. DELIVERY BATCHES (assigned courier or owning restaurant)
DROP POLICY IF EXISTS "delivery_batches_participant_select" ON public.delivery_batches;
CREATE POLICY "delivery_batches_participant_select"
    ON public.delivery_batches FOR SELECT
    TO authenticated
    USING (
        EXISTS (
            SELECT 1 FROM public.couriers c
            JOIN public.users u ON u.id = c.user_id
            WHERE c.id = courier_id AND u.auth_user_id = (SELECT auth.uid())
        )
        OR EXISTS (
            SELECT 1 FROM public.restaurants r
            JOIN public.users u ON u.id = r.owner_user_id
            WHERE r.id = restaurant_id AND u.auth_user_id = (SELECT auth.uid())
        )
    );

-- 8. ORDERS (visible to student buyer, owning restaurant, or assigned courier)
DROP POLICY IF EXISTS "orders_participant_select" ON public.orders;
CREATE POLICY "orders_participant_select"
    ON public.orders FOR SELECT
    TO authenticated
    USING (
        EXISTS (
            SELECT 1 FROM public.students s
            JOIN public.users u ON u.id = s.user_id
            WHERE s.id = student_id AND u.auth_user_id = (SELECT auth.uid())
        )
        OR EXISTS (
            SELECT 1 FROM public.restaurants r
            JOIN public.users u ON u.id = r.owner_user_id
            WHERE r.id = restaurant_id AND u.auth_user_id = (SELECT auth.uid())
        )
        OR EXISTS (
            SELECT 1 FROM public.couriers c
            JOIN public.users u ON u.id = c.user_id
            WHERE c.id = courier_id AND u.auth_user_id = (SELECT auth.uid())
        )
    );

-- 9. ORDER ITEMS (inherits order participant visibility)
DROP POLICY IF EXISTS "order_items_participant_select" ON public.order_items;
CREATE POLICY "order_items_participant_select"
    ON public.order_items FOR SELECT
    TO authenticated
    USING (
        EXISTS (
            SELECT 1 FROM public.orders o
            WHERE o.id = order_id
        )
    );

-- 10. PAYMENTS & REFUNDS (visible only to order participants)
DROP POLICY IF EXISTS "payments_participant_select" ON public.payments;
CREATE POLICY "payments_participant_select"
    ON public.payments FOR SELECT
    TO authenticated
    USING (EXISTS (SELECT 1 FROM public.orders o WHERE o.id = order_id));

DROP POLICY IF EXISTS "refunds_participant_select" ON public.refunds;
CREATE POLICY "refunds_participant_select"
    ON public.refunds FOR SELECT
    TO authenticated
    USING (EXISTS (SELECT 1 FROM public.orders o WHERE o.id = order_id));

-- 11. TRANSACTIONS (own ledger rows only)
DROP POLICY IF EXISTS "transactions_self_select" ON public.transactions;
CREATE POLICY "transactions_self_select"
    ON public.transactions FOR SELECT
    TO authenticated
    USING (
        EXISTS (
            SELECT 1 FROM public.users u
            WHERE u.id = user_id AND u.auth_user_id = (SELECT auth.uid())
        )
    );

-- 12. PAYOUTS (own restaurant or courier payouts)
DROP POLICY IF EXISTS "payouts_recipient_select" ON public.payouts;
CREATE POLICY "payouts_recipient_select"
    ON public.payouts FOR SELECT
    TO authenticated
    USING (
        EXISTS (
            SELECT 1 FROM public.restaurants r
            JOIN public.users u ON u.id = r.owner_user_id
            WHERE r.id = restaurant_id AND u.auth_user_id = (SELECT auth.uid())
        )
        OR EXISTS (
            SELECT 1 FROM public.couriers c
            JOIN public.users u ON u.id = c.user_id
            WHERE c.id = courier_id AND u.auth_user_id = (SELECT auth.uid())
        )
    );

-- 13. COMPLAINTS (reporter can view/submit own complaints)
DROP POLICY IF EXISTS "complaints_reporter_select" ON public.complaints;
CREATE POLICY "complaints_reporter_select"
    ON public.complaints FOR SELECT
    TO authenticated
    USING (
        EXISTS (
            SELECT 1 FROM public.users u
            WHERE u.id = reporter_user_id AND u.auth_user_id = (SELECT auth.uid())
        )
    );

DROP POLICY IF EXISTS "complaints_reporter_insert" ON public.complaints;
CREATE POLICY "complaints_reporter_insert"
    ON public.complaints FOR INSERT
    TO authenticated
    WITH CHECK (
        EXISTS (
            SELECT 1 FROM public.users u
            WHERE u.id = reporter_user_id AND u.auth_user_id = (SELECT auth.uid())
        )
    );

-- 14. VOICE LOGS (own voice logs only)
DROP POLICY IF EXISTS "voice_logs_self_select" ON public.voice_logs;
CREATE POLICY "voice_logs_self_select"
    ON public.voice_logs FOR SELECT
    TO authenticated
    USING (
        user_id IS NOT NULL AND EXISTS (
            SELECT 1 FROM public.users u
            WHERE u.id = user_id AND u.auth_user_id = (SELECT auth.uid())
        )
    );

-- 15. AUDIT LOGS (read own acted entries only; backend service_role inserts)
DROP POLICY IF EXISTS "audit_logs_actor_select" ON public.audit_logs;
CREATE POLICY "audit_logs_actor_select"
    ON public.audit_logs FOR SELECT
    TO authenticated
    USING (
        actor_user_id IS NOT NULL AND EXISTS (
            SELECT 1 FROM public.users u
            WHERE u.id = actor_user_id AND u.auth_user_id = (SELECT auth.uid())
        )
    );
