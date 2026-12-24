import { createClient, SupabaseClient } from "@supabase/supabase-js";
import { config } from "./config.js";

let cachedClient: SupabaseClient | null = null;

/**
 * Returns a backend-only Supabase client authenticated with SUPABASE_SERVICE_ROLE_KEY,
 * or null when Supabase env vars are not yet configured (allows zero-config local demo).
 */
export function getSupabaseAdmin(): SupabaseClient | null {
  if (!config.supabase.isConfigured) {
    return null;
  }
  if (!cachedClient) {
    cachedClient = createClient(config.supabase.url, config.supabase.serviceRoleKey, {
      auth: { autoRefreshToken: false, persistSession: false },
    });
  }
  return cachedClient;
}
