import { getSupabaseAdmin } from "./supabaseClient.js";

/**
 * Non-blocking write-through helpers to persist key logs to Supabase PostgreSQL
 * whenever SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are configured on the server.
 */
export async function syncAuditToSupabase(entry: {
  action: string;
  entityType: string;
  entityId: string;
  detail: string;
}): Promise<void> {
  const sb = getSupabaseAdmin();
  if (!sb) return;
  try {
    const { error } = await sb.from("audit_logs").insert({
      action: entry.action,
      entity_type: entry.entityType,
      entity_id: entry.entityId,
      payload: { detail: entry.detail },
    });
    if (error) {
      console.warn(`[SupabaseSync] audit_logs insert warning: ${error.message}`);
    }
  } catch (err) {
    console.warn(
      `[SupabaseSync] audit_logs sync error: ${err instanceof Error ? err.message : String(err)}`
    );
  }
}

export async function syncVoiceLogToSupabase(entry: {
  role: string;
  direction: string;
  callerLabel: string;
  summary: string;
  transcript: unknown;
}): Promise<void> {
  const sb = getSupabaseAdmin();
  if (!sb) return;
  try {
    const { error } = await sb.from("voice_logs").insert({
      role: entry.role,
      direction: entry.direction,
      caller_phone: entry.callerLabel,
      summary: entry.summary,
      transcript: entry.transcript,
    });
    if (error) {
      console.warn(`[SupabaseSync] voice_logs insert warning: ${error.message}`);
    }
  } catch (err) {
    console.warn(
      `[SupabaseSync] voice_logs sync error: ${err instanceof Error ? err.message : String(err)}`
    );
  }
}