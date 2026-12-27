import { createClient, SupabaseClient } from "@supabase/supabase-js";
import { config } from "./config.js";

let cachedClient: SupabaseClient | null = null;
let cachedUrl = "";
let cachedServiceRoleKey = "";

/**
 * Returns a backend-only Supabase client authenticated with SUPABASE_SERVICE_ROLE_KEY,
 * or null when Supabase env vars are not configured.
 * Reads runtime environment dynamically (with safe config fallback) and invalidates
 * the cached client whenever the URL or key pair changes.
 */
export function getSupabaseAdmin(): SupabaseClient | null {
  const url = (
    process.env.SUPABASE_URL !== undefined
      ? process.env.SUPABASE_URL
      : config.supabase.url
  ).trim();
  const serviceRoleKey = (
    process.env.SUPABASE_SERVICE_ROLE_KEY !== undefined
      ? process.env.SUPABASE_SERVICE_ROLE_KEY
      : config.supabase.serviceRoleKey
  ).trim();

  if (!url || !serviceRoleKey) {
    cachedClient = null;
    cachedUrl = "";
    cachedServiceRoleKey = "";
    return null;
  }

  if (
    !cachedClient ||
    cachedUrl !== url ||
    cachedServiceRoleKey !== serviceRoleKey
  ) {
    cachedClient = createClient(url, serviceRoleKey, {
      auth: { autoRefreshToken: false, persistSession: false },
    });
    cachedUrl = url;
    cachedServiceRoleKey = serviceRoleKey;
  }

  return cachedClient;
}
