import { config } from "./config.js";
import { getSupabaseAdmin } from "./supabaseClient.js";

const CORE_TABLES = [
  "users",
  "students",
  "restaurants",
  "couriers",
  "foods",
  "food_batches",
  "delivery_batches",
  "orders",
  "order_items",
  "payments",
  "transactions",
  "payouts",
  "refunds",
  "complaints",
  "voice_logs",
  "audit_logs",
] as const;

const isUuid = (val: string) =>
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(val);

/**
 * Non-blocking write-through helpers to persist records to Supabase PostgreSQL
 * whenever SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are configured strictly on the server.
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
      entity_type: entry.entityType,
      entity_id: entry.entityId,
      action: entry.action,
      payload: { detail: entry.detail },
    });
    if (error) {
      console.warn(`[SupabaseSync] audit_logs warning: ${error.message}`);
    }
  } catch (err) {
    console.warn(`[SupabaseSync] audit_logs error: ${err instanceof Error ? err.message : String(err)}`);
  }
}

export async function syncVoiceLogToSupabase(entry: {
  role: string;
  direction: string;
  callerLabel: string;
  summary: string;
  toolCallName?: string;
  transcript: unknown;
}): Promise<void> {
  const sb = getSupabaseAdmin();
  if (!sb) return;
  try {
    const { error } = await sb.from("voice_logs").insert({
      role: entry.role,
      direction: entry.direction,
      from_number: entry.callerLabel,
      outcome: entry.summary,
      transcript: entry.transcript,
      tool_calls: entry.toolCallName ? [{ name: entry.toolCallName }] : [],
    });
    if (error) {
      console.warn(`[SupabaseSync] voice_logs warning: ${error.message}`);
    }
  } catch (err) {
    console.warn(`[SupabaseSync] voice_logs error: ${err instanceof Error ? err.message : String(err)}`);
  }
}

export async function syncBatchToSupabase(batch: {
  restaurantId: string;
  title: string;
  storageType: string;
  allergens: string[];
  cookedAt: string;
  expiresAt: string;
  pickupWindowEnd: string;
  originalPrice: number;
  minPrice: number;
  initialQty: number;
  remainingQty: number;
  sourceChannel: string;
  status: string;
}): Promise<void> {
  const sb = getSupabaseAdmin();
  if (!sb || !isUuid(batch.restaurantId)) return;
  try {
    const { error } = await sb.from("food_batches").insert({
      restaurant_id: batch.restaurantId,
      title: batch.title,
      storage_type: batch.storageType,
      allergens: batch.allergens,
      cooked_at: batch.cookedAt,
      expires_at: batch.expiresAt,
      pickup_window_end: batch.pickupWindowEnd,
      original_price_usd: batch.originalPrice,
      min_price_usd: batch.minPrice,
      initial_qty: batch.initialQty,
      remaining_qty: batch.remainingQty,
      source_channel: batch.sourceChannel,
      status: batch.status,
    });
    if (error) {
      console.warn(`[SupabaseSync] food_batches warning: ${error.message}`);
    }
  } catch (err) {
    console.warn(`[SupabaseSync] food_batches error: ${err instanceof Error ? err.message : String(err)}`);
  }
}

export async function syncOrderAndPaymentToSupabase(entry: {
  orderCode: string;
  restaurantId: string;
  totalPaidUsd: number;
  provider: string;
  providerTxId: string;
}): Promise<void> {
  const sb = getSupabaseAdmin();
  if (!sb) return;
  try {
    const { error } = await sb.from("transactions").insert({
      restaurant_id: isUuid(entry.restaurantId) ? entry.restaurantId : null,
      tx_type: `order_escrow_hold:${entry.orderCode}`,
      amount_usd: entry.totalPaidUsd,
      direction: "credit",
      note: `${entry.provider} (${entry.providerTxId})`,
    });
    if (error) {
      console.warn(`[SupabaseSync] transactions(order) warning: ${error.message}`);
    }
  } catch (err) {
    console.warn(`[SupabaseSync] transactions(order) error: ${err instanceof Error ? err.message : String(err)}`);
  }
}

export async function syncRefundToSupabase(entry: {
  orderCode: string;
  amountUsd: number;
  reason: string;
}): Promise<void> {
  const sb = getSupabaseAdmin();
  if (!sb) return;
  try {
    const { error } = await sb.from("transactions").insert({
      tx_type: `refund:${entry.orderCode}`,
      amount_usd: entry.amountUsd,
      direction: "debit",
      note: entry.reason,
    });
    if (error) {
      console.warn(`[SupabaseSync] transactions(refund) warning: ${error.message}`);
    }
  } catch (err) {
    console.warn(`[SupabaseSync] transactions(refund) error: ${err instanceof Error ? err.message : String(err)}`);
  }
}

export async function syncPayoutToSupabase(entry: {
  scheduledFor: string;
  totalNetPayoutUsd: number;
  restaurantCount: number;
}): Promise<void> {
  const sb = getSupabaseAdmin();
  if (!sb) return;
  try {
    const periodEnd = new Date().toISOString().slice(0, 10);
    const periodStart = new Date(Date.now() - 7 * 86_400_000).toISOString().slice(0, 10);
    const { error } = await sb.from("payouts").insert({
      recipient_type: "restaurant",
      period_start: periodStart,
      period_end: periodEnd,
      gross_amount_usd: entry.totalNetPayoutUsd,
      commission_usd: 0,
      net_amount_usd: entry.totalNetPayoutUsd,
      status: "executed",
      scheduled_for: entry.scheduledFor,
      paid_at: new Date().toISOString(),
    });
    if (error) {
      console.warn(`[SupabaseSync] payouts warning: ${error.message}`);
    }
  } catch (err) {
    console.warn(`[SupabaseSync] payouts error: ${err instanceof Error ? err.message : String(err)}`);
  }
}

export async function getSupabasePersistenceStatus() {
  const sb = getSupabaseAdmin();
  if (!sb) {
    return {
      mode: "in_memory_demo" as const,
      supabaseConfigured: false,
      persistentAcrossRestarts: false,
      missingEnvVars: [
        ...(!config.supabase.url ? ["SUPABASE_URL"] : []),
        ...(!config.supabase.serviceRoleKey ? ["SUPABASE_SERVICE_ROLE_KEY"] : []),
      ],
      note: "Operational state currently lives in Render server memory until SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are added privately in Render Environment.",
      tables: {},
    };
  }

  const tables: Record<string, { count: number | null; error?: string }> = {};
  for (const tbl of CORE_TABLES) {
    try {
      const { count, error } = await sb.from(tbl).select("*", { count: "exact", head: true });
      tables[tbl] = error ? { count: null, error: error.message } : { count: count ?? 0 };
    } catch (err) {
      tables[tbl] = { count: null, error: err instanceof Error ? err.message : String(err) };
    }
  }

  return {
    mode: "supabase_postgres" as const,
    supabaseConfigured: true,
    persistentAcrossRestarts: true,
    missingEnvVars: [] as string[],
    note: "Connected to Supabase PostgreSQL using server-only SUPABASE_SERVICE_ROLE_KEY.",
    tables,
  };
}