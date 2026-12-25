import crypto from "node:crypto";
import type { PoolClient } from "pg";
import { getDbPool, withTransaction } from "./pool.js";
import { assertValidOrderTransition, OrderLifecycleStatus } from "./orderLifecycle.js";
import {
  calculateDynamicPrice,
  isAccountUnlocked,
  STUDENT_DELIVERY_FEE_USD,
} from "../pricing.js";
import { HttpError, ORDER_CANCEL_WINDOW_MS } from "../store.js";
import type { AuthActor, AuthRole } from "../middleware/security.js";

const VALID_ROLES = new Set<AuthRole>(["student", "courier", "restaurant", "admin"]);

function timingSafeEqualStr(a: string, b: string): boolean {
  const hA = crypto.createHash("sha256").update(a.trim(), "utf8").digest();
  const hB = crypto.createHash("sha256").update(b.trim(), "utf8").digest();
  return crypto.timingSafeEqual(hA, hB);
}

function isUuid(val: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(val);
}

function cleanTags(raw: string[], removeHalal: boolean): { dietary: string[]; allergens: string[] } {
  const normalized = raw.map((x) => String(x).trim().toLowerCase()).filter(Boolean);
  if (!removeHalal) return { dietary: normalized, allergens: [] };
  const hasHalal = normalized.includes("halal");
  return {
    dietary: hasHalal ? ["halal"] : [],
    allergens: normalized.filter((x) => x !== "halal"),
  };
}

async function insertAudit(
  client: PoolClient,
  entry: {
    actorUserId?: string | null;
    entityType: string;
    entityId: string;
    action: string;
    payload?: Record<string, unknown>;
  }
): Promise<void> {
  await client.query(
    `INSERT INTO public.audit_logs (actor_user_id, entity_type, entity_id, action, payload)
     VALUES ($1, $2, $3, $4, $5::jsonb)`,
    [
      entry.actorUserId && isUuid(entry.actorUserId) ? entry.actorUserId : null,
      entry.entityType,
      entry.entityId,
      entry.action,
      JSON.stringify(entry.payload ?? {}),
    ]
  );
}

function mapPgError(err: unknown): never {
  if (err instanceof HttpError) throw err;
  const pgErr = err as { code?: string; message?: string; constraint?: string };
  if (pgErr?.code === "23505") {
    if (pgErr.constraint?.includes("student_id_code")) {
      throw new HttpError(409, "DUPLICATE_STUDENT_ID", "Bu Student ID allaqachon ro'yxatdan o'tgan.");
    }
    throw new HttpError(409, "DUPLICATE_RECORD", "Bunday yozuv allaqachon mavjud.");
  }
  if (pgErr?.code === "23514" && /Invalid order status transition/i.test(pgErr.message ?? "")) {
    throw new HttpError(409, "INVALID_STATUS_TRANSITION", pgErr.message ?? "Invalid status transition");
  }
  if (pgErr?.code === "22P02") {
    throw new HttpError(400, "INVALID_ID_FORMAT", "Noto'g'ri ID formati.");
  }
  throw err;
}

export class PgMarketplaceRepository {
  async resolveActorByAuthUid(authUserId: string): Promise<AuthActor | null> {
    const pool = getDbPool();
    if (!pool || !isUuid(authUserId)) return null;
    const { rows } = await pool.query<{
      id: string;
      email: string;
      full_name: string;
      role: string;
      is_active: boolean;
    }>(
      `SELECT id, email, full_name, role, is_active
       FROM public.users
       WHERE auth_user_id = $1
       LIMIT 1`,
      [authUserId]
    );
    if (rows.length === 0) return null;
    const u = rows[0];
    const roleRaw = String(u.role ?? "student").toLowerCase() as AuthRole;
    return {
      authenticated: true,
      authUserId,
      userId: u.id,
      email: u.email,
      fullName: u.full_name,
      role: VALID_ROLES.has(roleRaw) ? roleRaw : "student",
      isActive: Boolean(u.is_active),
      authMode: "supabase_jwt",
    };
  }

  private async ensureUserId(client: PoolClient, actor: AuthActor): Promise<string> {
    if (actor.userId && isUuid(actor.userId)) return actor.userId;
    if (!actor.authUserId || !isUuid(actor.authUserId)) {
      throw new HttpError(401, "USER_REQUIRED", "Tasdiqlangan foydalanuvchi kerak.");
    }
    const { rows } = await client.query<{ id: string }>(
      `SELECT id FROM public.users WHERE auth_user_id = $1 LIMIT 1`,
      [actor.authUserId]
    );
    if (rows.length === 0) {
      throw new HttpError(403, "USER_PROFILE_MISSING", "Foydalanuvchi profili bazada topilmadi.");
    }
    return rows[0].id;
  }

  // --------------------------------------------------------------------------
  // STUDENT MANUAL VERIFICATION
  // --------------------------------------------------------------------------
  async getMyStudentProfile(actor: AuthActor) {
    const pool = getDbPool();
    if (!pool) throw new HttpError(503, "DB_UNAVAILABLE", "Database unavailable");
    if (!actor.userId && !actor.authUserId) {
      throw new HttpError(401, "UNAUTHORIZED", "Authentication required");
    }
    const { rows } = await pool.query(
      `SELECT s.id, s.user_id, u.full_name, u.email, s.university_name,
              s.university_email, s.student_id_code, s.dorm_name, s.dorm_room,
              s.verification_method, s.verification_state, s.verification_note,
              s.daily_order_limit, s.meals_rescued, s.total_saved_usd,
              s.verified_at, s.created_at
       FROM public.students s
       JOIN public.users u ON u.id = s.user_id
       WHERE u.auth_user_id = $1
       LIMIT 1`,
      [actor.authUserId]
    );
    if (rows.length === 0) return null;
    const r = rows[0];
    return {
      id: r.id as string,
      userId: r.user_id as string,
      fullName: r.full_name as string,
      email: r.email as string,
      universityName: r.university_name as string,
      universityEmail: (r.university_email as string | null) ?? "",
      studentIdCode: r.student_id_code as string,
      dormName: (r.dorm_name as string | null) ?? "",
      dormRoom: (r.dorm_room as string | null) ?? "",
      verificationMethod: r.verification_method as string,
      status: r.verification_state as "pending" | "verified" | "rejected",
      verificationNote: (r.verification_note as string | null) ?? null,
      dailyOrderLimit: Number(r.daily_order_limit),
      mealsRescued: Number(r.meals_rescued),
      totalSavedUsd: Number(r.total_saved_usd),
      verifiedAt: (r.verified_at as Date | null)?.toISOString() ?? null,
      createdAt: (r.created_at as Date).toISOString(),
    };
  }

  async submitStudentVerification(
    actor: AuthActor,
    input: {
      universityName: string;
      universityEmail?: string;
      studentIdCode: string;
      dormName?: string;
      dormRoom?: string;
    }
  ) {
    try {
      return await withTransaction(async (client) => {
        const userId = await this.ensureUserId(client, actor);
        const normId = input.studentIdCode.trim().toUpperCase();

        // Lock existing student row to prevent verified Student ID tampering
        const existingRes = await client.query<{
          id: string;
          verification_state: string;
          student_id_code: string;
        }>(
          `SELECT id, verification_state, student_id_code
           FROM public.students
           WHERE user_id = $1
           FOR UPDATE`,
          [userId]
        );
        if (
          existingRes.rows.length > 0 &&
          existingRes.rows[0].verification_state === "verified" &&
          actor.role !== "admin"
        ) {
          throw new HttpError(
            403,
            "VERIFIED_STUDENT_ID_LOCKED",
            "Tasdiqlangan Student ID raqamini o'zgartirib bo'lmaydi. O'zgartirish uchun admin bilan bog'laning."
          );
        }

        // Enforce global case-insensitive uniqueness excluding this user's own row
        const dup = await client.query<{ id: string }>(
          `SELECT id FROM public.students
           WHERE UPPER(BTRIM(student_id_code)) = $1 AND user_id <> $2
           LIMIT 1`,
          [normId, userId]
        );
        if (dup.rows.length > 0) {
          throw new HttpError(
            409,
            "DUPLICATE_STUDENT_ID",
            "Bu Student ID boshqa akkauntga bog'langan."
          );
        }

        const { rows } = await client.query(
          `INSERT INTO public.students (
             user_id, university_name, university_email, student_id_code,
             dorm_name, dorm_room, verification_method, verification_state
           )
           VALUES ($1, $2, $3, $4, $5, $6, 'manual_id_review', 'pending')
           ON CONFLICT (user_id) DO UPDATE SET
             university_name = EXCLUDED.university_name,
             university_email = EXCLUDED.university_email,
             student_id_code = EXCLUDED.student_id_code,
             dorm_name = EXCLUDED.dorm_name,
             dorm_room = EXCLUDED.dorm_room,
             verification_method = 'manual_id_review',
             verification_state = 'pending',
             verification_note = NULL,
             verified_by_admin = NULL,
             verified_at = NULL
           RETURNING id, user_id, university_name, university_email, student_id_code,
                     dorm_name, dorm_room, verification_state, created_at`,
          [
            userId,
            input.universityName.trim(),
            input.universityEmail?.trim().toLowerCase() ?? null,
            normId,
            input.dormName?.trim() ?? null,
            input.dormRoom?.trim() ?? null,
          ]
        );
        const st = rows[0];

        await insertAudit(client, {
          actorUserId: userId,
          entityType: "student",
          entityId: st.id as string,
          action: "STUDENT_VERIFICATION_SUBMITTED",
          payload: {
            universityName: input.universityName.trim(),
            studentIdLast4: normId.slice(-4),
            status: "pending",
          },
        });

        return {
          id: st.id as string,
          userId: st.user_id as string,
          universityName: st.university_name as string,
          universityEmail: (st.university_email as string | null) ?? "",
          studentIdCode: st.student_id_code as string,
          dormName: (st.dorm_name as string | null) ?? "",
          dormRoom: (st.dorm_room as string | null) ?? "",
          status: st.verification_state as "pending" | "verified" | "rejected",
          createdAt: (st.created_at as Date).toISOString(),
        };
      });
    } catch (err) {
      mapPgError(err);
    }
  }

  async reviewStudentVerification(
    adminActor: AuthActor,
    studentId: string,
    status: "verified" | "rejected",
    note?: string
  ) {
    if (adminActor.role !== "admin") {
      throw new HttpError(403, "ADMIN_REQUIRED", "Faqat admin talabani tasdiqlay oladi.");
    }
    try {
      return await withTransaction(async (client) => {
        const adminUserId =
          adminActor.userId && isUuid(adminActor.userId) ? adminActor.userId : null;
        const { rows } = await client.query(
          `UPDATE public.students
           SET verification_state = $2::public.verification_status,
               verification_note = $3,
               verified_by_admin = $4,
               verified_at = NOW()
           WHERE id = $1
           RETURNING id, user_id, university_name, student_id_code, verification_state, verified_at`,
          [studentId, status, note?.trim() ?? null, adminUserId]
        );
        if (rows.length === 0) {
          throw new HttpError(404, "STUDENT_NOT_FOUND", "Talaba arizasi topilmadi.");
        }
        const st = rows[0];
        await insertAudit(client, {
          actorUserId: adminUserId,
          entityType: "student",
          entityId: st.id as string,
          action: "STUDENT_VERIFICATION_REVIEWED",
          payload: {
            decision: status,
            note: note?.trim() ?? null,
          },
        });
        return {
          id: st.id as string,
          status: st.verification_state as string,
          verifiedAt: (st.verified_at as Date).toISOString(),
        };
      });
    } catch (err) {
      mapPgError(err);
    }
  }

  async adminUpdateStudentId(
    adminActor: AuthActor,
    studentId: string,
    newStudentIdCode: string,
    note?: string
  ) {
    if (adminActor.role !== "admin") {
      throw new HttpError(403, "ADMIN_REQUIRED", "Faqat admin Student ID ni o'zgartira oladi.");
    }
    try {
      return await withTransaction(async (client) => {
        const adminUserId =
          adminActor.userId && isUuid(adminActor.userId) ? adminActor.userId : null;
        const normId = newStudentIdCode.trim().toUpperCase();
        const found = await client.query<{ id: string; user_id: string; student_id_code: string }>(
          `SELECT id, user_id, student_id_code FROM public.students WHERE id = $1 FOR UPDATE`,
          [studentId]
        );
        if (found.rows.length === 0) {
          throw new HttpError(404, "STUDENT_NOT_FOUND", "Talaba topilmadi.");
        }
        const dup = await client.query(
          `SELECT id FROM public.students WHERE UPPER(BTRIM(student_id_code)) = $1 AND id <> $2 LIMIT 1`,
          [normId, studentId]
        );
        if (dup.rows.length > 0) {
          throw new HttpError(409, "DUPLICATE_STUDENT_ID", "Bu Student ID boshqa talabaga biriktirilgan.");
        }
        const oldCode = found.rows[0].student_id_code;
        await client.query(`UPDATE public.students SET student_id_code = $2 WHERE id = $1`, [
          studentId,
          normId,
        ]);
        await insertAudit(client, {
          actorUserId: adminUserId,
          entityType: "student",
          entityId: studentId,
          action: "ADMIN_STUDENT_ID_UPDATED",
          payload: { oldCodeLast4: oldCode.slice(-4), newCodeLast4: normId.slice(-4), note: note ?? null },
        });
        return { id: studentId, studentIdCode: normId };
      });
    } catch (err) {
      mapPgError(err);
    }
  }

  // --------------------------------------------------------------------------
  // DISPUTES & COURIER ADMIN OPERATIONS (POSTGRESQL + AUDIT LOGS)
  // --------------------------------------------------------------------------
  async resolveDispute(
    adminActor: AuthActor,
    disputeId: string,
    decision: "dismiss" | "approve_appeal" | "uphold",
    note?: string
  ) {
    if (adminActor.role !== "admin") {
      throw new HttpError(403, "ADMIN_REQUIRED", "Faqat admin nizolarni hal qila oladi.");
    }
    try {
      return await withTransaction(async (client) => {
        const adminUserId =
          adminActor.userId && isUuid(adminActor.userId) ? adminActor.userId : null;
        const found = await client.query(
          `SELECT * FROM public.complaints WHERE id = $1 FOR UPDATE`,
          [disputeId]
        );
        if (found.rows.length === 0) {
          throw new HttpError(404, "DISPUTE_NOT_FOUND", "Shikoyat topilmadi.");
        }
        const status = decision === "uphold" ? "upheld" : "dismissed";
        const appealState = decision === "approve_appeal" ? "approved" : decision === "uphold" ? "rejected" : "none";
        const updated = await client.query(
          `UPDATE public.complaints
           SET status = $2,
               appeal_state = $3::public.appeal_status,
               reviewed_by_admin = $4,
               resolution_note = $5,
               resolved_at = NOW()
           WHERE id = $1
           RETURNING id, order_id, status, appeal_state, resolution_note, resolved_at`,
          [disputeId, status, appealState, adminUserId, note?.trim() ?? null]
        );
        await insertAudit(client, {
          actorUserId: adminUserId,
          entityType: "complaint",
          entityId: disputeId,
          action: "DISPUTE_RESOLVED",
          payload: { decision, status, appealState, note: note?.trim() ?? null },
        });
        const row = updated.rows[0];
        return {
          id: row.id as string,
          orderId: row.order_id as string,
          status: row.status as string,
          appealState: row.appeal_state as string,
          resolutionNote: (row.resolution_note as string | null) ?? null,
          resolvedAt: (row.resolved_at as Date).toISOString(),
        };
      });
    } catch (err) {
      mapPgError(err);
    }
  }

  async simulateCourierBreach(
    adminActor: AuthActor,
    courierId: string,
    debtUsd: number,
    reason?: string
  ) {
    if (adminActor.role !== "admin") {
      throw new HttpError(403, "ADMIN_REQUIRED", "Admin huquqi talab qilinadi.");
    }
    try {
      return await withTransaction(async (client) => {
        const adminUserId =
          adminActor.userId && isUuid(adminActor.userId) ? adminActor.userId : null;
        const found = await client.query<{ id: string; user_id: string }>(
          `SELECT id, user_id FROM public.couriers WHERE id = $1 FOR UPDATE`,
          [courierId]
        );
        if (found.rows.length === 0) {
          throw new HttpError(404, "COURIER_NOT_FOUND", "Kuryer topilmadi.");
        }
        const safeDebt = Math.max(0.01, Math.min(1000, Number(debtUsd.toFixed(2))));
        await client.query(`UPDATE public.couriers SET is_online = FALSE WHERE id = $1`, [courierId]);
        const updatedUser = await client.query(
          `UPDATE public.users
           SET unpaid_debt = unpaid_debt + $2,
               suspended_until = NOW() + INTERVAL '180 days',
               suspension_reason = $3,
               updated_at = NOW()
           WHERE id = $1
           RETURNING unpaid_debt, suspended_until`,
          [found.rows[0].user_id, safeDebt, reason?.trim() || "Policy breach recorded by admin"]
        );
        await insertAudit(client, {
          actorUserId: adminUserId,
          entityType: "courier",
          entityId: courierId,
          action: "COURIER_BREACH_RECORDED",
          payload: { addedDebtUsd: safeDebt, totalDebtUsd: Number(updatedUser.rows[0].unpaid_debt) },
        });
        return {
          id: courierId,
          isOnline: false,
          unpaidDebtUsd: Number(updatedUser.rows[0].unpaid_debt),
          suspendedUntil: (updatedUser.rows[0].suspended_until as Date).toISOString(),
        };
      });
    } catch (err) {
      mapPgError(err);
    }
  }

  async payCourierDebt(adminActor: AuthActor, courierId: string) {
    if (adminActor.role !== "admin") {
      throw new HttpError(403, "ADMIN_REQUIRED", "Admin huquqi talab qilinadi.");
    }
    try {
      return await withTransaction(async (client) => {
        const adminUserId =
          adminActor.userId && isUuid(adminActor.userId) ? adminActor.userId : null;
        const found = await client.query<{ id: string; user_id: string; unpaid_debt: string }>(
          `SELECT c.id, c.user_id, u.unpaid_debt
           FROM public.couriers c
           JOIN public.users u ON u.id = c.user_id
           WHERE c.id = $1
           FOR UPDATE OF u`,
          [courierId]
        );
        if (found.rows.length === 0) {
          throw new HttpError(404, "COURIER_NOT_FOUND", "Kuryer topilmadi.");
        }
        const paid = Number(found.rows[0].unpaid_debt);
        await client.query(
          `UPDATE public.users SET unpaid_debt = 0, updated_at = NOW() WHERE id = $1`,
          [found.rows[0].user_id]
        );
        if (paid > 0) {
          await client.query(
            `INSERT INTO public.transactions (user_id, tx_type, amount_usd, direction, note)
             VALUES ($1, 'courier_debt_settlement', $2, 'credit', 'Debt settled by admin')`,
            [found.rows[0].user_id, paid]
          );
        }
        await insertAudit(client, {
          actorUserId: adminUserId,
          entityType: "courier",
          entityId: courierId,
          action: "COURIER_DEBT_SETTLED",
          payload: { settledUsd: paid },
        });
        return { id: courierId, unpaidDebtUsd: 0, settledUsd: paid };
      });
    } catch (err) {
      mapPgError(err);
    }
  }

  async resetCourierLock(adminActor: AuthActor, courierId: string) {
    if (adminActor.role !== "admin") {
      throw new HttpError(403, "ADMIN_REQUIRED", "Admin huquqi talab qilinadi.");
    }
    try {
      return await withTransaction(async (client) => {
        const adminUserId =
          adminActor.userId && isUuid(adminActor.userId) ? adminActor.userId : null;
        const found = await client.query<{ id: string; user_id: string }>(
          `SELECT id, user_id FROM public.couriers WHERE id = $1 FOR UPDATE`,
          [courierId]
        );
        if (found.rows.length === 0) {
          throw new HttpError(404, "COURIER_NOT_FOUND", "Kuryer topilmadi.");
        }
        await client.query(
          `UPDATE public.users
           SET unpaid_debt = 0,
               suspended_until = NULL,
               suspension_reason = NULL,
               updated_at = NOW()
           WHERE id = $1`,
          [found.rows[0].user_id]
        );
        await insertAudit(client, {
          actorUserId: adminUserId,
          entityType: "courier",
          entityId: courierId,
          action: "COURIER_LOCK_RESET",
          payload: {},
        });
        return { id: courierId, unpaidDebtUsd: 0, suspendedUntil: null };
      });
    } catch (err) {
      mapPgError(err);
    }
  }

  // --------------------------------------------------------------------------
  // PERSISTENT IDEMPOTENCY, PAYMENTS, REFUNDS, PAYOUTS & GATEWAY WEBHOOKS
  // --------------------------------------------------------------------------
  private async readIdem(
    client: PoolClient,
    key: string
  ): Promise<{ status: number; body: Record<string, unknown> } | null> {
    if (!key) return null;
    const { rows } = await client.query<{ response_status: number; response_body: Record<string, unknown> }>(
      `SELECT response_status, response_body FROM public.idempotency_keys WHERE key = $1 LIMIT 1`,
      [key]
    );
    if (rows.length === 0) return null;
    return { status: rows[0].response_status, body: rows[0].response_body };
  }

  private async saveIdem(
    client: PoolClient,
    key: string,
    scope: string,
    status: number,
    body: Record<string, unknown>
  ): Promise<void> {
    if (!key) return;
    await client.query(
      `INSERT INTO public.idempotency_keys (key, scope, response_status, response_body)
       VALUES ($1, $2, $3, $4::jsonb)
       ON CONFLICT (key) DO NOTHING`,
      [key, scope, status, JSON.stringify(body)]
    );
  }

  async getPaymentsSummary() {
    const pool = getDbPool();
    if (!pool) throw new HttpError(503, "DB_UNAVAILABLE", "Database unavailable");
    const [payRes, payoutRes] = await Promise.all([
      pool.query(
        `SELECT p.*, o.order_code, o.restaurant_id
         FROM public.payments p
         JOIN public.orders o ON o.id = p.order_id
         ORDER BY p.created_at DESC
         LIMIT 200`
      ),
      pool.query(`SELECT * FROM public.payouts ORDER BY created_at DESC LIMIT 50`),
    ]);
    const unsettledPendingUsd = payRes.rows
      .filter((p) => p.status !== "refunded" && !p.payout_batch_id)
      .reduce((acc, p) => acc + Math.max(0, Number(p.amount_usd) - Number(p.refunded_amount_usd ?? 0)), 0);
    return {
      payments: payRes.rows.map((p) => ({
        id: p.id as string,
        orderId: p.order_id as string,
        orderCode: p.order_code as string,
        provider: p.provider as string,
        providerTxId: (p.provider_tx_id as string | null) ?? "",
        grossAmountUsd: Number(p.amount_usd),
        refundedAmountUsd: Number(p.refunded_amount_usd ?? 0),
        payoutBatchId: (p.payout_batch_id as string | null) ?? null,
        webhookVerified: Boolean(p.webhook_verified),
        status: p.status as string,
        createdAt: (p.created_at as Date).toISOString(),
      })),
      payouts: payoutRes.rows.map((b) => ({
        id: b.id as string,
        totalNetPayoutUsd: Number(b.net_amount_usd),
        status: b.status as string,
        scheduledFor: (b.scheduled_for as Date).toISOString(),
        paidAt: b.paid_at ? (b.paid_at as Date).toISOString() : null,
      })),
      unsettledPendingUsd: Math.round(unsettledPendingUsd * 100) / 100,
    };
  }

  async refundOrder(
    adminActor: AuthActor,
    orderIdOrCode: string,
    reason: string,
    amountUsd?: number,
    idempotencyKey?: string
  ) {
    if (adminActor.role !== "admin") {
      throw new HttpError(403, "ADMIN_REQUIRED", "Admin huquqi talab qilinadi.");
    }
    try {
      return await withTransaction(async (client) => {
        const scopedKey = idempotencyKey ? `refund:${orderIdOrCode}:${idempotencyKey}` : "";
        if (scopedKey) {
          const cached = await this.readIdem(client, scopedKey);
          if (cached) return { ...cached.body, idempotentReplay: true };
        }
        const adminUserId =
          adminActor.userId && isUuid(adminActor.userId) ? adminActor.userId : null;

        const ordRes = await client.query(
          `SELECT * FROM public.orders WHERE id::text = $1 OR order_code = $1 FOR UPDATE`,
          [orderIdOrCode]
        );
        if (ordRes.rows.length === 0) {
          throw new HttpError(404, "ORDER_NOT_FOUND", "Buyurtma topilmadi.");
        }
        const ord = ordRes.rows[0];
        const payRes = await client.query(
          `SELECT * FROM public.payments WHERE order_id = $1 FOR UPDATE`,
          [ord.id]
        );
        if (payRes.rows.length === 0) {
          throw new HttpError(404, "PAYMENT_NOT_FOUND", "To'lov yozuvi topilmadi.");
        }
        const pay = payRes.rows[0];
        const gross = Number(pay.amount_usd);
        const alreadyRefunded = Number(pay.refunded_amount_usd ?? 0);
        const remaining = Math.round((gross - alreadyRefunded) * 100) / 100;
        if (remaining <= 0 || pay.status === "refunded") {
          throw new HttpError(409, "ALREADY_REFUNDED", "Bu buyurtma allaqachon to'liq qaytarilgan.");
        }

        const refundAmt =
          amountUsd !== undefined ? Math.round(amountUsd * 100) / 100 : remaining;
        if (refundAmt <= 0 || refundAmt > remaining + 0.001) {
          throw new HttpError(
            409,
            "REFUND_EXCEEDS_PAID",
            `Qaytarish summasi qolgan to'lovdan ($${remaining.toFixed(2)}) oshmasligi kerak.`
          );
        }

        const newTotalRefunded = Math.round((alreadyRefunded + refundAmt) * 100) / 100;
        const isFull = newTotalRefunded >= gross - 0.001;

        await client.query(
          `INSERT INTO public.refunds (order_id, payment_id, amount_usd, reason, status, approved_by_admin)
           VALUES ($1, $2, $3, $4, 'completed', $5)`,
          [ord.id, pay.id, refundAmt, reason, adminUserId]
        );
        await client.query(
          `UPDATE public.payments
           SET refunded_amount_usd = $2,
               status = CASE WHEN $3 THEN 'refunded' ELSE status END,
               updated_at = NOW()
           WHERE id = $1`,
          [pay.id, newTotalRefunded, isFull]
        );
        if (isFull && ord.status !== "refunded" && ord.status !== "cancelled") {
          if (["delivered", "disputed"].includes(String(ord.status))) {
            await client.query(
              `UPDATE public.orders SET status = 'refunded'::public.order_status, escrow_state = 'refunded'::public.escrow_status WHERE id = $1`,
              [ord.id]
            );
          } else {
            await client.query(
              `UPDATE public.orders SET escrow_state = 'refunded'::public.escrow_status WHERE id = $1`,
              [ord.id]
            );
          }
        }
        await client.query(
          `INSERT INTO public.transactions (user_id, restaurant_id, order_id, tx_type, amount_usd, direction, note)
           VALUES ($1, $2, $3, 'admin_refund', $4, 'debit', $5)`,
          [adminUserId, ord.restaurant_id, ord.id, refundAmt, reason]
        );
        await insertAudit(client, {
          actorUserId: adminUserId,
          entityType: "order",
          entityId: ord.id as string,
          action: isFull ? "ORDER_REFUNDED" : "ORDER_PARTIAL_REFUND",
          payload: { orderCode: ord.order_code, refundAmt, newTotalRefunded, reason },
        });

        const result = {
          id: ord.id as string,
          orderCode: ord.order_code as string,
          refundedAmountUsd: newTotalRefunded,
          status: isFull ? "refunded" : String(ord.status),
          idempotentReplay: false,
        };
        if (scopedKey) {
          await this.saveIdem(client, scopedKey, "refund", 200, result);
        }
        return result;
      });
    } catch (err) {
      mapPgError(err);
    }
  }

  async executeSundayPayout(adminActor: AuthActor, idempotencyKey?: string) {
    if (adminActor.role !== "admin") {
      throw new HttpError(403, "ADMIN_REQUIRED", "Admin huquqi talab qilinadi.");
    }
    try {
      return await withTransaction(async (client) => {
        // Advisory lock serializes concurrent payout executions strictly
        await client.query(`SELECT pg_advisory_xact_lock(7741001)`);

        const scopedKey = idempotencyKey ? `payout:${idempotencyKey}` : "";
        if (scopedKey) {
          const cached = await this.readIdem(client, scopedKey);
          if (cached) return { ...cached.body, idempotentReplay: true };
        }
        const adminUserId =
          adminActor.userId && isUuid(adminActor.userId) ? adminActor.userId : null;

        const unsettled = await client.query<{
          id: string;
          amount_usd: string;
          refunded_amount_usd: string;
        }>(
          `SELECT id, amount_usd, refunded_amount_usd
           FROM public.payments
           WHERE status <> 'refunded' AND payout_batch_id IS NULL
           FOR UPDATE`
        );
        const totalNet = Math.round(
          unsettled.rows.reduce(
            (sum, p) => sum + Math.max(0, Number(p.amount_usd) - Number(p.refunded_amount_usd ?? 0)),
            0
          ) * 100
        ) / 100;

        if (unsettled.rows.length === 0 || totalNet <= 0) {
          throw new HttpError(
            409,
            "NO_UNSETTLED_PAYOUT",
            "Hisob-kitob uchun kutilayotgan balans mavjud emas."
          );
        }

        const payoutRes = await client.query(
          `INSERT INTO public.payouts (
             recipient_type, period_start, period_end,
             gross_amount_usd, commission_usd, net_amount_usd,
             status, scheduled_for, paid_at
           )
           VALUES (
             'restaurant', CURRENT_DATE - 7, CURRENT_DATE,
             $1, 0, $1, 'executed', NOW(), NOW()
           )
           RETURNING *`,
          [totalNet]
        );
        const payout = payoutRes.rows[0];
        const payIds = unsettled.rows.map((r) => r.id);
        await client.query(
          `UPDATE public.payments
           SET payout_batch_id = $2, updated_at = NOW()
           WHERE id = ANY($1::uuid[])`,
          [payIds, payout.id]
        );
        await insertAudit(client, {
          actorUserId: adminUserId,
          entityType: "payout",
          entityId: payout.id as string,
          action: "SUNDAY_PAYOUT_EXECUTED",
          payload: { paymentCount: payIds.length, totalNetPayoutUsd: totalNet },
        });

        const result = {
          payout: {
            id: payout.id as string,
            totalNetPayoutUsd: totalNet,
            paymentCount: payIds.length,
            status: "executed",
          },
          idempotentReplay: false,
        };
        if (scopedKey) {
          await this.saveIdem(client, scopedKey, "payout", 200, result);
        }
        return result;
      });
    } catch (err) {
      mapPgError(err);
    }
  }

  async checkGatewayOrder(orderCode: string, amountUsd?: number) {
    const pool = getDbPool();
    if (!pool) throw new HttpError(503, "DB_UNAVAILABLE", "Database unavailable");
    const clean = orderCode.trim();
    if (!clean) {
      throw new HttpError(400, "INVALID_ORDER_CODE", "Order code is required.");
    }
    const { rows } = await pool.query(
      `SELECT id, order_code, total_paid_usd, status
       FROM public.orders
       WHERE order_code = $1
       LIMIT 1`,
      [clean]
    );
    if (rows.length === 0) {
      throw new HttpError(404, "ORDER_NOT_FOUND", `Buyurtma topilmadi: ${clean}`);
    }
    const ord = rows[0];
    if (["cancelled", "expired", "refunded"].includes(String(ord.status))) {
      throw new HttpError(409, "ORDER_NOT_PAYABLE", `Buyurtma to'lov uchun yaroqsiz holatda: ${String(ord.status)}`);
    }
    const totalPaidUsd = Number(ord.total_paid_usd);
    if (amountUsd !== undefined && Math.abs(totalPaidUsd - amountUsd) > 0.02) {
      throw new HttpError(
        400,
        "AMOUNT_MISMATCH",
        `To'lov summasi mos kelmadi (kutilgan $${totalPaidUsd.toFixed(2)}, kelgan $${amountUsd.toFixed(2)}).`
      );
    }
    return {
      orderId: ord.id as string,
      orderCode: ord.order_code as string,
      totalPaidUsd,
      status: ord.status as string,
    };
  }

  async searchActiveBatches(maxBudgetUsd: number, query?: string) {
    const pool = getDbPool();
    if (!pool) throw new HttpError(503, "DB_UNAVAILABLE", "Database unavailable");
    const budget = Number.isFinite(maxBudgetUsd) && maxBudgetUsd > 0 ? maxBudgetUsd : 10;
    const kw = (query ?? "").trim().toLowerCase();
    const { rows } = await pool.query(
      `SELECT b.*, r.name AS restaurant_name, r.distance_km, r.freshness_score, r.verified_fresh
       FROM public.food_batches b
       JOIN public.restaurants r ON r.id = b.restaurant_id
       WHERE b.status = 'active'
         AND b.remaining_qty > 0
         AND b.expires_at > NOW()
         AND b.pickup_window_end > NOW()
       ORDER BY b.created_at DESC
       LIMIT 50`
    );
    return rows
      .map((r) => this.formatBatchRow(r))
      .filter((m) => {
        if (m.currentPrice > budget) return false;
        if (!kw) return true;
        return (
          m.title.toLowerCase().includes(kw) ||
          m.restaurantName.toLowerCase().includes(kw) ||
          m.storageType.toLowerCase().includes(kw)
        );
      });
  }

  async findOrderIdByCodeOrId(orderIdOrCode: string): Promise<string | null> {
    const pool = getDbPool();
    if (!pool) return null;
    const clean = orderIdOrCode.trim();
    if (!clean) return null;
    const { rows } = await pool.query<{ id: string }>(
      `SELECT id FROM public.orders WHERE id::text = $1 OR UPPER(order_code) = UPPER($1) LIMIT 1`,
      [clean]
    );
    return rows.length > 0 ? rows[0].id : null;
  }

  async processGatewayWebhook(
    provider: "payme" | "click",
    payload: { orderCode: string; action: "confirm" | "cancel"; txId: string; amountUsd?: number }
  ) {
    try {
      return await withTransaction(async (client) => {
        const cleanOrderCode = payload.orderCode.trim();
        const cleanTxId = payload.txId.trim();
        if (!cleanOrderCode || !cleanTxId) {
          throw new HttpError(400, "INVALID_WEBHOOK_PAYLOAD", "orderCode and txId are required.");
        }

        const idemKey = `webhook:${provider}:${cleanTxId}:${payload.action}`;
        const cached = await this.readIdem(client, idemKey);
        if (cached) {
          const prev = cached.body as {
            ok?: boolean;
            provider?: "payme" | "click";
            orderCode?: string;
            txId?: string;
            action?: "confirm" | "cancel";
          };
          return {
            ok: Boolean(prev.ok ?? true),
            provider: prev.provider ?? provider,
            orderCode: String(prev.orderCode ?? cleanOrderCode),
            txId: String(prev.txId ?? cleanTxId),
            action: prev.action ?? payload.action,
            idempotentReplay: true,
          };
        }

        const ordRes = await client.query(
          `SELECT * FROM public.orders WHERE order_code = $1 OR id::text = $1 FOR UPDATE`,
          [cleanOrderCode]
        );
        if (ordRes.rows.length === 0) {
          throw new HttpError(404, "ORDER_NOT_FOUND", `Buyurtma topilmadi: ${cleanOrderCode}`);
        }
        const ord = ordRes.rows[0];
        const expectedAmount = Number(ord.total_paid_usd);
        if (
          payload.amountUsd !== undefined &&
          Math.abs(Number(payload.amountUsd) - expectedAmount) > 0.01
        ) {
          throw new HttpError(
            400,
            "AMOUNT_MISMATCH",
            `To'lov summasi mos kelmadi (kutilgan $${expectedAmount.toFixed(2)}, kelgan $${Number(payload.amountUsd).toFixed(2)}).`
          );
        }

        const payRes = await client.query(
          `SELECT * FROM public.payments WHERE order_id = $1 FOR UPDATE`,
          [ord.id]
        );
        if (payRes.rows.length === 0) {
          throw new HttpError(404, "PAYMENT_NOT_FOUND", "Payment yozuvi topilmadi.");
        }
        const pay = payRes.rows[0];

        if (payload.action === "cancel") {
          await client.query(
            `UPDATE public.payments
             SET provider = $2, provider_tx_id = $3, webhook_verified = TRUE,
                 status = 'refunded', refunded_amount_usd = amount_usd, updated_at = NOW()
             WHERE id = $1`,
            [pay.id, provider, cleanTxId]
          );
          if (!["cancelled", "expired", "refunded"].includes(String(ord.status))) {
            await client.query(
              `UPDATE public.orders SET escrow_state = 'refunded'::public.escrow_status WHERE id = $1`,
              [ord.id]
            );
          }
        } else {
          await client.query(
            `UPDATE public.payments
             SET provider = $2, provider_tx_id = $3, webhook_verified = TRUE,
                 status = CASE WHEN status = 'released' THEN 'released' ELSE 'held' END,
                 updated_at = NOW()
             WHERE id = $1`,
            [pay.id, provider, cleanTxId]
          );
          if (["pending_payment", "reserved"].includes(String(ord.status))) {
            await client.query(
              `UPDATE public.orders SET status = 'confirmed'::public.order_status WHERE id = $1`,
              [ord.id]
            );
          }
        }

        await client.query(
          `INSERT INTO public.transactions (restaurant_id, order_id, tx_type, amount_usd, direction, note)
           VALUES ($1, $2, $3, $4, $5, $6)`,
          [
            ord.restaurant_id,
            ord.id,
            `${provider}_webhook_${payload.action}`,
            expectedAmount,
            payload.action === "cancel" ? "debit" : "credit",
            `tx=${cleanTxId}`,
          ]
        );
        await insertAudit(client, {
          actorUserId: null,
          entityType: "payment",
          entityId: pay.id as string,
          action: `${provider.toUpperCase()}_WEBHOOK_${payload.action.toUpperCase()}`,
          payload: { orderCode: ord.order_code, txId: cleanTxId, amountUsd: expectedAmount },
        });

        const out = {
          ok: true,
          provider,
          orderCode: ord.order_code as string,
          txId: cleanTxId,
          action: payload.action,
          idempotentReplay: false,
        };
        await this.saveIdem(client, idemKey, `${provider}_webhook`, 200, out);
        return out;
      });
    } catch (err) {
      mapPgError(err);
    }
  }

  // --------------------------------------------------------------------------
  // RESTAURANT OWNERSHIP & BATCH MANAGEMENT
  // --------------------------------------------------------------------------
  async publishBatch(
    actor: AuthActor,
    input: {
      restaurantId?: string;
      title: string;
      quantity: number;
      originalPrice: number;
      minPrice?: number;
      minutesUntilClose: number;
      storageType: "hot" | "chilled" | "bakery" | "ambient";
      dietaryTags: string[];
      allergens: string[];
      sourceChannel: "voice_ai" | "merchant_web";
    }
  ) {
    if (actor.role !== "restaurant" && actor.role !== "admin") {
      throw new HttpError(403, "FORBIDDEN", "Faqat restoran yoki admin taom joylay oladi.");
    }
    try {
      return await withTransaction(async (client) => {
        const userId =
          actor.role === "admin" && actor.userId && isUuid(actor.userId)
            ? actor.userId
            : await this.ensureUserId(client, actor);

        let targetRestaurantId: string;
        if (actor.role === "restaurant") {
          const ownedRes = await client.query<{ id: string }>(
            `SELECT id FROM public.restaurants WHERE owner_user_id = $1 ORDER BY created_at ASC`,
            [userId]
          );
          if (ownedRes.rows.length === 0) {
            throw new HttpError(403, "NO_OWNED_RESTAURANT", "Akkauntingizga biriktirilgan restoran topilmadi.");
          }
          const ownedIds = new Set(ownedRes.rows.map((r) => r.id));
          if (input.restaurantId && !ownedIds.has(input.restaurantId)) {
            throw new HttpError(
              403,
              "FORBIDDEN_RESTAURANT_OWNERSHIP",
              "Siz boshqa restoran nomidan taom joylay olmaysiz."
            );
          }
          targetRestaurantId = input.restaurantId && ownedIds.has(input.restaurantId)
            ? input.restaurantId
            : ownedRes.rows[0].id;
        } else {
          if (!input.restaurantId) {
            throw new HttpError(400, "RESTAURANT_ID_REQUIRED", "Admin uchun restaurantId majburiy.");
          }
          const exists = await client.query<{ id: string }>(
            `SELECT id FROM public.restaurants WHERE id = $1 LIMIT 1`,
            [input.restaurantId]
          );
          if (exists.rows.length === 0) {
            throw new HttpError(404, "RESTAURANT_NOT_FOUND", "Restoran topilmadi.");
          }
          targetRestaurantId = exists.rows[0].id;
        }

        const orig = Number(input.originalPrice.toFixed(2));
        const min = Math.min(orig, Number((input.minPrice ?? orig * 0.3).toFixed(2)));
        const windowMin = Math.max(10, Math.min(720, input.minutesUntilClose));
        const migrated = cleanTags(input.allergens, true);
        const dietaryTags = Array.from(
          new Set([...cleanTags(input.dietaryTags, false).dietary, ...migrated.dietary])
        );

        const { rows } = await client.query(
          `INSERT INTO public.food_batches (
             restaurant_id, title, storage_type, dietary_tags, allergens,
             cooked_at, expires_at, pickup_window_start, pickup_window_end,
             original_price_usd, min_price_usd, initial_qty, remaining_qty,
             source_channel, status
           )
           VALUES (
             $1, $2, $3::public.storage_condition, $4::text[], $5::text[],
             NOW() - INTERVAL '30 minutes',
             NOW() + make_interval(mins => $6),
             NOW(),
             NOW() + make_interval(mins => $7),
             $8, $9, $10, $10, $11, 'active'
           )
           RETURNING *`,
          [
            targetRestaurantId,
            input.title.trim(),
            input.storageType,
            dietaryTags,
            migrated.allergens,
            windowMin + 45,
            windowMin,
            orig,
            min,
            input.quantity,
            input.sourceChannel,
          ]
        );
        const b = rows[0];
        await insertAudit(client, {
          actorUserId: userId,
          entityType: "food_batch",
          entityId: b.id as string,
          action: "BATCH_PUBLISHED",
          payload: {
            restaurantId: targetRestaurantId,
            title: b.title,
            quantity: input.quantity,
          },
        });
        return this.formatBatchRow(b);
      });
    } catch (err) {
      mapPgError(err);
    }
  }

  async updateBatch(
    actor: AuthActor,
    batchId: string,
    patch: { title?: string; remainingQty?: number; status?: string }
  ) {
    if (actor.role !== "restaurant" && actor.role !== "admin") {
      throw new HttpError(403, "FORBIDDEN", "Faqat restoran yoki admin taomni o'zgartira oladi.");
    }
    try {
      return await withTransaction(async (client) => {
        const userId =
          actor.role === "admin" && actor.userId && isUuid(actor.userId)
            ? actor.userId
            : await this.ensureUserId(client, actor);

        const found = await client.query<{
          id: string;
          restaurant_id: string;
          owner_user_id: string;
          title: string;
          remaining_qty: number;
          initial_qty: number;
          status: string;
        }>(
          `SELECT b.id, b.restaurant_id, r.owner_user_id, b.title, b.remaining_qty, b.initial_qty, b.status
           FROM public.food_batches b
           JOIN public.restaurants r ON r.id = b.restaurant_id
           WHERE b.id = $1
           FOR UPDATE OF b`,
          [batchId]
        );
        if (found.rows.length === 0) {
          throw new HttpError(404, "BATCH_NOT_FOUND", "Taom topilmadi.");
        }
        const batch = found.rows[0];
        if (actor.role !== "admin" && batch.owner_user_id !== userId) {
          throw new HttpError(
            403,
            "FORBIDDEN_RESTAURANT_OWNERSHIP",
            "Siz boshqa restoranning taomini o'zgartira olmaysiz."
          );
        }

        const nextTitle = patch.title ?? batch.title;
        const nextQty =
          patch.remainingQty !== undefined
            ? Math.min(batch.initial_qty, Math.max(0, patch.remainingQty))
            : batch.remaining_qty;
        const nextStatus = patch.status ?? (nextQty === 0 ? "sold_out" : batch.status);

        const { rows } = await client.query(
          `UPDATE public.food_batches
           SET title = $2, remaining_qty = $3, status = $4
           WHERE id = $1
           RETURNING *`,
          [batchId, nextTitle, nextQty, nextStatus]
        );
        await insertAudit(client, {
          actorUserId: userId,
          entityType: "food_batch",
          entityId: batchId,
          action: "BATCH_UPDATED",
          payload: { title: nextTitle, remainingQty: nextQty, status: nextStatus },
        });
        return this.formatBatchRow(rows[0]);
      });
    } catch (err) {
      mapPgError(err);
    }
  }

  // --------------------------------------------------------------------------
  // COURIER OWNERSHIP & CONCURRENCY-SAFE ORDER ACCEPT
  // --------------------------------------------------------------------------
  async getMyCourierProfile(actor: AuthActor) {
    const pool = getDbPool();
    if (!pool) throw new HttpError(503, "DB_UNAVAILABLE", "Database unavailable");
    const { rows } = await pool.query(
      `SELECT c.*, u.full_name, u.suspended_until, u.unpaid_debt
       FROM public.couriers c
       JOIN public.users u ON u.id = c.user_id
       WHERE u.auth_user_id = $1
       LIMIT 1`,
      [actor.authUserId]
    );
    if (rows.length === 0) return null;
    const c = rows[0];
    return {
      id: c.id as string,
      userId: c.user_id as string,
      name: c.full_name as string,
      isOnline: Boolean(c.is_online),
      transportMode: c.transport_mode as string,
      currentZone: c.current_zone as string,
      trustTier: Number(c.trust_tier),
      maxBatchSize: Number(c.max_batch_size),
      completedDeliveries: Number(c.completed_deliveries),
      ratingAvg: Number(c.rating_avg),
      agreementAcceptedAt: (c.courier_agreement_accepted_at as Date | null)?.toISOString() ?? null,
      rollingReserveUsd: Number(c.rolling_reserve_usd),
      totalEarningsUsd: Number(c.total_earnings_usd),
      suspendedUntil: (c.suspended_until as Date | null)?.toISOString() ?? null,
      unpaidDebtUsd: Number(c.unpaid_debt),
    };
  }

  async toggleCourierOnline(actor: AuthActor, courierId: string) {
    try {
      return await withTransaction(async (client) => {
        const userId = await this.ensureUserId(client, actor);
        const { rows } = await client.query(
          `SELECT c.id, c.user_id, c.is_online, c.courier_agreement_accepted_at,
                  u.suspended_until, u.unpaid_debt
           FROM public.couriers c
           JOIN public.users u ON u.id = c.user_id
           WHERE c.id = $1
           FOR UPDATE OF c`,
          [courierId]
        );
        if (rows.length === 0) {
          throw new HttpError(404, "COURIER_NOT_FOUND", "Kuryer profili topilmadi.");
        }
        const c = rows[0];
        if (actor.role !== "admin" && c.user_id !== userId) {
          throw new HttpError(
            403,
            "FORBIDDEN_COURIER_OWNERSHIP",
            "Siz boshqa kuryer profilini boshqara olmaysiz."
          );
        }
        const nextOnline = !Boolean(c.is_online);
        if (nextOnline) {
          const access = isAccountUnlocked(
            c.suspended_until ? (c.suspended_until as Date).toISOString() : null,
            Number(c.unpaid_debt)
          );
          if (!access.unlocked) {
            throw new HttpError(403, "COURIER_LOCKED", access.reason);
          }
          if (!c.courier_agreement_accepted_at) {
            throw new HttpError(409, "AGREEMENT_REQUIRED", "Avval kuryer kelishuvini tasdiqlang.");
          }
        }
        await client.query(`UPDATE public.couriers SET is_online = $2 WHERE id = $1`, [
          courierId,
          nextOnline,
        ]);
        await insertAudit(client, {
          actorUserId: userId,
          entityType: "courier",
          entityId: courierId,
          action: nextOnline ? "COURIER_ONLINE" : "COURIER_OFFLINE",
          payload: { isOnline: nextOnline },
        });
        return { id: courierId, isOnline: nextOnline };
      });
    } catch (err) {
      mapPgError(err);
    }
  }

  async signCourierAgreement(actor: AuthActor, courierId: string) {
    try {
      return await withTransaction(async (client) => {
        const userId = await this.ensureUserId(client, actor);
        const { rows } = await client.query(
          `SELECT id, user_id, courier_agreement_accepted_at
           FROM public.couriers
           WHERE id = $1
           FOR UPDATE`,
          [courierId]
        );
        if (rows.length === 0) {
          throw new HttpError(404, "COURIER_NOT_FOUND", "Kuryer profili topilmadi.");
        }
        const c = rows[0];
        if (actor.role !== "admin" && c.user_id !== userId) {
          throw new HttpError(
            403,
            "FORBIDDEN_COURIER_OWNERSHIP",
            "Siz boshqa kuryer nomidan kelishuvni tasdiqlay olmaysiz."
          );
        }
        const updated = await client.query(
          `UPDATE public.couriers
           SET courier_agreement_accepted_at = COALESCE(courier_agreement_accepted_at, NOW())
           WHERE id = $1
           RETURNING id, courier_agreement_accepted_at`,
          [courierId]
        );
        await insertAudit(client, {
          actorUserId: userId,
          entityType: "courier",
          entityId: courierId,
          action: "COURIER_AGREEMENT_SIGNED",
          payload: { agreementAcceptedAt: updated.rows[0].courier_agreement_accepted_at },
        });
        return {
          id: courierId,
          agreementAcceptedAt: (updated.rows[0].courier_agreement_accepted_at as Date).toISOString(),
        };
      });
    } catch (err) {
      mapPgError(err);
    }
  }

  async updateRestaurantStatus(
    adminActor: AuthActor,
    restaurantId: string,
    status: "verified" | "pending" | "suspended"
  ) {
    if (adminActor.role !== "admin") {
      throw new HttpError(403, "ADMIN_REQUIRED", "Faqat admin restoran holatini o'zgartira oladi.");
    }
    const dbStatus = status === "suspended" ? "rejected" : status;
    try {
      return await withTransaction(async (client) => {
        const adminUserId =
          adminActor.userId && isUuid(adminActor.userId) ? adminActor.userId : null;
        const { rows } = await client.query(
          `UPDATE public.restaurants
           SET verification_state = $2::public.verification_status
           WHERE id = $1
           RETURNING id, name, verification_state`,
          [restaurantId, dbStatus]
        );
        if (rows.length === 0) {
          throw new HttpError(404, "RESTAURANT_NOT_FOUND", "Restoran topilmadi.");
        }
        await insertAudit(client, {
          actorUserId: adminUserId,
          entityType: "restaurant",
          entityId: restaurantId,
          action: "RESTAURANT_STATUS_UPDATED",
          payload: { status, dbStatus },
        });
        return { id: restaurantId, name: rows[0].name as string, verificationStatus: status };
      });
    } catch (err) {
      mapPgError(err);
    }
  }

  async updateRestaurantCommission(
    adminActor: AuthActor,
    restaurantId: string,
    commissionRate: number
  ) {
    if (adminActor.role !== "admin") {
      throw new HttpError(403, "ADMIN_REQUIRED", "Faqat admin komissiyani o'zgartira oladi.");
    }
    const safeRate = Math.max(0.05, Math.min(0.25, Number(commissionRate.toFixed(2))));
    try {
      return await withTransaction(async (client) => {
        const adminUserId =
          adminActor.userId && isUuid(adminActor.userId) ? adminActor.userId : null;
        const { rows } = await client.query(
          `UPDATE public.restaurants
           SET commission_rate = $2
           WHERE id = $1
           RETURNING id, name, commission_rate`,
          [restaurantId, safeRate]
        );
        if (rows.length === 0) {
          throw new HttpError(404, "RESTAURANT_NOT_FOUND", "Restoran topilmadi.");
        }
        await insertAudit(client, {
          actorUserId: adminUserId,
          entityType: "restaurant",
          entityId: restaurantId,
          action: "RESTAURANT_COMMISSION_UPDATED",
          payload: { commissionRate: safeRate },
        });
        return { id: restaurantId, name: rows[0].name as string, commissionRate: safeRate };
      });
    } catch (err) {
      mapPgError(err);
    }
  }

  async acceptOrderAsCourier(actor: AuthActor, orderId: string) {
    try {
      return await withTransaction(async (client) => {
        const userId = await this.ensureUserId(client, actor);
        const courRes = await client.query<{
          id: string;
          is_online: boolean;
          courier_agreement_accepted_at: Date | null;
          suspended_until: Date | null;
          unpaid_debt: string;
        }>(
          `SELECT c.id, c.is_online, c.courier_agreement_accepted_at,
                  u.suspended_until, u.unpaid_debt
           FROM public.couriers c
           JOIN public.users u ON u.id = c.user_id
           WHERE c.user_id = $1
           FOR UPDATE OF c`,
          [userId]
        );
        if (courRes.rows.length === 0) {
          throw new HttpError(403, "COURIER_PROFILE_REQUIRED", "Sizda faol kuryer profili yo'q.");
        }
        const myCourier = courRes.rows[0];
        const access = isAccountUnlocked(
          myCourier.suspended_until ? myCourier.suspended_until.toISOString() : null,
          Number(myCourier.unpaid_debt)
        );
        if (!access.unlocked) {
          throw new HttpError(403, "COURIER_LOCKED", access.reason);
        }
        if (!myCourier.courier_agreement_accepted_at) {
          throw new HttpError(409, "AGREEMENT_REQUIRED", "Avval kuryer kelishuvini tasdiqlang.");
        }

        // Row-level lock prevents two couriers from accepting the same order concurrently
        const ordRes = await client.query(
          `SELECT id, order_code, status, fulfillment_mode, courier_id
           FROM public.orders
           WHERE id = $1
           FOR UPDATE`,
          [orderId]
        );
        if (ordRes.rows.length === 0) {
          throw new HttpError(404, "ORDER_NOT_FOUND", "Buyurtma topilmadi.");
        }
        const ord = ordRes.rows[0];
        if (ord.fulfillment_mode !== "student_delivery") {
          throw new HttpError(409, "NOT_DELIVERY_ORDER", "Bu o'zi olib ketish buyurtmasi.");
        }
        if (ord.courier_id && ord.courier_id !== myCourier.id) {
          throw new HttpError(
            409,
            "COURIER_ALREADY_ASSIGNED",
            "Bu buyurtmani boshqa kuryer allaqachon qabul qilgan."
          );
        }
        if (ord.courier_id === myCourier.id && ord.status === "courier_assigned") {
          return { id: ord.id as string, orderCode: ord.order_code as string, status: "courier_assigned", courierId: myCourier.id };
        }
        assertValidOrderTransition(ord.status as string, "courier_assigned");

        await client.query(
          `UPDATE public.orders
           SET courier_id = $2, status = 'courier_assigned'::public.order_status
           WHERE id = $1`,
          [orderId, myCourier.id]
        );
        await insertAudit(client, {
          actorUserId: userId,
          entityType: "order",
          entityId: orderId,
          action: "COURIER_ORDER_ACCEPTED",
          payload: { courierId: myCourier.id, orderCode: ord.order_code },
        });
        return {
          id: orderId,
          orderCode: ord.order_code as string,
          status: "courier_assigned",
          courierId: myCourier.id,
        };
      });
    } catch (err) {
      mapPgError(err);
    }
  }

  // --------------------------------------------------------------------------
  // ORDER CREATION (ACID, ROW-LOCKING, IDEMPOTENT, VERIFIED STUDENT ONLY)
  // --------------------------------------------------------------------------
  async createOrder(
    actor: AuthActor,
    input: {
      batchId: string;
      quantity: number;
      fulfillmentMode: "self_pickup" | "student_delivery";
      bringOwnContainer: boolean;
      sourceChannel: "web" | "voice_ai";
      paymentMethod: "card_p2p" | "payme" | "click" | "demo_escrow";
      paymentRef?: string;
      idempotencyKey?: string;
    }
  ) {
    try {
      return await withTransaction(async (client) => {
        const userId = await this.ensureUserId(client, actor);

        // 1. Idempotency check (prevents duplicate orders on retries/double-clicks)
        if (input.idempotencyKey) {
          const existing = await client.query(
            `SELECT o.*, s.user_id AS owner_user_id
             FROM public.orders o
             JOIN public.students s ON s.id = o.student_id
             WHERE o.idempotency_key = $1
             LIMIT 1`,
            [input.idempotencyKey]
          );
          if (existing.rows.length > 0) {
            const ex = existing.rows[0];
            if (actor.role !== "admin" && ex.owner_user_id !== userId) {
              throw new HttpError(409, "IDEMPOTENCY_KEY_CONFLICT", "Idempotency key boshqa buyurtmaga tegishli.");
            }
            return { ...this.formatOrderRow(ex), idempotentReplay: true };
          }
        }

        // 2. Enforce verified student identity on backend
        const stRes = await client.query<{
          id: string;
          verification_state: string;
        }>(
          `SELECT id, verification_state FROM public.students WHERE user_id = $1 LIMIT 1`,
          [userId]
        );
        if (stRes.rows.length === 0) {
          throw new HttpError(
            403,
            "STUDENT_NOT_VERIFIED",
            "Buyurtma berishdan oldin Student ID tasdiqlash so'rovini yuboring."
          );
        }
        const student = stRes.rows[0];
        if (actor.role !== "admin" && student.verification_state !== "verified") {
          throw new HttpError(
            403,
            "STUDENT_NOT_VERIFIED",
            `Talabalik holatingiz: '${student.verification_state}'. Buyurtma berish uchun admin tasdig'i talab etiladi.`
          );
        }

        // 3. Lock food batch row to prevent concurrent overselling
        const batchRes = await client.query(
          `SELECT * FROM public.food_batches WHERE id = $1 FOR UPDATE`,
          [input.batchId]
        );
        if (batchRes.rows.length === 0) {
          throw new HttpError(404, "BATCH_NOT_FOUND", "Taom topilmadi.");
        }
        const batch = batchRes.rows[0];
        if (batch.status !== "active") {
          throw new HttpError(
            409,
            "BATCH_INACTIVE",
            `Bu taom hozir faol emas (${batch.status}).`
          );
        }
        const nowMs = Date.now();
        if (
          new Date(batch.pickup_window_end as Date).getTime() <= nowMs ||
          new Date(batch.expires_at as Date).getTime() <= nowMs
        ) {
          await client.query(`UPDATE public.food_batches SET status = 'expired' WHERE id = $1`, [
            batch.id,
          ]);
          throw new HttpError(409, "BATCH_EXPIRED", "Taomning olish yoki yaroqlilik muddati tugagan.");
        }
        if (Number(batch.remaining_qty) < input.quantity) {
          throw new HttpError(
            409,
            "INSUFFICIENT_STOCK",
            `Faqat ${batch.remaining_qty} ta porsiya qolgan.`
          );
        }

        const totalWindowMinutes = Math.max(
          30,
          Math.round(
            (new Date(batch.pickup_window_end as Date).getTime() -
              new Date(batch.pickup_window_start as Date).getTime()) /
              60_000
          )
        );
        const minutesLeft = Math.max(
          0,
          Math.round((new Date(batch.pickup_window_end as Date).getTime() - nowMs) / 60_000)
        );
        const priceInfo = calculateDynamicPrice({
          originalPrice: Number(batch.original_price_usd),
          minPrice: Number(batch.min_price_usd),
          totalWindowMinutes,
          minutesLeft,
          initialQty: Number(batch.initial_qty),
          remainingQty: Number(batch.remaining_qty),
        });

        const ecoBonus = input.fulfillmentMode === "self_pickup" && input.bringOwnContainer;
        const foodSubtotal = Math.round(priceInfo.currentPrice * input.quantity * 100) / 100;
        const ecoDiscount = ecoBonus ? Math.round(foodSubtotal * 0.05 * 100) / 100 : 0;
        const deliveryFee = input.fulfillmentMode === "student_delivery" ? STUDENT_DELIVERY_FEE_USD : 0;
        const totalPaid = Math.round((foodSubtotal - ecoDiscount + deliveryFee) * 100) / 100;

        const pin = String(crypto.randomInt(1000, 10000));
        const suffix = crypto.randomBytes(4).toString("hex").toUpperCase();
        const orderCode = `SF-${crypto.randomInt(1000, 9999)}-${suffix.slice(0, 3)}`;
        const pickupQrCode = `QR-${orderCode}-${suffix}`;
        const initialStatus: OrderLifecycleStatus =
          input.fulfillmentMode === "student_delivery" ? "batched_for_courier" : "reserved";
        const cancelDeadlineAt = new Date(nowMs + ORDER_CANCEL_WINDOW_MS).toISOString();

        // 4. Decrement stock atomically
        const nextQty = Number(batch.remaining_qty) - input.quantity;
        await client.query(
          `UPDATE public.food_batches
           SET remaining_qty = $2,
               status = CASE WHEN $2 = 0 THEN 'sold_out' ELSE status END
           WHERE id = $1`,
          [batch.id, nextQty]
        );

        // 5. Insert order
        const ordRes = await client.query(
          `INSERT INTO public.orders (
             order_code, student_id, restaurant_id, fulfillment_mode, bring_own_container,
             food_subtotal_usd, eco_discount_usd, delivery_fee_usd, total_paid_usd,
             pickup_qr_code, delivery_pin, status, escrow_state, source_channel,
             payment_method, payment_ref, cancel_deadline_at, idempotency_key
           )
           VALUES (
             $1, $2, $3, $4::public.fulfillment_mode, $5,
             $6, $7, $8, $9,
             $10, $11, $12::public.order_status, 'held', $13,
             $14, $15, $16::timestamptz, $17
           )
           RETURNING *`,
          [
            orderCode,
            student.id,
            batch.restaurant_id,
            input.fulfillmentMode,
            ecoBonus,
            foodSubtotal,
            ecoDiscount,
            deliveryFee,
            totalPaid,
            pickupQrCode,
            pin,
            initialStatus,
            input.sourceChannel,
            input.paymentMethod,
            input.paymentRef?.trim() ?? null,
            cancelDeadlineAt,
            input.idempotencyKey ?? null,
          ]
        );
        const order = ordRes.rows[0];

        // 6. Insert order_items
        await client.query(
          `INSERT INTO public.order_items (order_id, food_batch_id, quantity, unit_price_usd, line_total_usd)
           VALUES ($1, $2, $3, $4, $5)`,
          [order.id, batch.id, input.quantity, priceInfo.currentPrice, foodSubtotal]
        );

        // 7. Insert payment + double-entry transaction
        const txId = input.paymentRef ? `P2P-${input.paymentRef.trim()}` : `ESC-${orderCode}`;
        await client.query(
          `INSERT INTO public.payments (order_id, provider, provider_tx_id, amount_usd, currency, status)
           VALUES ($1, $2, $3, $4, 'USD', 'held')`,
          [order.id, input.paymentMethod, txId, totalPaid]
        );

        await client.query(
          `INSERT INTO public.transactions (user_id, restaurant_id, order_id, tx_type, amount_usd, direction, note)
           VALUES ($1, $2, $3, 'order_escrow_hold', $4, 'credit', $5)`,
          [userId, batch.restaurant_id, order.id, totalPaid, `${input.paymentMethod}:${txId}`]
        );

        // 8. Immutable audit log
        await insertAudit(client, {
          actorUserId: userId,
          entityType: "order",
          entityId: order.id as string,
          action: "ORDER_CREATED",
          payload: {
            orderCode,
            batchId: batch.id,
            quantity: input.quantity,
            totalPaidUsd: totalPaid,
            paymentMethod: input.paymentMethod,
            idempotencyKey: input.idempotencyKey ?? null,
          },
        });

        return { ...this.formatOrderRow(order), idempotentReplay: false };
      });
    } catch (err) {
      mapPgError(err);
    }
  }

  // --------------------------------------------------------------------------
  // ORDER LIFECYCLE TRANSITION, CANCEL, PICKUP QR & DELIVERY PIN
  // --------------------------------------------------------------------------
  async transitionOrder(
    actor: AuthActor,
    orderId: string,
    nextStatus: OrderLifecycleStatus,
    reason?: string
  ) {
    try {
      return await withTransaction(async (client) => {
        const userId =
          actor.role === "admin" && actor.userId && isUuid(actor.userId)
            ? actor.userId
            : await this.ensureUserId(client, actor);

        const found = await client.query(
          `SELECT o.*, s.user_id AS student_user_id, r.owner_user_id AS restaurant_owner_id,
                  c.user_id AS courier_user_id
           FROM public.orders o
           JOIN public.students s ON s.id = o.student_id
           JOIN public.restaurants r ON r.id = o.restaurant_id
           LEFT JOIN public.couriers c ON c.id = o.courier_id
           WHERE o.id = $1
           FOR UPDATE OF o`,
          [orderId]
        );
        if (found.rows.length === 0) {
          throw new HttpError(404, "ORDER_NOT_FOUND", "Buyurtma topilmadi.");
        }
        const ord = found.rows[0];
        const isAllowed =
          actor.role === "admin" ||
          (actor.role === "student" && ord.student_user_id === userId && nextStatus === "cancelled") ||
          (actor.role === "restaurant" && ord.restaurant_owner_id === userId && ["confirmed", "disputed"].includes(nextStatus)) ||
          (actor.role === "courier" && ord.courier_user_id === userId && ["disputed"].includes(nextStatus));

        if (!isAllowed) {
          throw new HttpError(403, "FORBIDDEN_ORDER_TRANSITION", "Ushbu holat o'zgarishi sizga ruxsat etilmagan.");
        }

        assertValidOrderTransition(ord.status as string, nextStatus);

        const { rows } = await client.query(
          `UPDATE public.orders
           SET status = $2::public.order_status,
               cancelled_at = CASE WHEN $2 = 'cancelled' THEN NOW() ELSE cancelled_at END
           WHERE id = $1
           RETURNING *`,
          [orderId, nextStatus]
        );
        await insertAudit(client, {
          actorUserId: userId,
          entityType: "order",
          entityId: orderId,
          action: "ORDER_STATUS_TRANSITION",
          payload: { from: ord.status, to: nextStatus, reason: reason ?? null },
        });
        return this.formatOrderRow(rows[0], actor.role === "admin" ? "****" : "");
      });
    } catch (err) {
      mapPgError(err);
    }
  }

  async cancelOrder(actor: AuthActor, orderId: string) {
    try {
      return await withTransaction(async (client) => {
        const userId =
          actor.role === "admin" && actor.userId && isUuid(actor.userId)
            ? actor.userId
            : await this.ensureUserId(client, actor);

        const ordRes = await client.query(
          `SELECT o.*, s.user_id AS student_user_id
           FROM public.orders o
           JOIN public.students s ON s.id = o.student_id
           WHERE o.id = $1
           FOR UPDATE OF o`,
          [orderId]
        );
        if (ordRes.rows.length === 0) {
          throw new HttpError(404, "ORDER_NOT_FOUND", "Buyurtma topilmadi.");
        }
        const ord = ordRes.rows[0];
        if (actor.role !== "admin" && ord.student_user_id !== userId) {
          throw new HttpError(403, "FORBIDDEN_ORDER_ACCESS", "Faqat o'z buyurtmangizni bekor qilishingiz mumkin.");
        }
        if (ord.status === "cancelled") {
          throw new HttpError(409, "ALREADY_CANCELLED", "Bu buyurtma allaqachon bekor qilingan.");
        }
        assertValidOrderTransition(ord.status as string, "cancelled");

        if (actor.role !== "admin" && ord.cancel_deadline_at) {
          const deadlineMs = new Date(ord.cancel_deadline_at as Date).getTime();
          if (Date.now() > deadlineMs) {
            throw new HttpError(
              409,
              "CANCEL_WINDOW_EXPIRED",
              "Bekor qilish muddati (3 daqiqa) tugagan — endi bekor qilib bo'lmaydi."
            );
          }
        }

        const items = await client.query<{ food_batch_id: string; quantity: number }>(
          `SELECT food_batch_id, quantity FROM public.order_items WHERE order_id = $1`,
          [orderId]
        );
        for (const item of items.rows) {
          await client.query(
            `UPDATE public.food_batches
             SET remaining_qty = LEAST(initial_qty, remaining_qty + $2),
                 status = CASE WHEN status = 'sold_out' THEN 'active' ELSE status END
             WHERE id = $1`,
            [item.food_batch_id, Number(item.quantity)]
          );
        }

        const updated = await client.query(
          `UPDATE public.orders
           SET status = 'cancelled'::public.order_status,
               escrow_state = 'refunded'::public.escrow_status,
               cancelled_at = NOW()
           WHERE id = $1
           RETURNING *`,
          [orderId]
        );

        await client.query(
          `UPDATE public.payments SET status = 'refunded' WHERE order_id = $1`,
          [orderId]
        );
        await client.query(
          `INSERT INTO public.transactions (user_id, restaurant_id, order_id, tx_type, amount_usd, direction, note)
           VALUES ($1, $2, $3, 'order_cancel_refund', $4, 'debit', 'Cancelled within allowed window')`,
          [userId, ord.restaurant_id, orderId, Number(ord.total_paid_usd)]
        );
        await insertAudit(client, {
          actorUserId: userId,
          entityType: "order",
          entityId: orderId,
          action: "ORDER_CANCELLED",
          payload: { orderCode: ord.order_code, restoredItems: items.rows.length },
        });
        return this.formatOrderRow(updated.rows[0], "");
      });
    } catch (err) {
      mapPgError(err);
    }
  }

  async confirmPickupQr(actor: AuthActor, orderId: string, qrCode: string) {
    try {
      return await withTransaction(async (client) => {
        const userId =
          actor.role === "admin" && actor.userId && isUuid(actor.userId)
            ? actor.userId
            : await this.ensureUserId(client, actor);

        const ordRes = await client.query(
          `SELECT o.*, s.user_id AS student_user_id, r.owner_user_id AS restaurant_owner_id, c.user_id AS courier_user_id
           FROM public.orders o
           JOIN public.students s ON s.id = o.student_id
           JOIN public.restaurants r ON r.id = o.restaurant_id
           LEFT JOIN public.couriers c ON c.id = o.courier_id
           WHERE o.id = $1
           FOR UPDATE OF o`,
          [orderId]
        );
        if (ordRes.rows.length === 0) {
          throw new HttpError(404, "ORDER_NOT_FOUND", "Buyurtma topilmadi.");
        }
        const ord = ordRes.rows[0];
        if (actor.role === "restaurant" && ord.restaurant_owner_id !== userId) {
          throw new HttpError(403, "FORBIDDEN_RESTAURANT_OWNERSHIP", "Boshqa restoran buyurtmasi.");
        }
        if (actor.role === "courier" && ord.courier_user_id !== userId) {
          throw new HttpError(403, "FORBIDDEN_COURIER_OWNERSHIP", "Bu buyurtma sizga biriktirilmagan.");
        }
        if (
          actor.role === "student" &&
          ord.student_user_id !== userId &&
          ord.courier_user_id !== userId
        ) {
          throw new HttpError(403, "FORBIDDEN_ORDER_ACCESS", "Boshqa foydalanuvchi buyurtmasi.");
        }

        assertValidOrderTransition(ord.status as string, "picked_up");
        if (!timingSafeEqualStr(qrCode.toUpperCase(), String(ord.pickup_qr_code).toUpperCase())) {
          throw new HttpError(403, "INVALID_QR_CODE", "Pickup QR kodi noto'g'ri.");
        }

        const updated = await client.query(
          `UPDATE public.orders
           SET status = 'picked_up'::public.order_status, picked_up_at = NOW()
           WHERE id = $1
           RETURNING *`,
          [orderId]
        );
        await insertAudit(client, {
          actorUserId: userId,
          entityType: "order",
          entityId: orderId,
          action: "HANDSHAKE_1_PICKUP_QR",
          payload: { orderCode: ord.order_code },
        });
        return this.formatOrderRow(updated.rows[0], actor.role === "admin" ? "****" : "");
      });
    } catch (err) {
      mapPgError(err);
    }
  }

  async verifyDeliveryPin(actor: AuthActor, orderId: string, pin: string) {
    try {
      return await withTransaction(async (client) => {
        const userId =
          actor.role === "admin" && actor.userId && isUuid(actor.userId)
            ? actor.userId
            : await this.ensureUserId(client, actor);

        const ordRes = await client.query(
          `SELECT o.*, c.user_id AS courier_user_id, r.commission_rate
           FROM public.orders o
           JOIN public.restaurants r ON r.id = o.restaurant_id
           LEFT JOIN public.couriers c ON c.id = o.courier_id
           WHERE o.id = $1
           FOR UPDATE OF o`,
          [orderId]
        );
        if (ordRes.rows.length === 0) {
          throw new HttpError(404, "ORDER_NOT_FOUND", "Buyurtma topilmadi.");
        }
        const ord = ordRes.rows[0];
        if (
          (actor.role === "courier" || actor.role === "student") &&
          ord.courier_user_id !== userId
        ) {
          throw new HttpError(403, "FORBIDDEN_COURIER_OWNERSHIP", "Bu buyurtma sizga biriktirilmagan.");
        }
        if (ord.status !== "picked_up") {
          throw new HttpError(409, "PICKUP_REQUIRED", "Buyurtma avval Pickup QR kodi bilan olib ketilishi shart.");
        }
        if (ord.pin_locked_until && new Date(ord.pin_locked_until as Date).getTime() > Date.now()) {
          throw new HttpError(429, "PIN_LOCKED", "PIN 5 marta xato kiritildi — 15 daqiqadan keyin urinib ko'ring.");
        }

        if (!timingSafeEqualStr(pin, String(ord.delivery_pin))) {
          const attempts = Number(ord.pin_attempts ?? 0) + 1;
          const lockedUntil = attempts >= 5 ? new Date(Date.now() + 15 * 60_000).toISOString() : null;
          await client.query(
            `UPDATE public.orders
             SET pin_attempts = $2, pin_locked_until = COALESCE($3::timestamptz, pin_locked_until)
             WHERE id = $1`,
            [orderId, attempts, lockedUntil]
          );
          if (lockedUntil) {
            await insertAudit(client, {
              actorUserId: userId,
              entityType: "order",
              entityId: orderId,
              action: "PIN_BRUTE_FORCE_LOCKED",
              payload: { attempts },
            });
            throw new HttpError(429, "PIN_LOCKED", "PIN 5 marta xato kiritildi — buyurtma 15 daqiqaga bloklandi.");
          }
          throw new HttpError(400, "INVALID_PIN", `Noto'g'ri PIN kodi (${attempts}/5 urinish).`);
        }

        const updated = await client.query(
          `UPDATE public.orders
           SET status = 'delivered'::public.order_status,
               escrow_state = 'released'::public.escrow_status,
               pin_attempts = 0,
               pin_locked_until = NULL,
               delivered_at = NOW()
           WHERE id = $1
           RETURNING *`,
          [orderId]
        );
        await client.query(
          `UPDATE public.payments SET status = 'released' WHERE order_id = $1`,
          [orderId]
        );

        const foodNet = Math.max(0, Number(ord.food_subtotal_usd) - Number(ord.eco_discount_usd));
        const restShare = Math.round(foodNet * (1 - Number(ord.commission_rate ?? 0.12)) * 100) / 100;
        await client.query(
          `UPDATE public.restaurants SET total_recovered_usd = total_recovered_usd + $2 WHERE id = $1`,
          [ord.restaurant_id, restShare]
        );
        if (ord.courier_id && ord.fulfillment_mode === "student_delivery") {
          await client.query(
            `UPDATE public.couriers
             SET completed_deliveries = completed_deliveries + 1,
                 total_earnings_usd = total_earnings_usd + $2
             WHERE id = $1`,
            [ord.courier_id, Number(ord.delivery_fee_usd)]
          );
        }

        await insertAudit(client, {
          actorUserId: userId,
          entityType: "order",
          entityId: orderId,
          action: "HANDSHAKE_2_PIN_RELEASED",
          payload: { orderCode: ord.order_code, restShareUsd: restShare },
        });
        return this.formatOrderRow(updated.rows[0], "");
      });
    } catch (err) {
      mapPgError(err);
    }
  }

  async getAuditLogs(limit = 50) {
    const pool = getDbPool();
    if (!pool) throw new HttpError(503, "DB_UNAVAILABLE", "Database unavailable");
    const safeLimit = Math.max(1, Math.min(200, Math.floor(limit)));
    const { rows } = await pool.query(
      `SELECT id, actor_user_id, entity_type, entity_id, action, payload, created_at
       FROM public.audit_logs
       ORDER BY created_at DESC
       LIMIT $1`,
      [safeLimit]
    );
    return rows.map((r) => ({
      id: r.id as string,
      actorUserId: (r.actor_user_id as string | null) ?? null,
      entityType: r.entity_type as string,
      entityId: r.entity_id as string,
      action: r.action as string,
      detail: JSON.stringify(r.payload ?? {}),
      payload: r.payload as Record<string, unknown>,
      createdAt: (r.created_at as Date).toISOString(),
    }));
  }

  async addVoiceLog(entry: {
    actorUserId?: string | null;
    role: string;
    direction: string;
    callerLabel: string;
    summary: string;
    toolCallName?: string;
    transcript: unknown[];
  }) {
    const pool = getDbPool();
    if (!pool) return null;
    const { rows } = await pool.query(
      `INSERT INTO public.voice_logs (user_id, role, direction, from_number, outcome, transcript, tool_calls)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb)
       RETURNING id, created_at`,
      [
        entry.actorUserId && isUuid(entry.actorUserId) ? entry.actorUserId : null,
        entry.role,
        entry.direction,
        entry.callerLabel,
        entry.summary,
        JSON.stringify(entry.transcript ?? []),
        JSON.stringify(entry.toolCallName ? [{ name: entry.toolCallName }] : []),
      ]
    );
    return {
      id: rows[0].id as string,
      createdAt: (rows[0].created_at as Date).toISOString(),
      ...entry,
    };
  }

  // --------------------------------------------------------------------------
  // ROLE-SCOPED LIVE SNAPSHOT (Reads 100% from PostgreSQL)
  // --------------------------------------------------------------------------
  async getSnapshotForActor(actor: AuthActor) {
    const pool = getDbPool();
    if (!pool) throw new HttpError(503, "DB_UNAVAILABLE", "Database unavailable");

    const isAdmin = actor.authenticated && actor.isActive && actor.role === "admin";
    const isRestaurant = actor.authenticated && actor.isActive && actor.role === "restaurant";
    const isStudent = actor.authenticated && actor.isActive && actor.role === "student";
    const isCourier = actor.authenticated && actor.isActive && actor.role === "courier";

    const [restRes, batchRes, courRes] = await Promise.all([
      isAdmin
        ? pool.query(`SELECT * FROM public.restaurants ORDER BY freshness_score DESC`)
        : isRestaurant && actor.userId
        ? pool.query(
            `SELECT * FROM public.restaurants WHERE owner_user_id = $1 ORDER BY created_at ASC`,
            [actor.userId]
          )
        : pool.query(
            `SELECT * FROM public.restaurants WHERE verification_state = 'verified' ORDER BY freshness_score DESC`
          ),
      isAdmin
        ? pool.query(`SELECT b.*, r.name AS restaurant_name, r.distance_km, r.freshness_score, r.verified_fresh
                      FROM public.food_batches b
                      JOIN public.restaurants r ON r.id = b.restaurant_id
                      ORDER BY b.created_at DESC`)
        : isRestaurant && actor.userId
        ? pool.query(
            `SELECT b.*, r.name AS restaurant_name, r.distance_km, r.freshness_score, r.verified_fresh
             FROM public.food_batches b
             JOIN public.restaurants r ON r.id = b.restaurant_id
             WHERE r.owner_user_id = $1
             ORDER BY b.created_at DESC`,
            [actor.userId]
          )
        : pool.query(
            `SELECT b.*, r.name AS restaurant_name, r.distance_km, r.freshness_score, r.verified_fresh
             FROM public.food_batches b
             JOIN public.restaurants r ON r.id = b.restaurant_id
             WHERE b.status IN ('active', 'sold_out') AND b.expires_at > NOW()
             ORDER BY b.created_at DESC`
          ),
      pool.query(
        `SELECT c.*, u.full_name, u.suspended_until, u.unpaid_debt
         FROM public.couriers c
         JOIN public.users u ON u.id = c.user_id`
      ),
    ]);

    const restaurants = restRes.rows.map((r) => ({
      id: r.id as string,
      name: r.name as string,
      category: r.category as string,
      campusZone: r.campus_zone as string,
      distanceKm: Number(r.distance_km ?? 0.4),
      walkMinutes: Math.max(2, Math.round(Number(r.distance_km ?? 0.4) * 13)),
      phone: isAdmin ? ((r.phone as string) ?? "") : "",
      commissionRate: Number(r.commission_rate ?? 0.12),
      freshnessScore: Number(r.freshness_score ?? 98),
      redStrikes: Number(r.red_strikes ?? 0),
      verifiedFresh: Boolean(r.verified_fresh),
      verificationStatus: r.verification_state as "verified" | "pending" | "suspended",
      totalRecoveredUsd: Number(r.total_recovered_usd ?? 0),
    }));

    const batches = batchRes.rows.map((b) => this.formatBatchRow(b));

    const couriers = courRes.rows.map((c) => {
      const isSelf = Boolean(actor.userId && c.user_id === actor.userId);
      const showPrivate = isAdmin || isSelf;
      return {
        id: c.id as string,
        name: c.full_name as string,
        university: "",
        studentIdCode: "",
        dormName: (c.current_zone as string) ?? "Main Campus",
        phone: "",
        isOnline: Boolean(c.is_online),
        transportMode: c.transport_mode as "walk" | "bike",
        trustTier: Number(c.trust_tier ?? 1),
        maxBatchSize: Number(c.max_batch_size ?? 1),
        completedDeliveries: Number(c.completed_deliveries ?? 0),
        ratingAvg: Number(c.rating_avg ?? 5),
        agreementAcceptedAt: (c.courier_agreement_accepted_at as Date | null)?.toISOString() ?? null,
        rollingReserveUsd: showPrivate ? Number(c.rolling_reserve_usd ?? 0) : 0,
        totalEarningsUsd: showPrivate ? Number(c.total_earnings_usd ?? 0) : 0,
        suspendedUntil: showPrivate && c.suspended_until ? (c.suspended_until as Date).toISOString() : null,
        unpaidDebtUsd: showPrivate ? Number(c.unpaid_debt ?? 0) : 0,
      };
    });

    let orders: ReturnType<typeof this.formatOrderRow>[] = [];
    const orderItemLateral = `
      LEFT JOIN LATERAL (
        SELECT oi.food_batch_id, oi.quantity, fb.title AS batch_title
        FROM public.order_items oi
        JOIN public.food_batches fb ON fb.id = oi.food_batch_id
        WHERE oi.order_id = o.id
        LIMIT 1
      ) oi ON true
    `;
    if (isAdmin) {
      const r = await pool.query(
        `SELECT o.*, r.name AS restaurant_name, u.full_name AS student_name, s.dorm_room,
                oi.food_batch_id, oi.quantity, oi.batch_title
         FROM public.orders o
         JOIN public.restaurants r ON r.id = o.restaurant_id
         JOIN public.students s ON s.id = o.student_id
         JOIN public.users u ON u.id = s.user_id
         ${orderItemLateral}
         ORDER BY o.created_at DESC
         LIMIT 200`
      );
      orders = r.rows.map((row) => this.formatOrderRow(row, "****"));
    } else if (isRestaurant && actor.userId) {
      const r = await pool.query(
        `SELECT o.*, r.name AS restaurant_name, u.full_name AS student_name, s.dorm_room,
                oi.food_batch_id, oi.quantity, oi.batch_title
         FROM public.orders o
         JOIN public.restaurants r ON r.id = o.restaurant_id
         JOIN public.students s ON s.id = o.student_id
         JOIN public.users u ON u.id = s.user_id
         ${orderItemLateral}
         WHERE r.owner_user_id = $1
         ORDER BY o.created_at DESC
         LIMIT 200`,
        [actor.userId]
      );
      orders = r.rows.map((row) => this.formatOrderRow(row, ""));
    } else if ((isStudent || isCourier) && actor.userId) {
      const hasCourierProfile =
        isCourier ||
        (await pool.query(`SELECT 1 FROM public.couriers WHERE user_id = $1 LIMIT 1`, [actor.userId]))
          .rows.length > 0;
      const r = await pool.query(
        `SELECT o.*, r.name AS restaurant_name, u.full_name AS student_name, s.dorm_room,
                s.user_id AS student_user_id, c.user_id AS courier_user_id,
                oi.food_batch_id, oi.quantity, oi.batch_title
         FROM public.orders o
         JOIN public.restaurants r ON r.id = o.restaurant_id
         JOIN public.students s ON s.id = o.student_id
         JOIN public.users u ON u.id = s.user_id
         LEFT JOIN public.couriers c ON c.id = o.courier_id
         ${orderItemLateral}
         WHERE s.user_id = $1
            OR c.user_id = $1
            OR ($2::boolean AND o.courier_id IS NULL AND o.fulfillment_mode = 'student_delivery'
                AND o.status IN ('batched_for_courier', 'reserved', 'confirmed'))
         ORDER BY o.created_at DESC
         LIMIT 200`,
        [actor.userId, hasCourierProfile]
      );
      orders = r.rows.map((row) => {
        const isOwner = row.student_user_id === actor.userId;
        const isAssignedCourier = row.courier_user_id === actor.userId;
        if (isOwner) {
          const canShowPin = ["reserved", "confirmed", "batched_for_courier", "courier_assigned", "picked_up"].includes(
            String(row.status)
          );
          const locked = Boolean(
            row.pin_locked_until && new Date(row.pin_locked_until as Date).getTime() > Date.now()
          );
          return this.formatOrderRow(row, canShowPin && !locked ? String(row.delivery_pin) : "");
        }
        if (isAssignedCourier) {
          return this.formatOrderRow({ ...row, pickup_qr_code: "" }, "");
        }
        return this.formatOrderRow(
          {
            ...row,
            pickup_qr_code: "",
            student_name: "Verified Student",
            dorm_room: "",
          },
          ""
        );
      });
    }

    const [payments, studentApplications, auditLogs, disputesRes, voiceLogsRes] = isAdmin
      ? await Promise.all([
          pool.query(`SELECT p.*, o.order_code FROM public.payments p JOIN public.orders o ON o.id = p.order_id ORDER BY p.created_at DESC LIMIT 200`),
          pool.query(
            `SELECT s.id, u.full_name, s.university_name, s.university_email,
                    s.student_id_code, s.dorm_room, s.verification_state, s.created_at
             FROM public.students s
             JOIN public.users u ON u.id = s.user_id
             ORDER BY s.created_at DESC
             LIMIT 200`
          ),
          this.getAuditLogs(40),
          pool.query(
            `SELECT c.*, o.order_code
             FROM public.complaints c
             JOIN public.orders o ON o.id = c.order_id
             ORDER BY c.created_at DESC
             LIMIT 100`
          ),
          pool.query(
            `SELECT id, role, direction, from_number, outcome, transcript, tool_calls, created_at
             FROM public.voice_logs
             ORDER BY created_at DESC
             LIMIT 50`
          ),
        ])
      : [null, null, [], null, null];

    return {
      restaurants,
      studentApplications: studentApplications
        ? studentApplications.rows.map((s) => ({
            id: s.id as string,
            fullName: s.full_name as string,
            university: s.university_name as string,
            universityEmail: (s.university_email as string | null) ?? "",
            studentIdCode: s.student_id_code as string,
            dormRoom: (s.dorm_room as string | null) ?? "",
            status: s.verification_state as "pending" | "verified" | "rejected",
            createdAt: (s.created_at as Date).toISOString(),
          }))
        : [],
      batches,
      couriers,
      orders,
      payments: payments
        ? payments.rows.map((p) => ({
            id: p.id as string,
            orderId: p.order_id as string,
            orderCode: p.order_code as string,
            provider: p.provider as "demo_escrow" | "card_p2p" | "payme" | "click",
            providerTxId: (p.provider_tx_id as string | null) ?? "",
            grossAmountUsd: Number(p.amount_usd),
            restaurantShareUsd: 0,
            platformCommissionUsd: 0,
            courierShareUsd: 0,
            refundedAmountUsd: Number(p.refunded_amount_usd ?? 0),
            payoutBatchId: (p.payout_batch_id as string | null) ?? null,
            status: p.status as "held" | "released" | "refunded",
            createdAt: (p.created_at as Date).toISOString(),
            updatedAt: ((p.updated_at as Date | null) ?? (p.created_at as Date)).toISOString(),
          }))
        : [],
      weeklyPayouts: null,
      disputes: disputesRes
        ? disputesRes.rows.map((d) => ({
            id: d.id as string,
            orderCode: d.order_code as string,
            targetRole: d.target_role as "student" | "restaurant" | "courier",
            category: d.category as string,
            description: d.description as string,
            trustWeightUsed: Number(d.trust_weight_used ?? 1),
            collusionFlag: Boolean(d.collusion_flag),
            crossBuyerFreshYes: Number(d.cross_buyer_yes ?? 0),
            crossBuyerFreshNo: Number(d.cross_buyer_no ?? 0),
            status: d.status as "open" | "investigating" | "upheld" | "dismissed",
            appealState: d.appeal_state as "none" | "submitted" | "under_review" | "approved" | "rejected",
          }))
        : [],
      voiceLogs: voiceLogsRes
        ? voiceLogsRes.rows.map((v) => {
            const tools = Array.isArray(v.tool_calls) ? (v.tool_calls as Array<{ name?: string }>) : [];
            return {
              id: v.id as string,
              role: v.role as "restaurant" | "student" | "courier" | "safety_check",
              direction: v.direction as "inbound" | "outbound" | "browser_sandbox",
              callerLabel: (v.from_number as string | null) ?? "",
              summary: (v.outcome as string | null) ?? "",
              toolCallName: tools[0]?.name,
              transcript: Array.isArray(v.transcript)
                ? (v.transcript as Array<{ speaker: "caller" | "ai" | "tool"; text: string }>)
                : [],
              createdAt: (v.created_at as Date).toISOString(),
            };
          })
        : [],
      auditLogs,
      impact: {
        totalMealsRescued: 0,
        totalFoodKgRescued: 0,
        totalCo2KgPrevented: 0,
        totalStudentSavingsUsd: 0,
        totalRestaurantRecoveredUsd: restaurants.reduce((acc, r) => acc + r.totalRecoveredUsd, 0),
        totalCourierEarningsUsd: couriers.reduce((acc, c) => acc + c.totalEarningsUsd, 0),
      },
      onlineCourierCount: couriers.filter((c) => c.isOnline).length,
    };
  }

  private formatBatchRow(b: Record<string, unknown>) {
    const nowMs = Date.now();
    const endIso = b.pickup_window_end instanceof Date
      ? b.pickup_window_end.toISOString()
      : String(b.pickup_window_end ?? new Date().toISOString());
    const startIso = b.pickup_window_start instanceof Date
      ? b.pickup_window_start.toISOString()
      : endIso;
    const totalWindowMinutes = Math.max(
      30,
      Math.round((new Date(endIso).getTime() - new Date(startIso).getTime()) / 60_000)
    );
    const minutesLeft = Math.max(0, Math.round((new Date(endIso).getTime() - nowMs) / 60_000));
    const priceInfo = calculateDynamicPrice({
      originalPrice: Number(b.original_price_usd),
      minPrice: Number(b.min_price_usd),
      totalWindowMinutes,
      minutesLeft,
      initialQty: Number(b.initial_qty),
      remainingQty: Number(b.remaining_qty),
    });
    const dist = Number(b.distance_km ?? 0.4);
    return {
      id: b.id as string,
      restaurantId: b.restaurant_id as string,
      restaurantName: (b.restaurant_name as string | undefined) ?? "Campus Partner",
      title: b.title as string,
      storageType: (b.storage_type as string) ?? "hot",
      dietaryTags: Array.isArray(b.dietary_tags) ? (b.dietary_tags as string[]) : [],
      allergens: Array.isArray(b.allergens) ? (b.allergens as string[]) : [],
      cookedAt: b.cooked_at instanceof Date ? b.cooked_at.toISOString() : String(b.cooked_at),
      expiresAt: b.expires_at instanceof Date ? b.expires_at.toISOString() : String(b.expires_at),
      pickupWindowEnd: endIso,
      totalWindowMinutes,
      minutesLeft,
      originalPrice: Number(b.original_price_usd),
      minPrice: Number(b.min_price_usd),
      initialQty: Number(b.initial_qty),
      remainingQty: Number(b.remaining_qty),
      distanceKm: dist,
      walkMinutes: Math.max(2, Math.round(dist * 13)),
      freshnessScore: Number(b.freshness_score ?? 98),
      verifiedFresh: Boolean(b.verified_fresh ?? true),
      sourceChannel: (b.source_channel as "voice_ai" | "merchant_web") ?? "merchant_web",
      status: (b.status as "active" | "sold_out" | "expired" | "paused_safety") ?? "active",
      ...priceInfo,
    };
  }

  private formatOrderRow(o: Record<string, unknown>, pinOverride?: string) {
    return {
      id: o.id as string,
      orderCode: o.order_code as string,
      batchId: (o.food_batch_id as string | undefined) ?? "",
      batchTitle: (o.batch_title as string | undefined) ?? "Student Meal",
      restaurantId: o.restaurant_id as string,
      restaurantName: (o.restaurant_name as string | undefined) ?? "Campus Partner",
      studentName: (o.student_name as string | undefined) ?? "Verified Student",
      studentDorm: (o.dorm_room as string | undefined) ?? "",
      quantity: Number(o.quantity ?? 1),
      fulfillmentMode: o.fulfillment_mode as "self_pickup" | "student_delivery",
      bringOwnContainer: Boolean(o.bring_own_container),
      unitPriceUsd: Number(o.food_subtotal_usd ?? 0),
      ecoDiscountUsd: Number(o.eco_discount_usd ?? 0),
      deliveryFeeUsd: Number(o.delivery_fee_usd ?? 0),
      totalPaidUsd: Number(o.total_paid_usd ?? 0),
      pickupQrCode: String(o.pickup_qr_code ?? ""),
      deliveryPin: pinOverride !== undefined ? pinOverride : String(o.delivery_pin ?? ""),
      courierId: (o.courier_id as string | null) ?? null,
      courierName: null,
      status: o.status as OrderLifecycleStatus,
      escrowStatus: (o.escrow_state as "held" | "released" | "refunded" | "disputed_hold") ?? "held",
      pinIssueFlagged: Boolean(o.pin_issue_flagged),
      pinAttempts: Number(o.pin_attempts ?? 0),
      pinLockedUntil: o.pin_locked_until instanceof Date ? o.pin_locked_until.toISOString() : null,
      sourceChannel: (o.source_channel as "web" | "voice_ai") ?? "web",
      paymentMethod: (o.payment_method as "card_p2p" | "payme" | "click" | "demo_escrow") ?? "card_p2p",
      paymentRef: (o.payment_ref as string | null) ?? null,
      createdAt: o.created_at instanceof Date ? o.created_at.toISOString() : String(o.created_at),
      cancelDeadlineAt: o.cancel_deadline_at instanceof Date ? o.cancel_deadline_at.toISOString() : undefined,
      cancelledAt: o.cancelled_at instanceof Date ? o.cancelled_at.toISOString() : null,
      pickedUpAt: o.picked_up_at instanceof Date ? o.picked_up_at.toISOString() : null,
      deliveredAt: o.delivered_at instanceof Date ? o.delivered_at.toISOString() : null,
    };
  }
}

export const pgRepo = new PgMarketplaceRepository();
