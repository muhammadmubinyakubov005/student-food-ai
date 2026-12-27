import assert from "node:assert/strict";
import crypto from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { WebSocket } from "ws";
import { createApp } from "../src/app.js";
import {
  AuthActor,
  issueDashboardWsTicket,
  setTokenVerifierForTest,
  verifySupabaseJwt,
} from "../src/middleware/security.js";

/**
 * SHAVQ — Controlled Staging Real Supabase Auth JWT E2E Suite
 *
 * Security invariants:
 * - Strict staging allowlist: URL MUST match https://<EXPECTED_STAGING_PROJECT_REF>.supabase.co
 * - Zero production references in executable code.
 * - Zero logging of JWTs, passwords, tickets, or service-role keys.
 * - RLS assertions strictly use STAGING_SUPABASE_PUBLISHABLE_KEY + user JWT (NEVER service-role).
 * - Run-scoped `.invalid` ephemeral accounts & dedicated run-scoped restaurant/batch/order fixtures.
 * - Reverse FK cleanup + paginated Admin API & public.users post-cleanup verification (fail-closed).
 */

const E2E_EMAIL_REGEX =
  /^e2e-[a-f0-9]{12}-(student-a|student-b|logout-test|courier|inactive|admin)@shavq\.invalid$/;
const PROJECT_REF_REGEX = /^[a-z0-9]{20}$/;

type E2eMode = "e2e" | "orphan_cleanup_dry_run" | "orphan_cleanup_execute";

interface StagingConfig {
  supabaseUrl: string;
  publishableKey: string;
  serviceRoleKey: string;
  expectedRef: string;
  mode: E2eMode;
  confirmOrphanDelete: boolean;
  expiredJwt?: string;
}

type RoleKey =
  | "student-a"
  | "student-b"
  | "logout-test"
  | "courier"
  | "inactive"
  | "admin";

interface EphemeralUser {
  roleKey: RoleKey;
  authUserId: string;
  publicUserId: string;
  email: string;
  password: string;
  accessToken: string;
  refreshToken: string;
}

interface TrackedAuthUser {
  roleKey: RoleKey;
  authUserId: string;
  email: string;
}

interface RunFixtures {
  runId: string;
  createdAuthUsers: TrackedAuthUser[];
  createdPublicUserIds: string[];
  users: Partial<Record<RoleKey, EphemeralUser>>;
  studentAId: string;
  studentBId: string;
  courierStudentId: string;
  courierId: string;
  restaurantId: string;
  foodBatchId: string;
  orderBId: string;
}

function loadAndValidateStagingConfig(): StagingConfig {
  const supabaseUrl = (process.env.STAGING_SUPABASE_URL ?? "").trim().replace(/\/+$/, "");
  const publishableKey = (process.env.STAGING_SUPABASE_PUBLISHABLE_KEY ?? "").trim();
  const serviceRoleKey = (process.env.STAGING_SUPABASE_SERVICE_ROLE_KEY ?? "").trim();
  const expectedRef = (process.env.EXPECTED_STAGING_PROJECT_REF ?? "").trim();
  const rawMode = (process.env.E2E_MODE ?? "e2e").trim() as E2eMode;
  const confirmOrphanDelete =
    (process.env.E2E_CONFIRM_ORPHAN_DELETE ?? "").trim().toLowerCase() === "true";
  const expiredJwt = (process.env.E2E_EXPIRED_JWT ?? "").trim() || undefined;

  if (!supabaseUrl || !publishableKey || !serviceRoleKey || !expectedRef) {
    throw new Error(
      "Missing required Staging E2E environment variables (STAGING_SUPABASE_URL, STAGING_SUPABASE_PUBLISHABLE_KEY, STAGING_SUPABASE_SERVICE_ROLE_KEY, EXPECTED_STAGING_PROJECT_REF)."
    );
  }

  if (!PROJECT_REF_REGEX.test(expectedRef)) {
    throw new Error("EXPECTED_STAGING_PROJECT_REF format is invalid.");
  }

  const parsed = new URL(supabaseUrl);
  if (parsed.protocol !== "https:") {
    throw new Error("STAGING_SUPABASE_URL must use HTTPS.");
  }
  const expectedHost = `${expectedRef}.supabase.co`;
  if (parsed.hostname.toLowerCase() !== expectedHost.toLowerCase()) {
    throw new Error("Target host mismatch: refusing to run against non-allowlisted project.");
  }

  const allowedModes: E2eMode[] = [
    "e2e",
    "orphan_cleanup_dry_run",
    "orphan_cleanup_execute",
  ];
  if (!allowedModes.includes(rawMode)) {
    throw new Error("Invalid E2E_MODE.");
  }

  return {
    supabaseUrl,
    publishableKey,
    serviceRoleKey,
    expectedRef,
    mode: rawMode,
    confirmOrphanDelete,
    expiredJwt,
  };
}

function makeRunEmail(runId: string, roleKey: EphemeralUser["roleKey"]): string {
  const email = `e2e-${runId}-${roleKey}@shavq.invalid`;
  assert.equal(E2E_EMAIL_REGEX.test(email), true, "Generated E2E email must match strict regex");
  return email;
}

const JWT_SEGMENT_REGEX = /^[A-Za-z0-9_-]+$/;
const SECRET_REDACTION_PATTERNS: RegExp[] = [
  /eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)?/g,
  /sb_secret_[A-Za-z0-9_-]+/g,
  /sb_publishable_[A-Za-z0-9_-]+/g,
  /Bearer\s+[A-Za-z0-9._~+/-]+=*/gi,
];

function redactSensitiveText(input: string): string {
  let out = input;
  for (const pattern of SECRET_REDACTION_PATTERNS) {
    out = out.replace(pattern, "[REDACTED]");
  }
  return out;
}

/**
 * Builds Admin API headers based on key format (syntactic format check ONLY —
 * does NOT prove that a JWT holds service_role privileges; Supabase enforces authz).
 * - `sb_secret_...`: sends ONLY `apikey` (not a JWT; never sent in `Authorization: Bearer`).
 * - Legacy JWT (`a.b.c`): sends `apikey` + `Authorization: Bearer`.
 * - `sb_publishable_...` or unknown formats: fail-closed rejection.
 */
export function buildAdminHeaders(
  serviceRoleKey: string,
  extra?: Record<string, string>
): Record<string, string> {
  const key = serviceRoleKey.trim();
  if (!key) {
    throw new Error("Admin key is empty.");
  }
  if (key.startsWith("sb_publishable_")) {
    throw new Error(
      "Invalid Admin key format: publishable key cannot be used for Admin operations."
    );
  }
  if (key.startsWith("sb_secret_")) {
    if (key.length < 20) {
      throw new Error("Invalid sb_secret_ key format.");
    }
    return {
      apikey: key,
      ...(extra ?? {}),
    };
  }
  const parts = key.split(".");
  if (parts.length === 3 && parts.every((p) => p.length > 0 && JWT_SEGMENT_REGEX.test(p))) {
    return {
      Authorization: `Bearer ${key}`,
      apikey: key,
      ...(extra ?? {}),
    };
  }
  throw new Error(
    "Unsupported Admin key format: expected sb_secret_ or legacy JWT format."
  );
}

/**
 * Extracts ONLY non-sensitive allowlisted diagnostic fields (`error_code`, `code`, `msg`, `message`)
 * from a Supabase error response body, redacting any JWT/secret/token substrings and capping
 * message length at 120 characters. Never logs or returns full raw response bodies.
 */
export function extractSafeSupabaseError(rawText: string): string {
  if (!rawText || !rawText.trim()) return "empty_error_body";
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return "non_json_error";
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return "non_object_error";
  }
  const obj = parsed as Record<string, unknown>;
  const parts: string[] = [];

  for (const field of ["error_code", "code"] as const) {
    const val = obj[field];
    if (typeof val === "string" || typeof val === "number") {
      const safeVal = redactSensitiveText(String(val)).slice(0, 64);
      if (safeVal) parts.push(`${field}=${safeVal}`);
    }
  }

  for (const field of ["msg", "message"] as const) {
    const val = obj[field];
    if (typeof val === "string" && val.trim()) {
      const safeVal = redactSensitiveText(val.trim()).slice(0, 120);
      parts.push(`${field}=${safeVal}`);
      break;
    }
  }

  return parts.length > 0 ? parts.join(", ") : "unknown_error";
}

async function listAllAdminAuthUsers(
  cfg: StagingConfig
): Promise<Array<{ id: string; email?: string }>> {
  const all: Array<{ id: string; email?: string }> = [];
  let reachedEnd = false;
  for (let page = 1; page <= 50; page++) {
    const resp = await fetch(
      `${cfg.supabaseUrl}/auth/v1/admin/users?page=${page}&per_page=100`,
      {
        method: "GET",
        headers: buildAdminHeaders(cfg.serviceRoleKey),
      }
    );
    if (!resp.ok) {
      const diag = extractSafeSupabaseError(await resp.text());
      throw new Error(`Auth Admin listUsers failed with HTTP ${resp.status} (${diag})`);
    }
    const body = (await resp.json()) as {
      users?: Array<{ id: string; email?: string }>;
    };
    const batch = Array.isArray(body.users) ? body.users : [];
    all.push(...batch);
    if (batch.length < 100) {
      reachedEnd = true;
      break;
    }
  }
  if (!reachedEnd) {
    throw new Error(
      "Auth Admin listUsers pagination limit exceeded (50 pages); refusing incomplete account listing."
    );
  }
  return all;
}

async function deleteAuthUserById(cfg: StagingConfig, authUserId: string): Promise<void> {
  const resp = await fetch(`${cfg.supabaseUrl}/auth/v1/admin/users/${authUserId}`, {
    method: "DELETE",
    headers: buildAdminHeaders(cfg.serviceRoleKey),
  });
  if (!resp.ok && resp.status !== 404) {
    const diag = extractSafeSupabaseError(await resp.text());
    throw new Error(`Auth Admin deleteUser failed with HTTP ${resp.status} (${diag})`);
  }
}

async function adminRest<T>(
  cfg: StagingConfig,
  path: string,
  options: { method: "GET" | "POST" | "PATCH" | "DELETE"; body?: unknown; prefer?: string }
): Promise<{ status: number; data: T | null }> {
  const extra: Record<string, string> = {
    "Content-Type": "application/json",
  };
  if (options.prefer) extra.Prefer = options.prefer;
  const headers = buildAdminHeaders(cfg.serviceRoleKey, extra);

  const resp = await fetch(`${cfg.supabaseUrl}/rest/v1/${path}`, {
    method: options.method,
    headers,
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
  });
  const text = await resp.text();
  let data: T | null = null;
  if (text) {
    try {
      data = JSON.parse(text) as T;
    } catch {
      data = null;
    }
  }
  return { status: resp.status, data };
}

async function userRest<T>(
  cfg: StagingConfig,
  path: string,
  options: {
    method: "GET" | "POST" | "PATCH" | "DELETE";
    jwt?: string;
    body?: unknown;
    prefer?: string;
  }
): Promise<{ status: number; data: T | null }> {
  // STRICT: RLS assertions NEVER use service-role key
  const headers: Record<string, string> = {
    apikey: cfg.publishableKey,
    "Content-Type": "application/json",
  };
  if (options.jwt) headers.Authorization = `Bearer ${options.jwt}`;
  if (options.prefer) headers.Prefer = options.prefer;

  const resp = await fetch(`${cfg.supabaseUrl}/rest/v1/${path}`, {
    method: options.method,
    headers,
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
  });
  const text = await resp.text();
  let data: T | null = null;
  if (text) {
    try {
      data = JSON.parse(text) as T;
    } catch {
      data = null;
    }
  }
  return { status: resp.status, data };
}

async function createEphemeralAuthUserAndSignIn(
  cfg: StagingConfig,
  runId: string,
  roleKey: RoleKey,
  dbRole: "student" | "courier" | "admin",
  isActive: boolean,
  tracker: {
    onAuthUserCreated: (entry: TrackedAuthUser) => void;
    onPublicUserCreated: (publicUserId: string) => void;
  }
): Promise<EphemeralUser> {
  const email = makeRunEmail(runId, roleKey);
  const password = `Shavq!${crypto.randomBytes(18).toString("base64url")}9`;

  const createResp = await fetch(`${cfg.supabaseUrl}/auth/v1/admin/users`, {
    method: "POST",
    headers: buildAdminHeaders(cfg.serviceRoleKey, {
      "Content-Type": "application/json",
    }),
    body: JSON.stringify({
      email,
      password,
      email_confirm: true,
      user_metadata: { full_name: `E2E ${roleKey}` },
    }),
  });
  if (!createResp.ok) {
    const diag = extractSafeSupabaseError(await createResp.text());
    throw new Error(
      `Auth Admin createUser failed for ${roleKey} with HTTP ${createResp.status} (${diag})`
    );
  }
  const created = (await createResp.json()) as { id?: string };
  const authUserId = String(created.id ?? "");
  assert.ok(authUserId, "Created Auth user must have an id");
  // F-45-1: Register Auth user IMMEDIATELY before any subsequent operation
  tracker.onAuthUserCreated({ roleKey, authUserId, email });

  const insertUser = await adminRest<Array<{ id: string }>>(cfg, "users", {
    method: "POST",
    prefer: "return=representation",
    body: {
      auth_user_id: authUserId,
      email,
      full_name: `E2E ${roleKey}`,
      role: dbRole,
      is_active: isActive,
    },
  });
  if (insertUser.status !== 201 || !insertUser.data?.[0]?.id) {
    throw new Error(`Failed to insert public.users row for ${roleKey} (HTTP ${insertUser.status})`);
  }
  const publicUserId = insertUser.data[0].id;
  // F-45-1: Register public.users ID IMMEDIATELY before sign-in
  tracker.onPublicUserCreated(publicUserId);

  const signInResp = await fetch(
    `${cfg.supabaseUrl}/auth/v1/token?grant_type=password`,
    {
      method: "POST",
      headers: {
        apikey: cfg.publishableKey,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ email, password }),
    }
  );
  if (!signInResp.ok) {
    throw new Error(`Sign-in failed for ${roleKey} with HTTP ${signInResp.status}`);
  }
  const session = (await signInResp.json()) as {
    access_token?: string;
    refresh_token?: string;
  };
  assert.ok(session.access_token && session.refresh_token, "Sign-in must return tokens");

  return {
    roleKey,
    authUserId,
    publicUserId: insertUser.data[0].id,
    email,
    password,
    accessToken: session.access_token,
    refreshToken: session.refresh_token,
  };
}

/**
 * Exact reverse-dependency cleanup matching live FK constraints:
 * 1. complaints -> 2. payments -> 3. orders (RESTRICT) -> 4. food_batches ->
 * 5. restaurants -> 6. couriers -> 7. students -> 8. public.users (SET NULL) -> 9. auth.users
 */
async function cleanupRunFixtures(
  cfg: StagingConfig,
  runId: string,
  fixtures: Partial<RunFixtures>
): Promise<void> {
  const errors: string[] = [];
  const safeStep = async (label: string, fn: () => Promise<void>) => {
    try {
      await fn();
    } catch (err) {
      errors.push(`${label}: ${err instanceof Error ? err.message : "failed"}`);
    }
  };

  if (fixtures.orderBId) {
    await safeStep("complaints", async () => {
      const r = await adminRest(cfg, `complaints?order_id=eq.${fixtures.orderBId}`, {
        method: "DELETE",
      });
      if (r.status >= 400 && r.status !== 404) throw new Error(`HTTP ${r.status}`);
    });
    await safeStep("payments", async () => {
      const r = await adminRest(cfg, `payments?order_id=eq.${fixtures.orderBId}`, {
        method: "DELETE",
      });
      if (r.status >= 400 && r.status !== 404) throw new Error(`HTTP ${r.status}`);
    });
    await safeStep("orders", async () => {
      const r = await adminRest(cfg, `orders?id=eq.${fixtures.orderBId}`, {
        method: "DELETE",
      });
      if (r.status >= 400 && r.status !== 404) throw new Error(`HTTP ${r.status}`);
    });
  }

  if (fixtures.foodBatchId) {
    await safeStep("food_batches", async () => {
      const r = await adminRest(cfg, `food_batches?id=eq.${fixtures.foodBatchId}`, {
        method: "DELETE",
      });
      if (r.status >= 400 && r.status !== 404) throw new Error(`HTTP ${r.status}`);
    });
  }

  if (fixtures.restaurantId) {
    await safeStep("restaurants", async () => {
      const r = await adminRest(cfg, `restaurants?id=eq.${fixtures.restaurantId}`, {
        method: "DELETE",
      });
      if (r.status >= 400 && r.status !== 404) throw new Error(`HTTP ${r.status}`);
    });
  }

  if (fixtures.courierId) {
    await safeStep("couriers", async () => {
      const r = await adminRest(cfg, `couriers?id=eq.${fixtures.courierId}`, {
        method: "DELETE",
      });
      if (r.status >= 400 && r.status !== 404) throw new Error(`HTTP ${r.status}`);
    });
  }

  for (const sid of [fixtures.studentAId, fixtures.studentBId, fixtures.courierStudentId]) {
    if (!sid) continue;
    await safeStep("students", async () => {
      const r = await adminRest(cfg, `students?id=eq.${sid}`, { method: "DELETE" });
      if (r.status >= 400 && r.status !== 404) throw new Error(`HTTP ${r.status}`);
    });
  }

  const publicUserIds = new Set<string>(fixtures.createdPublicUserIds ?? []);
  for (const u of Object.values(fixtures.users ?? {})) {
    if (u?.publicUserId) publicUserIds.add(u.publicUserId);
  }
  for (const uid of publicUserIds) {
    await safeStep("public.users", async () => {
      const r = await adminRest(
        cfg,
        `users?id=eq.${uid}&email=like.e2e-${runId}-%25@shavq.invalid`,
        { method: "DELETE" }
      );
      if (r.status >= 400 && r.status !== 404) throw new Error(`HTTP ${r.status}`);
    });
  }

  const authUsersMap = new Map<string, TrackedAuthUser>();
  for (const entry of fixtures.createdAuthUsers ?? []) {
    authUsersMap.set(entry.authUserId, entry);
  }
  for (const u of Object.values(fixtures.users ?? {})) {
    if (u?.authUserId) {
      authUsersMap.set(u.authUserId, {
        roleKey: u.roleKey,
        authUserId: u.authUserId,
        email: u.email,
      });
    }
  }
  for (const entry of authUsersMap.values()) {
    // Strict runId ownership guard: never delete an Auth user outside current runId
    if (!entry.email.startsWith(`e2e-${runId}-`) || !E2E_EMAIL_REGEX.test(entry.email)) {
      errors.push(`Refused to delete out-of-scope auth user for roleKey=${entry.roleKey}`);
      continue;
    }
    await safeStep(`auth.users(${entry.roleKey})`, async () => {
      await deleteAuthUserById(cfg, entry.authUserId);
    });
  }

  // Mandatory fail-closed post-cleanup verification (paginated Admin API + public.users)
  const remainingAuth = (await listAllAdminAuthUsers(cfg)).filter(
    (u) =>
      typeof u.email === "string" &&
      u.email.startsWith(`e2e-${runId}-`) &&
      u.email.endsWith("@shavq.invalid") &&
      E2E_EMAIL_REGEX.test(u.email)
  );
  if (remainingAuth.length > 0) {
    errors.push(`Post-cleanup auth.users remaining=${remainingAuth.length}`);
  }

  const remainingPublic = await adminRest<Array<{ id: string }>>(
    cfg,
    `users?email=like.e2e-${runId}-%25@shavq.invalid&select=id`,
    { method: "GET" }
  );
  if (remainingPublic.status !== 200 || (remainingPublic.data?.length ?? 0) > 0) {
    errors.push(
      `Post-cleanup public.users check failed (status=${remainingPublic.status}, remaining=${remainingPublic.data?.length ?? -1})`
    );
  }

  if (errors.length > 0) {
    throw new Error(`CLEANUP FAILED for runId=${runId}: ${errors.join("; ")}`);
  }
}

async function runOrphanCleanup(cfg: StagingConfig): Promise<void> {
  const allUsers = await listAllAdminAuthUsers(cfg);
  const matching = allUsers.filter(
    (u) => typeof u.email === "string" && E2E_EMAIL_REGEX.test(u.email)
  );

  // Never log emails, tokens, or PII — only non-sensitive count and mode
  console.log(
    `[Staging E2E Orphan Cleanup] mode=${cfg.mode} matched_e2e_auth_users=${matching.length}`
  );

  if (cfg.mode === "orphan_cleanup_dry_run") {
    return;
  }

  if (!cfg.confirmOrphanDelete) {
    throw new Error("orphan_cleanup_execute requires E2E_CONFIRM_ORPHAN_DELETE=true");
  }

  const orphanErrors: string[] = [];
  const checkedDelete = async (label: string, path: string) => {
    const r = await adminRest(cfg, path, { method: "DELETE" });
    if (r.status >= 400 && r.status !== 404) {
      orphanErrors.push(`${label}: HTTP ${r.status}`);
    }
  };

  for (const u of matching) {
    if (!u.email || !E2E_EMAIL_REGEX.test(u.email)) continue;
    const pub = await adminRest<Array<{ id: string; email?: string }>>(
      cfg,
      `users?auth_user_id=eq.${u.id}&select=id,email`,
      { method: "GET" }
    );
    if (pub.status !== 200) {
      orphanErrors.push(`public.users lookup: HTTP ${pub.status}`);
      continue;
    }
    for (const row of pub.data ?? []) {
      if (!row.email || !E2E_EMAIL_REGEX.test(row.email)) continue;
      const sts = await adminRest<Array<{ id: string }>>(
        cfg,
        `students?user_id=eq.${row.id}&select=id`,
        { method: "GET" }
      );
      if (sts.status !== 200) {
        orphanErrors.push(`students lookup: HTTP ${sts.status}`);
      }
      for (const st of sts.data ?? []) {
        await checkedDelete("orders(student)", `orders?student_id=eq.${st.id}`);
      }
      const rests = await adminRest<Array<{ id: string }>>(
        cfg,
        `restaurants?owner_user_id=eq.${row.id}&select=id`,
        { method: "GET" }
      );
      if (rests.status !== 200) {
        orphanErrors.push(`restaurants lookup: HTTP ${rests.status}`);
      }
      for (const r of rests.data ?? []) {
        await checkedDelete("orders(restaurant)", `orders?restaurant_id=eq.${r.id}`);
        await checkedDelete("food_batches", `food_batches?restaurant_id=eq.${r.id}`);
        await checkedDelete("restaurants", `restaurants?id=eq.${r.id}`);
      }
      await checkedDelete("public.users", `users?id=eq.${row.id}`);
    }
    try {
      await deleteAuthUserById(cfg, u.id);
    } catch (err) {
      orphanErrors.push(
        `auth.users delete: ${err instanceof Error ? err.message : "failed"}`
      );
    }
  }

  const verifyAfterAuth = (await listAllAdminAuthUsers(cfg)).filter(
    (u) => typeof u.email === "string" && E2E_EMAIL_REGEX.test(u.email)
  );
  if (verifyAfterAuth.length > 0) {
    orphanErrors.push(`Remaining orphan auth.users=${verifyAfterAuth.length}`);
  }

  const verifyAfterPublic = await adminRest<Array<{ id: string; email?: string }>>(
    cfg,
    "users?email=like.e2e-%25@shavq.invalid&select=id,email",
    { method: "GET" }
  );
  const remainingPubE2e = (verifyAfterPublic.data ?? []).filter(
    (r) => typeof r.email === "string" && E2E_EMAIL_REGEX.test(r.email)
  );
  if (verifyAfterPublic.status !== 200 || remainingPubE2e.length > 0) {
    orphanErrors.push(
      `Remaining orphan public.users=${remainingPubE2e.length} (status=${verifyAfterPublic.status})`
    );
  }

  if (orphanErrors.length > 0) {
    throw new Error(`ORPHAN CLEANUP FAILED: ${orphanErrors.join("; ")}`);
  }
}

function connectWsAndAwaitFirstEvent(
  wsUrl: string
): Promise<{ opened: boolean; closeCode?: number; firstMessage?: unknown }> {
  return new Promise((resolve) => {
    const ws = new WebSocket(wsUrl);
    let opened = false;
    let settled = false;
    const finish = (res: { opened: boolean; closeCode?: number; firstMessage?: unknown }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        ws.close();
      } catch {
        // Ignore
      }
      resolve(res);
    };
    const timer = setTimeout(() => finish({ opened }), 5000);
    ws.on("open", () => {
      opened = true;
    });
    ws.on("message", (raw) => {
      try {
        finish({ opened, firstMessage: JSON.parse(raw.toString()) });
      } catch {
        finish({ opened, firstMessage: raw.toString() });
      }
    });
    ws.on("close", (code) => {
      finish({ opened, closeCode: code });
    });
    ws.on("error", () => {
      // Wait for close event
    });
  });
}

const isDirectE2eExecution =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectE2eExecution) {
describe("SHAVQ — Controlled Staging Real Supabase Auth JWT E2E (12 Scenarios)", () => {
  let cfg: StagingConfig;
  let runId = "";
  const fixtures: Partial<RunFixtures> = {};
  let baseUrl = "";
  let wsBaseUrl = "";
  let closeServer: (() => Promise<void>) | null = null;
  let prevSupabaseUrl: string | undefined;
  let prevPublishableKey: string | undefined;
  let prevServiceKey: string | undefined;

  before(async () => {
    cfg = loadAndValidateStagingConfig();

    if (cfg.mode !== "e2e") {
      await runOrphanCleanup(cfg);
      return;
    }

    runId = crypto.randomBytes(6).toString("hex");
    prevSupabaseUrl = process.env.SUPABASE_URL;
    prevPublishableKey = process.env.SUPABASE_PUBLISHABLE_KEY;
    prevServiceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;

    process.env.SUPABASE_URL = cfg.supabaseUrl;
    process.env.SUPABASE_PUBLISHABLE_KEY = cfg.publishableKey;
    process.env.SUPABASE_SERVICE_ROLE_KEY = cfg.serviceRoleKey;
    setTokenVerifierForTest(null); // Enforce real verifySupabaseJwt

    fixtures.runId = runId;
    fixtures.createdAuthUsers = [];
    fixtures.createdPublicUserIds = [];
    fixtures.users = {};

    const tracker = {
      onAuthUserCreated: (entry: TrackedAuthUser) => {
        fixtures.createdAuthUsers!.push(entry);
      },
      onPublicUserCreated: (publicUserId: string) => {
        fixtures.createdPublicUserIds!.push(publicUserId);
      },
    };

    const studentA = await createEphemeralAuthUserAndSignIn(cfg, runId, "student-a", "student", true, tracker);
    fixtures.users["student-a"] = studentA;
    const studentB = await createEphemeralAuthUserAndSignIn(cfg, runId, "student-b", "student", true, tracker);
    fixtures.users["student-b"] = studentB;
    const logoutTestU = await createEphemeralAuthUserAndSignIn(cfg, runId, "logout-test", "student", true, tracker);
    fixtures.users["logout-test"] = logoutTestU;
    const courierU = await createEphemeralAuthUserAndSignIn(cfg, runId, "courier", "courier", true, tracker);
    fixtures.users.courier = courierU;
    const inactiveU = await createEphemeralAuthUserAndSignIn(cfg, runId, "inactive", "student", false, tracker);
    fixtures.users.inactive = inactiveU;
    const adminU = await createEphemeralAuthUserAndSignIn(cfg, runId, "admin", "admin", true, tracker);
    fixtures.users.admin = adminU;

    // Create run-scoped student, courier, restaurant, food_batch, and order fixtures
    const stA = await adminRest<Array<{ id: string }>>(cfg, "students", {
      method: "POST",
      prefer: "return=representation",
      body: {
        user_id: studentA.publicUserId,
        university_name: "SHAVQ E2E University",
        university_email: studentA.email,
        student_id_code: `E2E-A-${runId}`,
        verification_state: "verified",
      },
    });
    assert.equal(stA.status, 201);
    fixtures.studentAId = stA.data![0].id;

    const stB = await adminRest<Array<{ id: string }>>(cfg, "students", {
      method: "POST",
      prefer: "return=representation",
      body: {
        user_id: studentB.publicUserId,
        university_name: "SHAVQ E2E University",
        university_email: studentB.email,
        student_id_code: `E2E-B-${runId}`,
        verification_state: "verified",
      },
    });
    assert.equal(stB.status, 201);
    fixtures.studentBId = stB.data![0].id;

    const stC = await adminRest<Array<{ id: string }>>(cfg, "students", {
      method: "POST",
      prefer: "return=representation",
      body: {
        user_id: courierU.publicUserId,
        university_name: "SHAVQ E2E University",
        university_email: courierU.email,
        student_id_code: `E2E-C-${runId}`,
        verification_state: "verified",
      },
    });
    assert.equal(stC.status, 201);
    fixtures.courierStudentId = stC.data![0].id;

    const cour = await adminRest<Array<{ id: string }>>(cfg, "couriers", {
      method: "POST",
      prefer: "return=representation",
      body: {
        user_id: courierU.publicUserId,
        student_id: fixtures.courierStudentId,
        courier_status: "approved",
        date_of_birth: "2000-01-15",
        age_verified_at: new Date().toISOString(),
        legal_eligibility_declared: true,
        // Synthetic test fixture timestamp only; does not represent real user consent.
        courier_agreement_accepted_at: new Date().toISOString(),
        review_note: "Internal admin note (must never be selectable by courier)",
        is_online: false,
      },
    });
    assert.equal(cour.status, 201);
    fixtures.courierId = cour.data![0].id;

    const rest = await adminRest<Array<{ id: string }>>(cfg, "restaurants", {
      method: "POST",
      prefer: "return=representation",
      body: {
        owner_user_id: adminU.publicUserId,
        name: `E2E Bistro ${runId}`,
        address: "E2E Campus Zone",
        campus_zone: "Main Campus",
        phone: `+99890${runId.slice(0, 7).replace(/[a-f]/g, "5")}`,
        verification_state: "verified",
      },
    });
    assert.equal(rest.status, 201);
    fixtures.restaurantId = rest.data![0].id;

    const nowIso = new Date().toISOString();
    const expIso = new Date(Date.now() + 3600_000).toISOString();
    const batch = await adminRest<Array<{ id: string }>>(cfg, "food_batches", {
      method: "POST",
      prefer: "return=representation",
      body: {
        restaurant_id: fixtures.restaurantId,
        title: `E2E Meal ${runId}`,
        storage_type: "hot",
        cooked_at: nowIso,
        expires_at: expIso,
        pickup_window_end: expIso,
        original_price_usd: 5.0,
        min_price_usd: 2.0,
        initial_qty: 5,
        remaining_qty: 5,
        status: "active",
      },
    });
    assert.equal(batch.status, 201);
    fixtures.foodBatchId = batch.data![0].id;

    const ordB = await adminRest<Array<{ id: string }>>(cfg, "orders", {
      method: "POST",
      prefer: "return=representation",
      body: {
        order_code: `E2E-${runId.slice(0, 6).toUpperCase()}`,
        student_id: fixtures.studentBId,
        restaurant_id: fixtures.restaurantId,
        status: "reserved",
        food_subtotal_usd: 2.5,
        delivery_fee_usd: 0.45,
        total_paid_usd: 2.95,
        pickup_qr_code: `QR-E2E-${runId}`,
        delivery_pin: "4821",
      },
    });
    assert.equal(ordB.status, 201);
    fixtures.orderBId = ordB.data![0].id;

    // Spin up ephemeral local voice-server pointing at Staging Supabase Auth
    const { server } = createApp({
      disableRateLimit: false,
      trustProxy: 1,
      wsTicketRateLimit: { windowMs: 60_000, ipMax: 30, userMax: 15 },
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}`;
    wsBaseUrl = `ws://127.0.0.1:${addr.port}`;
    closeServer = () =>
      new Promise<void>((resolve, reject) =>
        server.close((e) => (e ? reject(e) : resolve()))
      );
  });

  after(async () => {
    if (closeServer) {
      await closeServer();
    }
    if (cfg?.mode === "e2e" && runId) {
      await cleanupRunFixtures(cfg, runId, fixtures);
    }
    if (prevSupabaseUrl === undefined) delete process.env.SUPABASE_URL;
    else process.env.SUPABASE_URL = prevSupabaseUrl;
    if (prevPublishableKey === undefined) delete process.env.SUPABASE_PUBLISHABLE_KEY;
    else process.env.SUPABASE_PUBLISHABLE_KEY = prevPublishableKey;
    if (prevServiceKey === undefined) delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    else process.env.SUPABASE_SERVICE_ROLE_KEY = prevServiceKey;
    setTokenVerifierForTest(null);
  });

  it("E2E-01: Valid real Supabase Auth JWT resolves authoritative student profile on /api/auth/me", async (t) => {
    if (cfg.mode !== "e2e") {
      t.skip("Skipped in orphan_cleanup mode");
      return;
    }
    const studentA = fixtures.users!["student-a"]!;
    const resp = await fetch(`${baseUrl}/api/auth/me`, {
      headers: { Authorization: `Bearer ${studentA.accessToken}` },
    });
    assert.equal(resp.status, 200);
    const body = (await resp.json()) as {
      authenticated: boolean;
      role: string;
      isActive: boolean;
    };
    assert.equal(body.authenticated, true);
    assert.equal(body.role, "student");
    assert.equal(body.isActive, true);
  });

  it("E2E-02A: Malformed and invalid-signature JWTs are rejected with 401", async (t) => {
    if (cfg.mode !== "e2e") {
      t.skip("Skipped in orphan_cleanup mode");
      return;
    }
    const malformed = await fetch(`${baseUrl}/api/auth/me`, {
      headers: { Authorization: "Bearer not.a.valid.jwt" },
    });
    assert.equal(malformed.status, 401);

    const parts = fixtures.users!["student-a"]!.accessToken.split(".");
    const tamperedSig = `${parts[0]}.${parts[1]}.invalid_tampered_signature_xyz`;
    const invalidSig = await fetch(`${baseUrl}/api/auth/me`, {
      headers: { Authorization: `Bearer ${tamperedSig}` },
    });
    assert.equal(invalidSig.status, 401);
  });

  it("E2E-02B: Live expired Staging JWT is rejected with 401 (prerequisite-dependent)", async (t) => {
    if (cfg.mode !== "e2e") {
      t.skip("Skipped in orphan_cleanup mode");
      return;
    }
    if (!cfg.expiredJwt) {
      t.skip("Prerequisite E2E_EXPIRED_JWT not provided; invalid-signature does not substitute for exp validation.");
      return;
    }
    const resp = await fetch(`${baseUrl}/api/auth/me`, {
      headers: { Authorization: `Bearer ${cfg.expiredJwt}` },
    });
    assert.equal(resp.status, 401);
  });

  it("E2E-03: Global sign-out on dedicated logout-test account revokes refresh token and rejects /api/auth/me", async (t) => {
    if (cfg.mode !== "e2e") {
      t.skip("Skipped in orphan_cleanup mode");
      return;
    }
    // F-45-3: Uses dedicated logout-test identity; NEVER mutates student-a or student-b sessions
    const logoutUser = fixtures.users!["logout-test"]!;
    const logoutResp = await fetch(`${cfg.supabaseUrl}/auth/v1/logout?scope=global`, {
      method: "POST",
      headers: {
        apikey: cfg.publishableKey,
        Authorization: `Bearer ${logoutUser.accessToken}`,
      },
    });
    assert.ok(logoutResp.status === 204 || logoutResp.status === 200);

    // Refresh token must be immediately invalidated
    const refreshResp = await fetch(
      `${cfg.supabaseUrl}/auth/v1/token?grant_type=refresh_token`,
      {
        method: "POST",
        headers: {
          apikey: cfg.publishableKey,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ refresh_token: logoutUser.refreshToken }),
      }
    );
    assert.ok(refreshResp.status === 400 || refreshResp.status === 401);

    // Backend uses stateful /auth/v1/user -> immediately rejects revoked session with 401
    // (Note: PostgREST stateless JWT validation remains valid until exp; not asserted here.)
    const meResp = await fetch(`${baseUrl}/api/auth/me`, {
      headers: { Authorization: `Bearer ${logoutUser.accessToken}` },
    });
    assert.equal(meResp.status, 401);
  });

  it("E2E-04: Inactive user (is_active=false) is blocked with 403 on /api/auth/me and /api/auth/ws-ticket", async (t) => {
    if (cfg.mode !== "e2e") {
      t.skip("Skipped in orphan_cleanup mode");
      return;
    }
    const inactiveU = fixtures.users!.inactive!;
    const meResp = await fetch(`${baseUrl}/api/auth/me`, {
      headers: { Authorization: `Bearer ${inactiveU.accessToken}` },
    });
    assert.equal(meResp.status, 403);

    const ticketResp = await fetch(`${baseUrl}/api/auth/ws-ticket`, {
      method: "POST",
      headers: { Authorization: `Bearer ${inactiveU.accessToken}` },
    });
    assert.equal(ticketResp.status, 403);
  });

  it("E2E-05: Role RBAC enforces admin-only access on /api/admin/audit-logs", async (t) => {
    if (cfg.mode !== "e2e") {
      t.skip("Skipped in orphan_cleanup mode");
      return;
    }
    const stResp = await fetch(`${baseUrl}/api/admin/audit-logs`, {
      headers: { Authorization: `Bearer ${fixtures.users!["student-a"]!.accessToken}` },
    });
    assert.equal(stResp.status, 403);

    const courResp = await fetch(`${baseUrl}/api/admin/audit-logs`, {
      headers: { Authorization: `Bearer ${fixtures.users!.courier!.accessToken}` },
    });
    assert.equal(courResp.status, 403);

    const admResp = await fetch(`${baseUrl}/api/admin/audit-logs`, {
      headers: { Authorization: `Bearer ${fixtures.users!.admin!.accessToken}` },
    });
    assert.equal(admResp.status, 200);
  });

  it("E2E-06: PostgREST RLS allows anon catalog read, blocks anon orders read and writes (publishable key only)", async (t) => {
    if (cfg.mode !== "e2e") {
      t.skip("Skipped in orphan_cleanup mode");
      return;
    }
    const cat = await userRest<unknown[]>(cfg, "food_batches?select=id,title&limit=5", {
      method: "GET",
    });
    assert.equal(cat.status, 200);

    const ord = await userRest(cfg, "orders?select=id", { method: "GET" });
    assert.ok(
      ord.status === 401 || ord.status === 403,
      `Expected 401/403 for anon orders SELECT, got ${ord.status}`
    );

    const patch = await userRest(cfg, `food_batches?id=eq.${fixtures.foodBatchId}`, {
      method: "PATCH",
      prefer: "return=representation",
      body: { title: "Tampered" },
    });
    assert.ok(patch.status === 401 || patch.status === 403);
  });

  it("E2E-07: PostgREST cross-user IDOR is blocked and re-read proves Student B data unchanged", async (t) => {
    if (cfg.mode !== "e2e") {
      t.skip("Skipped in orphan_cleanup mode");
      return;
    }
    const studentA = fixtures.users!["student-a"]!;
    const studentB = fixtures.users!["student-b"]!;

    const readOtherOrder = await userRest<unknown[]>(
      cfg,
      `orders?id=eq.${fixtures.orderBId}&select=id,status`,
      { method: "GET", jwt: studentA.accessToken }
    );
    assert.equal(readOtherOrder.status, 200);
    assert.deepEqual(readOtherOrder.data, []);

    const patchOtherUser = await userRest<unknown[]>(
      cfg,
      `users?id=eq.${studentB.publicUserId}`,
      {
        method: "PATCH",
        jwt: studentA.accessToken,
        prefer: "return=representation",
        body: { full_name: "Hacked Name" },
      }
    );
    assert.ok(
      patchOtherUser.status === 403 ||
        (patchOtherUser.status === 200 && Array.isArray(patchOtherUser.data) && patchOtherUser.data.length === 0)
    );

    // Re-read Student B's own row with Student B's JWT to prove zero mutation
    const reReadB = await userRest<Array<{ full_name: string }>>(
      cfg,
      `users?id=eq.${studentB.publicUserId}&select=full_name`,
      { method: "GET", jwt: studentB.accessToken }
    );
    assert.equal(reReadB.status, 200);
    assert.equal(reReadB.data?.[0]?.full_name, "E2E student-b");
  });

  it("E2E-08: 008 column-level SELECT/UPDATE on couriers blocks private/privileged fields and permits is_online", async (t) => {
    if (cfg.mode !== "e2e") {
      t.skip("Skipped in orphan_cleanup mode");
      return;
    }
    const courierJwt = fixtures.users!.courier!.accessToken;

    const privSelect = await userRest(
      cfg,
      `couriers?id=eq.${fixtures.courierId}&select=date_of_birth,review_note`,
      { method: "GET", jwt: courierJwt }
    );
    assert.equal(privSelect.status, 403);

    const privPatch = await userRest(cfg, `couriers?id=eq.${fixtures.courierId}`, {
      method: "PATCH",
      jwt: courierJwt,
      prefer: "return=representation",
      body: { courier_status: "suspended" },
    });
    assert.equal(privPatch.status, 403);

    const okPatch = await userRest<Array<{ id: string; is_online: boolean }>>(
      cfg,
      `couriers?id=eq.${fixtures.courierId}&select=id,is_online`,
      {
        method: "PATCH",
        jwt: courierJwt,
        prefer: "return=representation",
        body: { is_online: true },
      }
    );
    assert.equal(
      okPatch.status,
      200,
      `Expected HTTP 200 for courier is_online PATCH, got ${okPatch.status} (${extractSafeSupabaseError(
        JSON.stringify(okPatch.data ?? {})
      )})`
    );
    assert.equal(okPatch.data?.[0]?.is_online, true);
  });

  it("E2E-09: Live WS ticket issued for real student JWT upgrades /ws/dashboard and receives state_update", async (t) => {
    if (cfg.mode !== "e2e") {
      t.skip("Skipped in orphan_cleanup mode");
      return;
    }
    const studentJwt = fixtures.users!["student-a"]!.accessToken;
    const ticketResp = await fetch(`${baseUrl}/api/auth/ws-ticket`, {
      method: "POST",
      headers: { Authorization: `Bearer ${studentJwt}` },
    });
    assert.equal(ticketResp.status, 201);
    const issued = (await ticketResp.json()) as {
      ticket: string;
      expiresInSeconds: number;
    };
    assert.equal(issued.expiresInSeconds, 30);
    assert.ok(issued.ticket.length >= 24);

    const wsRes = await connectWsAndAwaitFirstEvent(
      `${wsBaseUrl}/ws/dashboard?ticket=${encodeURIComponent(issued.ticket)}`
    );
    assert.equal(wsRes.opened, true);
    const msg = wsRes.firstMessage as { type?: string } | undefined;
    assert.equal(msg?.type, "state_update");
  });

  it("E2E-10: Replayed ticket, invalid ticket, and raw ?token=<jwt> all close with 4001", async (t) => {
    if (cfg.mode !== "e2e") {
      t.skip("Skipped in orphan_cleanup mode");
      return;
    }
    const studentJwt = fixtures.users!["student-a"]!.accessToken;
    const ticketResp = await fetch(`${baseUrl}/api/auth/ws-ticket`, {
      method: "POST",
      headers: { Authorization: `Bearer ${studentJwt}` },
    });
    assert.equal(ticketResp.status, 201);
    const { ticket } = (await ticketResp.json()) as { ticket: string };

    // First use consumes the single-use ticket
    const first = await connectWsAndAwaitFirstEvent(
      `${wsBaseUrl}/ws/dashboard?ticket=${encodeURIComponent(ticket)}`
    );
    assert.equal((first.firstMessage as { type?: string } | undefined)?.type, "state_update");

    // Replay of the exact same ticket MUST close 4001
    const replay = await connectWsAndAwaitFirstEvent(
      `${wsBaseUrl}/ws/dashboard?ticket=${encodeURIComponent(ticket)}`
    );
    assert.equal(replay.closeCode, 4001);

    // Invalid ticket MUST close 4001
    const invalid = await connectWsAndAwaitFirstEvent(
      `${wsBaseUrl}/ws/dashboard?ticket=not_a_real_ticket_12345`
    );
    assert.equal(invalid.closeCode, 4001);

    // Raw JWT in query string MUST close 4001
    const rawJwt = await connectWsAndAwaitFirstEvent(
      `${wsBaseUrl}/ws/dashboard?token=${encodeURIComponent(studentJwt)}`
    );
    assert.equal(rawJwt.closeCode, 4001);
  });

  it("E2E-11: Expired WS ticket and inactive actor ticket both close with 4001", async (t) => {
    if (cfg.mode !== "e2e") {
      t.skip("Skipped in orphan_cleanup mode");
      return;
    }
    const activeActor: AuthActor = {
      authenticated: true,
      authUserId: fixtures.users!["student-a"]!.authUserId,
      userId: fixtures.users!["student-a"]!.publicUserId,
      role: "student",
      isActive: true,
      authMode: "supabase_jwt",
    };
    const shortLived = issueDashboardWsTicket(activeActor, 50);
    await new Promise((r) => setTimeout(r, 80));
    const expiredRes = await connectWsAndAwaitFirstEvent(
      `${wsBaseUrl}/ws/dashboard?ticket=${encodeURIComponent(shortLived.ticket)}`
    );
    assert.equal(expiredRes.closeCode, 4001);

    const inactiveActor: AuthActor = {
      authenticated: true,
      authUserId: fixtures.users!.inactive!.authUserId,
      userId: fixtures.users!.inactive!.publicUserId,
      role: "student",
      isActive: false,
      authMode: "supabase_jwt",
    };
    const inactiveTicket = issueDashboardWsTicket(inactiveActor, 5_000);
    const inactiveRes = await connectWsAndAwaitFirstEvent(
      `${wsBaseUrl}/ws/dashboard?ticket=${encodeURIComponent(inactiveTicket.ticket)}`
    );
    assert.equal(inactiveRes.closeCode, 4001);
  });

  it("E2E-12: Isolated pre-auth IP rate limit (429 + Retry-After) and auth provider timeout (503)", async (t) => {
    if (cfg.mode !== "e2e") {
      t.skip("Skipped in orphan_cleanup mode");
      return;
    }
    // 12A: Isolated local server with low IP limit on RFC 5737 TEST-NET-3 IP
    const rlApp = createApp({
      disableRateLimit: false,
      trustProxy: 1,
      wsTicketRateLimit: { windowMs: 60_000, ipMax: 2, userMax: 5 },
    });
    await new Promise<void>((resolve) => rlApp.server.listen(0, "127.0.0.1", () => resolve()));
    const rlPort = (rlApp.server.address() as AddressInfo).port;
    try {
      for (let i = 0; i < 2; i++) {
        const r = await fetch(`http://127.0.0.1:${rlPort}/api/auth/ws-ticket`, {
          method: "POST",
          headers: {
            Authorization: "Bearer invalid.jwt.flood",
            "X-Forwarded-For": "203.0.113.240",
          },
        });
        assert.equal(r.status, 401);
      }
      const blocked = await fetch(`http://127.0.0.1:${rlPort}/api/auth/ws-ticket`, {
        method: "POST",
        headers: {
          Authorization: "Bearer invalid.jwt.flood",
          "X-Forwarded-For": "203.0.113.240",
        },
      });
      assert.equal(blocked.status, 429);
      assert.ok(Number(blocked.headers.get("retry-after")) >= 1);
    } finally {
      await new Promise<void>((resolve) => rlApp.server.close(() => resolve()));
    }

    // 12B: Auth provider timeout returns fail-closed AuthProviderUnavailableError (503)
    const hangServer = http.createServer(() => {
      // Intentionally never responds
    });
    await new Promise<void>((resolve) => hangServer.listen(0, "127.0.0.1", () => resolve()));
    const hangPort = (hangServer.address() as AddressInfo).port;
    const savedUrl = process.env.SUPABASE_URL;
    try {
      process.env.SUPABASE_URL = `http://127.0.0.1:${hangPort}`;
      await assert.rejects(
        () => verifySupabaseJwt("any.jwt.value", 100),
        (err: unknown) =>
          err instanceof Error &&
          (err as { statusCode?: number; code?: string }).statusCode === 503 &&
          (err as { code?: string }).code === "AUTH_PROVIDER_UNAVAILABLE"
      );
    } finally {
      process.env.SUPABASE_URL = savedUrl;
      await new Promise<void>((resolve) => hangServer.close(() => resolve()));
    }
  });
});
}
