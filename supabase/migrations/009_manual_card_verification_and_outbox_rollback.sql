-- ============================================================================
-- RECOVERY ARTIFACT ONLY — NEVER RUN AS A FORWARD MIGRATION.
-- Rollback for 009_manual_card_verification_and_outbox.sql.
-- WARNING: Dropping public.notification_outbox permanently discards any unsent
-- outbox notification rows. Preserves orders/payments columns and business rows
-- for zero application-data loss. Execute only with explicit human approval.
-- ============================================================================

DROP INDEX IF EXISTS public.idx_notification_outbox_stale_lease;
DROP INDEX IF EXISTS public.idx_notification_outbox_claim;
DROP TABLE IF EXISTS public.notification_outbox;

DROP INDEX IF EXISTS public.uq_orders_card_p2p_payment_ref_norm;
DROP INDEX IF EXISTS public.idx_orders_pending_payment_deadline;
