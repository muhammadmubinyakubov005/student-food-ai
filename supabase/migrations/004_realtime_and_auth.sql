-- ============================================================================
-- Migration 004: Supabase Realtime & Authenticated Onboarding Insert Policies
-- Enables live broadcast ONLY on public.food_batches.
-- SECURITY: public.orders is intentionally EXCLUDED from supabase_realtime so
-- secret delivery_pin values can never leak via Realtime WAL broadcasts.
-- ============================================================================

DO $$ BEGIN
    ALTER PUBLICATION supabase_realtime ADD TABLE public.food_batches;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DROP POLICY IF EXISTS "users_self_insert" ON public.users;
CREATE POLICY "users_self_insert" ON public.users FOR INSERT TO authenticated
    WITH CHECK (auth_user_id = (SELECT auth.uid()));

DROP POLICY IF EXISTS "students_self_insert" ON public.students;
CREATE POLICY "students_self_insert" ON public.students FOR INSERT TO authenticated
    WITH CHECK (
        EXISTS (
            SELECT 1 FROM public.users u
            WHERE u.id = user_id AND u.auth_user_id = (SELECT auth.uid())
        )
    );

DROP POLICY IF EXISTS "orders_student_insert" ON public.orders;
CREATE POLICY "orders_student_insert" ON public.orders FOR INSERT TO authenticated
    WITH CHECK (
        EXISTS (
            SELECT 1 FROM public.students s
            JOIN public.users u ON u.id = s.user_id
            WHERE s.id = student_id AND u.auth_user_id = (SELECT auth.uid())
        )
    );

DROP POLICY IF EXISTS "order_items_student_insert" ON public.order_items;
CREATE POLICY "order_items_student_insert" ON public.order_items FOR INSERT TO authenticated
    WITH CHECK (
        EXISTS (
            SELECT 1 FROM public.orders o
            JOIN public.students s ON s.id = o.student_id
            JOIN public.users u ON u.id = s.user_id
            WHERE o.id = order_id AND u.auth_user_id = (SELECT auth.uid())
        )
    );
