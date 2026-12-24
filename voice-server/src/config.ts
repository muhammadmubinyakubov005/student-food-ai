// ============================================================================
// Typed Environment Configuration — voice-server
// Keep all secrets strictly on the server (never expose to browser clients).
// ============================================================================

const port = Number((process.env.PORT ?? "8080").trim()) || 8080;
const publicUrl = (process.env.PUBLIC_URL ?? `http://localhost:${port}`).trim().replace(/\/$/, "");
const geminiApiKey = (process.env.GEMINI_API_KEY ?? "").trim();
const geminiModel = (process.env.GEMINI_MODEL ?? "gemini-3.5-flash-lite").trim() || "gemini-3.5-flash-lite";
const twilioAccountSid = (process.env.TWILIO_ACCOUNT_SID ?? "").trim();
const twilioAuthToken = (process.env.TWILIO_AUTH_TOKEN ?? "").trim();
const twilioPhoneNumber = (process.env.TWILIO_PHONE_NUMBER ?? "").trim();
const supabaseUrl = (process.env.SUPABASE_URL ?? "").trim();
const supabaseServiceRoleKey = (process.env.SUPABASE_SERVICE_ROLE_KEY ?? "").trim();

export const config = {
  port,
  publicUrl,
  wsUrl: publicUrl.replace(/^http/, "ws"),
  geminiApiKey,
  geminiModel,
  twilio: {
    accountSid: twilioAccountSid,
    authToken: twilioAuthToken,
    phoneNumber: twilioPhoneNumber,
    isConfigured: Boolean(twilioAccountSid && twilioAuthToken && twilioPhoneNumber),
  },
  supabase: {
    url: supabaseUrl,
    serviceRoleKey: supabaseServiceRoleKey,
    isConfigured: Boolean(supabaseUrl && supabaseServiceRoleKey),
  },
} as const;
