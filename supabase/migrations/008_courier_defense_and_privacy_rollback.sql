-- ============================================================================
-- RECOVERY ARTIFACT ONLY — NEVER RUN AS A FORWARD MIGRATION.
-- Rollback for 008_courier_defense_and_privacy.sql.
-- Restores 007-level prevent_order_self_delivery() and table-level SELECT
-- on public.couriers without weakening any 001–007 security controls.
-- Zero data loss: no columns, rows, or constraints are dropped.
-- ============================================================================

-- 1. Restore 007 prevent_order_self_delivery() & revoked EXECUTE ACL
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

-- 2. Restore 007 table-level SELECT & UPDATE on public.couriers for authenticated
REVOKE ALL ON public.couriers FROM PUBLIC, anon;
REVOKE SELECT, INSERT, UPDATE, DELETE, TRUNCATE ON public.couriers FROM authenticated;
GRANT SELECT, UPDATE ON public.couriers TO authenticated;
