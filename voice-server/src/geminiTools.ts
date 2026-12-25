import { GoogleGenAI } from "@google/genai";
import { config, isProductionEnv } from "./config.js";
import { isPgConfigured } from "./db/pool.js";
import { pgRepo } from "./db/repository.js";
import type { AuthActor } from "./middleware/security.js";
import { store, StorageType } from "./store.js";

export type VoiceRole = "restaurant" | "student" | "courier" | "safety_check";
export type VoiceLang = "en" | "uz";

const MODEL_NAME = config.geminiModel;
const TTS_MODEL_NAME = config.geminiTtsModel;
const TTS_VOICE_NAME = config.geminiTtsVoice;

const VOICE_TOOLS = [
  {
    type: "function" as const,
    name: "publish_surplus_batch",
    description: "Publish leftover fresh food from a restaurant/choyxona to verified students with mandatory food safety info.",
    parameters: {
      type: "object",
      properties: {
        title: { type: "string", description: "Dish name, e.g. 'Evening Samarkand Plov'" },
        quantity: { type: "number", description: "Number of leftover portions" },
        original_price: { type: "number", description: "Original full price in USD (default 4.0)" },
        minutes_until_close: { type: "number", description: "Minutes left before pickup window closes" },
        storage_type: { type: "string", enum: ["hot", "chilled", "bakery", "ambient"] },
        dietary_tags: { type: "array", items: { type: "string" }, description: "Dietary tags such as ['halal']" },
        allergens: { type: "array", items: { type: "string" }, description: "Real allergens only, e.g. ['gluten', 'dairy', 'nuts', 'eggs']" },
      },
      required: ["title", "quantity"],
    },
  },
  {
    type: "function" as const,
    name: "search_student_meals",
    description: "Search fresh discounted evening meals for a verified student by max budget or keyword.",
    parameters: {
      type: "object",
      properties: {
        max_budget_usd: { type: "number", description: "Student maximum budget in USD" },
        query: { type: "string", description: "Optional dish keyword like plov, samsa, bakery" },
      },
      required: ["max_budget_usd"],
    },
  },
  {
    type: "function" as const,
    name: "create_student_order",
    description: "Reserve a fresh discounted meal for a student with Escrow hold and return pickup QR / 4-digit delivery PIN.",
    parameters: {
      type: "object",
      properties: {
        batch_id: { type: "string", description: "ID of the active food batch" },
        quantity: { type: "number", description: "1 or 2 portions max per student" },
        fulfillment_mode: { type: "string", enum: ["self_pickup", "student_delivery"] },
        bring_own_container: { type: "boolean", description: "True if self-pickup with reusable container (-5% eco bonus)" },
        student_dorm: { type: "string", description: "Dorm building and room number" },
      },
      required: ["batch_id"],
    },
  },
  {
    type: "function" as const,
    name: "accept_courier_batch",
    description: "Assign an open dorm delivery batch order to the student courier speaking on the call.",
    parameters: {
      type: "object",
      properties: {
        order_code: { type: "string", description: "Order code such as SF-101" },
      },
      required: ["order_code"],
    },
  },
  {
    type: "function" as const,
    name: "verify_delivery_pin",
    description: "Verify the buyer's 4-digit delivery PIN to complete Handshake #2 and release Escrow.",
    parameters: {
      type: "object",
      properties: {
        order_code: { type: "string" },
        pin: { type: "string", description: "4-digit secret delivery PIN" },
      },
      required: ["order_code", "pin"],
    },
  },
  {
    type: "function" as const,
    name: "escalate_dispute_or_delay",
    description: "Escalate a late courier delivery or missing buyer PIN to the safety review queue.",
    parameters: {
      type: "object",
      properties: {
        order_code: { type: "string" },
        reason: { type: "string" },
      },
      required: ["order_code", "reason"],
    },
  },
];

function getSystemInstruction(
  role: VoiceRole,
  lang: VoiceLang = "en",
  currency: "UZS" | "USD" = lang === "uz" ? "UZS" : "USD"
): string {
  const currencyRule =
    currency === "UZS"
      ? " IMPORTANT CURRENCY RULE: Convert all catalog USD prices to Uzbek so'm using 1 USD = 12,900 so'm (rounded to nearest 500 so'm, e.g., $1.95 -> 'yigirma besh ming so'm' or '25 000 so'm'). NEVER mention dollars/USD in your reply — ALWAYS quote prices in so'm. When calling search_student_meals for a user budget stated in so'm, convert it to USD first (budget_so'm / 12900)."
      : " Quote prices naturally in US dollars.";
  const langRule =
    lang === "uz"
      ? "Reply ONLY in clear, natural, warm Uzbek (Latin script, no Russian/English mix unless dish or brand name). Keep spoken replies concise (1-2 short sentences, under 180 characters) so phone audio responds quickly. Never read markdown symbols or asterisks. NEVER use the words \"ortiqcha\", \"ortib qolgan\", \"qoldiq\", or \"leftover\" when talking about food! Always call meals \"yangi issiq taomlar\", \"chegirmali mazali taomlar\", or \"talabalar uchun maxsus takliflar\"."
      : "Reply in clear, natural, warm English. Keep spoken replies concise (1-2 short sentences, under 180 characters) so phone audio responds quickly. Never read markdown symbols, brackets, or asterisks.";
  const base = `You are the real-time Voice AI assistant for Student Food AI — a campus marketplace connecting restaurants, verified students, and student couriers. ${langRule}${currencyRule}`;
  if (role === "restaurant") {
    return `${base} You are speaking with a busy restaurant/choyxona owner closing soon. Capture dish name, portion quantity, closing minutes, storage type (hot/bakery/chilled), and allergens, then call publish_surplus_batch.`;
  }
  if (role === "student") {
    return `${base} You are the Student Voice Concierge. Help verified students search fresh discounted evening meals using search_student_meals and reserve them using create_student_order. When the student confirms an offered meal (e.g., 'aha', 'ha', 'qil', 'buyurtma ber', 'band qil', 'bron qil', 'yes', 'book it'), IMMEDIATELY call create_student_order using the batch_id from the previous search_student_meals result (default quantity: 1, fulfillment_mode: 'self_pickup', bring_own_container: true). Never ask what meal they want again if you just recommended one! Always state the order code, Pickup QR, and 4-digit PIN in your confirmation reply.`;
  }
  if (role === "courier") {
    return `${base} You are dispatching a student runner (Campus Runner) on their walk back to the dorm. Offer the batch order, confirm acceptance with accept_courier_batch, remind them of Dual-Handshake (scan Pickup QR first, verify buyer PIN BEFORE handing over food), or verify a PIN with verify_delivery_pin.`;
  }
  return `${base} You are placing an automated 15-minute delay or missing-PIN safety check call. Ask calmly if everything is okay and call escalate_dispute_or_delay if needed.`;
}

const ROLE_TOOL_ALLOWLIST: Record<VoiceRole, Set<string>> = {
  restaurant: new Set(["publish_surplus_batch"]),
  student: new Set(["search_student_meals", "create_student_order"]),
  courier: new Set(["accept_courier_batch", "verify_delivery_pin", "escalate_dispute_or_delay"]),
  safety_check: new Set(["escalate_dispute_or_delay"]),
};

async function executeTool(
  name: string,
  args: Record<string, unknown>,
  role: VoiceRole,
  options?: {
    studentAuthUserId?: string | null;
    actor?: AuthActor;
    allowMutations?: boolean;
  }
): Promise<unknown> {
  if (!ROLE_TOOL_ALLOWLIST[role]?.has(name)) {
    return { error: `Forbidden: tool '${name}' is not allowed for role '${role}'.` };
  }

  const usePg = isPgConfigured() || isProductionEnv();
  const actor = options?.actor;
  const allowMutations = options?.allowMutations !== false;
  const isMutating = name !== "search_student_meals";

  if (usePg) {
    if (name === "search_student_meals") {
      const meals = await pgRepo.searchActiveBatches(
        Number(args.max_budget_usd ?? 5),
        String(args.query ?? "")
      );
      return meals.map((m) => ({
        ...m,
        current_price_uzs: Math.round((Number(m.currentPrice ?? 0) * 12900) / 500) * 500,
      }));
    }

    if (!allowMutations || !actor || !actor.authenticated || !actor.isActive) {
      return { error: "Authentication required for voice mutations." };
    }

    try {
      switch (name) {
        case "publish_surplus_batch": {
          if (actor.role !== "restaurant" && actor.role !== "admin") {
            return { error: "Forbidden: only restaurants or admins may publish batches." };
          }
          return await pgRepo.publishBatch(actor, {
            title: String(args.title ?? "Evening Fresh Combo"),
            quantity: Number(args.quantity ?? 6),
            originalPrice: Number(args.original_price ?? 4.0),
            minutesUntilClose: Number(args.minutes_until_close ?? 90),
            storageType: (args.storage_type as StorageType) ?? "hot",
            dietaryTags: Array.isArray(args.dietary_tags) ? args.dietary_tags.map(String) : [],
            allergens: Array.isArray(args.allergens) ? args.allergens.map(String) : [],
            sourceChannel: "voice_ai",
          });
        }
        case "create_student_order": {
          if (actor.role !== "student" && actor.role !== "courier" && actor.role !== "admin") {
            return { error: "Forbidden: only students or couriers may place orders." };
          }
          return await pgRepo.createOrder(actor, {
            batchId: String(args.batch_id ?? ""),
            quantity: Math.min(2, Math.max(1, Number(args.quantity ?? 1))),
            fulfillmentMode:
              (args.fulfillment_mode as "self_pickup" | "student_delivery") ?? "self_pickup",
            bringOwnContainer: Boolean(args.bring_own_container),
            studentDorm: String(args.student_dorm ?? "Dorm #3, Room 210"),
            paymentMethod: "card_p2p",
            sourceChannel: "voice_ai",
          });
        }
        case "accept_courier_batch": {
          const orderId = await pgRepo.findOrderIdByCodeOrId(String(args.order_code ?? ""));
          if (!orderId) return { error: `Order not found: ${String(args.order_code ?? "")}` };
          return await pgRepo.acceptOrderAsCourier(actor, orderId);
        }
        case "verify_delivery_pin": {
          const orderId = await pgRepo.findOrderIdByCodeOrId(String(args.order_code ?? ""));
          if (!orderId) return { error: `Order not found: ${String(args.order_code ?? "")}` };
          return await pgRepo.verifyDeliveryPin(actor, orderId, String(args.pin ?? ""));
        }
        case "escalate_dispute_or_delay": {
          const orderId = await pgRepo.findOrderIdByCodeOrId(String(args.order_code ?? ""));
          if (!orderId) return { error: `Order not found: ${String(args.order_code ?? "")}` };
          return await pgRepo.transitionOrder(
            actor,
            orderId,
            "disputed",
            String(args.reason ?? "Voice safety escalation")
          );
        }
        default:
          return { error: `Unknown tool: ${name}` };
      }
    } catch (err) {
      return { error: err instanceof Error ? err.message : "Voice tool execution failed." };
    }
  }

  if (isMutating && !allowMutations) {
    return { error: "Authentication required for voice mutations." };
  }

  switch (name) {
    case "publish_surplus_batch": {
      return store.publishBatch({
        title: String(args.title ?? "Evening Fresh Combo"),
        quantity: Number(args.quantity ?? 6),
        originalPrice: Number(args.original_price ?? 4.0),
        minutesUntilClose: Number(args.minutes_until_close ?? 90),
        storageType: (args.storage_type as StorageType) ?? "hot",
        dietaryTags: Array.isArray(args.dietary_tags) ? args.dietary_tags.map(String) : [],
        allergens: Array.isArray(args.allergens) ? args.allergens.map(String) : [],
        sourceChannel: "voice_ai",
      });
    }
    case "search_student_meals": {
      const meals = store.searchMeals(Number(args.max_budget_usd ?? 5), String(args.query ?? ""));
      return meals.map((m) => ({
        ...m,
        current_price_uzs: Math.round((Number(m.currentPrice ?? 0) * 12900) / 500) * 500,
      }));
    }
    case "create_student_order": {
      return store.createOrder({
        batchId: String(args.batch_id),
        quantity: Number(args.quantity ?? 1),
        fulfillmentMode: (args.fulfillment_mode as "self_pickup" | "student_delivery") ?? "self_pickup",
        bringOwnContainer: Boolean(args.bring_own_container),
        studentDorm: String(args.student_dorm ?? "Dorm #3, Room 210"),
        studentAuthUserId: options?.studentAuthUserId ?? null,
        sourceChannel: "voice_ai",
      });
    }
    case "accept_courier_batch": {
      return store.acceptCourierBatch("cour-1", String(args.order_code));
    }
    case "verify_delivery_pin": {
      return store.verifyDeliveryPin(String(args.order_code), String(args.pin));
    }
    case "escalate_dispute_or_delay": {
      return store.flagPinIssue(String(args.order_code));
    }
    default:
      return { error: `Unknown tool: ${name}` };
  }
}

export interface VoiceTurnResult {
  replyText: string;
  toolUsed?: string;
  interactionId?: string;
  usedFallback: boolean;
}

/**
 * Fallback deterministic intent parser so local judge/dev testing works even
 * before GEMINI_API_KEY is added to voice-server/.env.
 */
async function runLocalFallback(
  role: VoiceRole,
  prompt: string,
  lang: VoiceLang = "en",
  options?: {
    studentAuthUserId?: string | null;
    actor?: AuthActor;
    allowMutations?: boolean;
  }
): Promise<VoiceTurnResult> {
  const lower = prompt.toLowerCase();
  const isUz = lang === "uz";
  const usePg = isPgConfigured() || isProductionEnv();

  if (role === "restaurant") {
    const qtyMatch = prompt.match(/(\d+)\s*(portion|porsiya|box|samsa|osh|plov|lagman|manti|piece|ta)?/i);
    const qty = qtyMatch ? Math.min(40, Math.max(1, Number(qtyMatch[1]))) : 8;
    const minMatch = prompt.match(/(\d+)\s*(min|minute|daq)/i);
    const minsLeft = minMatch ? Number(minMatch[1]) : 90;
    const dish =
      lower.includes("manti") ? "Steamed Beef Manti" :
      lower.includes("samsa") || lower.includes("somsa") ? "Tandoor Samsa Combo" :
      lower.includes("bakery") || lower.includes("pastry") || lower.includes("bread") || lower.includes("pishiriq") ? "Evening Mystery Bakery Box" :
      lower.includes("lagman") ? "Hot Lagman Bowl" :
      "Evening Samarkand Plov";
    const result = await executeTool(
      "publish_surplus_batch",
      {
        title: dish,
        quantity: qty,
        original_price: lower.includes("samsa") || lower.includes("somsa") ? 2.8 : 4.2,
        minutes_until_close: minsLeft,
        storage_type: lower.includes("bakery") || lower.includes("samsa") || lower.includes("somsa") ? "bakery" : "hot",
        dietary_tags: [],
        allergens: lower.includes("bakery") ? ["gluten", "dairy"] : [],
      },
      role,
      options
    );
    const errMsg = (result as { error?: string } | null)?.error;
    if (errMsg) {
      return { replyText: errMsg, toolUsed: "publish_surplus_batch", usedFallback: true };
    }
    const batch = result as {
      initialQty: number;
      title: string;
      currentPrice: number;
      discountPercent: number;
      minPrice: number;
    };
    return {
      replyText: isUz
        ? `Tushundim! ${batch.initialQty} ta ${batch.title} taomi ${batch.currentPrice.toFixed(2)} dollar narxda (${batch.discountPercent} foiz chegirma bilan) talabalar uchun jonli joylashtirildi.`
        : `Got it! I published ${batch.initialQty} portions of ${batch.title} dynamically priced at $${batch.currentPrice.toFixed(2)} (${batch.discountPercent}% off, floor $${batch.minPrice.toFixed(2)}). Verified students can see it live right now.`,
      toolUsed: "publish_surplus_batch",
      usedFallback: true,
    };
  }

  if (role === "student") {
    const budgetMatch = prompt.match(/\$?(\d+(?:\.\d+)?)/);
    const budget = budgetMatch ? Number(budgetMatch[1]) : 3.0;
    const rawMeals = await executeTool(
      "search_student_meals",
      { max_budget_usd: budget },
      role,
      options
    );
    const meals = Array.isArray(rawMeals)
      ? (rawMeals as Array<{
          id: string;
          title: string;
          restaurantName: string;
          currentPrice: number;
          discountPercent: number;
          walkMinutes: number;
        }>)
      : [];
    if (!meals.length) {
      return {
        replyText: isUz
          ? `Hozir ${budget.toFixed(2)} dollargacha faol taom topilmadi. Birozdan keyin chegirmalar yana tushadi.`
          : `I couldn't find active meals under $${budget.toFixed(2)} right now. Check back in 15 minutes when dynamic discounts drop further!`,
        toolUsed: "search_student_meals",
        usedFallback: true,
      };
    }
    const top = meals[0];
    if (lower.includes("book") || lower.includes("order") || lower.includes("reserve") || lower.includes("buy") || lower.includes("band") || lower.includes("zakaz") || lower.includes("yes")) {
      const orderRes = await executeTool(
        "create_student_order",
        {
          batch_id: top.id,
          quantity: 1,
          fulfillment_mode: lower.includes("deliver") || lower.includes("kuryer") ? "student_delivery" : "self_pickup",
          bring_own_container: lower.includes("container") || lower.includes("idish"),
        },
        role,
        options
      );
      const errMsg = (orderRes as { error?: string } | null)?.error;
      if (errMsg) {
        return { replyText: errMsg, toolUsed: "create_student_order", usedFallback: true };
      }
      const order = orderRes as {
        orderCode: string;
        batchTitle: string;
        totalPaidUsd: number;
        pickupQrCode: string;
        deliveryPin: string;
      };
      return {
        replyText: isUz
          ? `Buyurtma berildi! ${order.orderCode} raqamli buyurtmangiz Escrow hisobida band qilindi. Olish QR kodi ${order.pickupQrCode}, maxfiy PIN kodingiz ${order.deliveryPin}.`
          : `Booked! Order ${order.orderCode} for ${order.batchTitle} is reserved in Escrow for $${order.totalPaidUsd.toFixed(2)}. Your pickup QR is ${order.pickupQrCode} and your secret 4-digit delivery PIN is ${order.deliveryPin}.`,
        toolUsed: "create_student_order",
        usedFallback: true,
      };
    }
    return {
      replyText: isUz
        ? `Eng mos variant ${top.restaurantName} dan ${top.title}, narxi ${top.currentPrice.toFixed(2)} dollar, ${top.walkMinutes} daqiqalik masofada. Band qilish uchun ayting.`
        : `Best match under $${budget.toFixed(2)} is ${top.title} from ${top.restaurantName} at $${top.currentPrice.toFixed(2)} (${top.discountPercent}% off, ${top.walkMinutes} min walk). Say "book it" to hold it in Escrow.`,
      toolUsed: "search_student_meals",
      usedFallback: true,
    };
  }

  if (usePg) {
    return {
      replyText: isUz
        ? "Kuryer va xavfsizlik amallari uchun buyurtma kodi bilan aniq buyruq yuboring."
        : "Please specify an exact order code for authenticated courier or safety actions.",
      usedFallback: true,
    };
  }

  if (role === "courier") {
    const pinMatch = prompt.match(/\b(\d{4})\b/);
    const openOrder = store.orders.find((o) => o.status !== "delivered" && o.status !== "refunded");
    if (pinMatch && openOrder) {
      try {
        const done = store.verifyDeliveryPin(openOrder.id, pinMatch[1]);
        return {
          replyText: isUz
            ? `PIN kod tasdiqlandi! ${done.orderCode} buyurtmasi muvaffaqiyatli yakunlandi va daromadingiz qo'shildi.`
            : `PIN verified! Handshake 2 complete for ${done.orderCode}. Escrow has been released and your earnings updated.`,
          toolUsed: "verify_delivery_pin",
          usedFallback: true,
        };
      } catch (err) {
        return {
          replyText: err instanceof Error ? err.message : isUz ? "PIN kod noto'g'ri. Taomni topshirmang." : "PIN did not match. Do not hand over the meal until PIN matches.",
          toolUsed: "verify_delivery_pin",
          usedFallback: true,
        };
      }
    }
    if (openOrder && (lower.includes("accept") || lower.includes("yes") || lower.includes("take") || lower.includes("qabul") || lower.includes("ok"))) {
      const assigned = store.acceptCourierBatch("cour-1", openOrder.id);
      return {
        replyText: isUz
          ? `Ajoyib! ${assigned.orderCode} buyurtmasi sizga biriktirildi. Avval ${assigned.pickupQrCode} QR kodini skanerlang, keyin xaridorning PIN kodini tasdiqlang.`
          : `Awesome! ${assigned.orderCode} is assigned to you. Step 1: scan pickup QR ${assigned.pickupQrCode} at ${assigned.restaurantName}. Step 2: verify the buyer's 4-digit PIN BEFORE handing over the meal.`,
        toolUsed: "accept_courier_batch",
        usedFallback: true,
      };
    }
    return {
      replyText: openOrder
        ? isUz
          ? `Yangi buyurtma bor: ${openOrder.orderCode}, ${openOrder.restaurantName} dan ${openOrder.studentDorm} gacha. Qabul qilasizmi?`
          : `Batch alert: ${openOrder.orderCode} at ${openOrder.restaurantName} to ${openOrder.studentDorm}, 6-minute walk. Say "accept" to lock it in.`
        : isUz
          ? "Hozircha kutayotgan kuryer buyurtmalari yo'q."
          : "There are no pending student delivery batches right now. You will receive a call as soon as a dorm batch forms.",
      usedFallback: true,
    };
  }

  const flaggedOrder = store.orders.find((o) => o.status === "picked_up" || o.status === "courier_assigned") ?? store.orders[0];
  if (flaggedOrder) {
    store.flagPinIssue(flaggedOrder.id);
    return {
      replyText: isUz
        ? `${flaggedOrder.orderCode} buyurtmasi bo'yicha xavfsizlik tekshiruvi ochildi. Escrow vaqtincha muzlatildi.`
        : `Safety escalation logged for ${flaggedOrder.orderCode}. Escrow is frozen while we place a 30-second verification call to the buyer.`,
      toolUsed: "escalate_dispute_or_delay",
      usedFallback: true,
    };
  }
  return {
    replyText: isUz
      ? "Barcha faol yetkazishlar jadval bo'yicha ketmoqda."
      : "All active deliveries are currently on schedule with no safety escalations.",
    usedFallback: true,
  };
}

const VOICE_TIMEOUT_MS = 10_000;

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return Promise.race([
    promise,
    new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error(`Gemini timeout after ${ms}ms`)), ms)
    ),
  ]);
}

export function cleanTextForSpeech(raw: string): string {
  return raw
    .replace(/[*_`#>~]+/g, "")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

export interface SynthesizedAudio {
  audioBase64: string;
  mimeType: string;
  model: string;
  voice: string;
}

const TTS_TIMEOUT_MS = 20_000;
const TTS_COOLDOWN_MS = 5 * 60_000;
let ttsCooldownUntil = 0;

/**
 * Generates crisp natural neural speech using Gemini 3.8 Flash-Lite TTS (Interactions API v1beta).
 * Returns null gracefully if no key is configured or TTS times out so callers can fall back cleanly.
 */
export async function synthesizeVoiceAudio(
  rawText: string,
  lang: VoiceLang = "en",
  timeoutMs = TTS_TIMEOUT_MS
): Promise<SynthesizedAudio | null> {
  const apiKey = config.geminiApiKey;
  if (!apiKey || apiKey === "your_gemini_api_key_here") return null;

  if (Date.now() < ttsCooldownUntil) {
    return null;
  }

  const text = cleanTextForSpeech(rawText);
  if (!text) return null;

  const startedAt = Date.now();
  const style =
    lang === "uz"
      ? "warm, clear, natural Uzbek conversational tone at a steady pace"
      : "warm, clear, friendly natural conversational tone at a steady pace";

  try {
    const ai = new GoogleGenAI({
      apiKey,
      httpOptions: { apiVersion: "v1beta", timeout: timeoutMs },
    });

    const interaction = await withTimeout(
      ai.interactions.create({
        model: TTS_MODEL_NAME,
        store: false,
        input: [
          {
            type: "text",
            text,
            annotations: [{ type: "speech_metadata", style }],
          },
        ] as unknown as string,
        response_format: { type: "audio" } as unknown as Record<string, unknown>,
        generation_config: {
          speech_config: [{ voice: TTS_VOICE_NAME }],
        } as unknown as Record<string, unknown>,
      }),
      timeoutMs
    );

    const outAudio = interaction.output_audio;
    if (outAudio?.data) {
      ttsCooldownUntil = 0;
      console.log(
        `[TTS] ok ms=${Date.now() - startedAt} model=${TTS_MODEL_NAME} voice=${TTS_VOICE_NAME} mime=${outAudio.mime_type ?? "audio/wav"} bytes=${outAudio.data.length}`
      );
      return {
        audioBase64: outAudio.data,
        mimeType: outAudio.mime_type ?? "audio/wav",
        model: TTS_MODEL_NAME,
        voice: TTS_VOICE_NAME,
      };
    }

    ttsCooldownUntil = Date.now() + TTS_COOLDOWN_MS;
    console.warn(`[TTS] no output_audio returned ms=${Date.now() - startedAt}; entering 5m cooldown`);
    return null;
  } catch (err) {
    ttsCooldownUntil = Date.now() + TTS_COOLDOWN_MS;
    console.warn(
      `[TTS] entering 5m cooldown due to error/quota (${Date.now() - startedAt}ms): ${
        err instanceof Error ? err.message : String(err)
      }`
    );
    return null;
  }
}

const STT_MODEL_NAME = "gemini-transcribe-1";
const STT_TIMEOUT_MS = 10_000;
const STT_CUSTOM_VOCAB = [
  "Student Food AI",
  "palov",
  "osh",
  "somsa",
  "lag'mon",
  "lagmon",
  "pishiriq",
  "halol",
  "porsiya",
  "buyurtma",
  "kuryer",
  "yotoqxona",
  "Choyxona",
  "plov",
  "samsa",
  "lagman",
  "SF-101",
];

/**
 * Transcribes raw telephony/browser audio (Uzbek, English, Russian) using
 * gemini-transcribe-1 (v1beta, auto language detection) with gemini-3.5-flash-lite fallback.
 */
export async function transcribeAudioBuffer(
  audioBuffer: Buffer,
  mimeType = "audio/wav",
  langHint: VoiceLang = "uz"
): Promise<{ text: string; model: string } | null> {
  const startedAt = Date.now();
  const apiKey = config.geminiApiKey;
  if (!apiKey || apiKey === "your_gemini_api_key_here" || audioBuffer.length < 400) {
    return null;
  }

  const audioBase64 = audioBuffer.toString("base64");

  // 1. Primary: dedicated speech-to-text model (gemini-transcribe-1 on v1beta)
  try {
    const aiBeta = new GoogleGenAI({
      apiKey,
      httpOptions: { apiVersion: "v1beta", timeout: STT_TIMEOUT_MS },
    });

    const interaction = await withTimeout(
      aiBeta.interactions.create({
        model: STT_MODEL_NAME,
        store: false,
        input: [
          {
            type: "audio",
            data: audioBase64,
            mime_type: mimeType,
          },
        ] as unknown as string,
        generation_config: {
          transcription_config: {
            mode: "smart",
            custom_vocabulary: STT_CUSTOM_VOCAB,
          },
        } as unknown as Record<string, unknown>,
      }),
      STT_TIMEOUT_MS
    );

    const text = String(interaction.output_text ?? "").trim();
    if (text) {
      console.log(
        `[STT] ok model=${STT_MODEL_NAME} hint=${langHint} ms=${Date.now() - startedAt} text="${text.slice(0, 120)}"`
      );
      return { text, model: STT_MODEL_NAME };
    }
    console.warn(`[STT] empty output from ${STT_MODEL_NAME} ms=${Date.now() - startedAt}`);
  } catch (err) {
    console.warn(
      `[STT] ${STT_MODEL_NAME} failed (${Date.now() - startedAt}ms): ${
        err instanceof Error ? err.message : String(err)
      }`
    );
  }

  // 2. Fallback: multimodal audio transcription via configured fast model (gemini-3.5-flash-lite)
  try {
    const fallbackStart = Date.now();
    const ai = new GoogleGenAI({ apiKey, httpOptions: { timeout: STT_TIMEOUT_MS } });
    const interaction = await withTimeout(
      ai.interactions.create({
        model: MODEL_NAME,
        store: false,
        input: [
          {
            type: "text",
            text: "Transcribe the exact spoken words from this phone audio (Uzbek, English, or Russian). Return ONLY the spoken transcript text with no commentary, or an empty string if there is only silence/noise.",
          },
          {
            type: "audio",
            data: audioBase64,
            mime_type: mimeType,
          },
        ] as unknown as string,
      }),
      STT_TIMEOUT_MS
    );

    const text = String(interaction.output_text ?? "").trim();
    if (text) {
      console.log(
        `[STT] ok fallback model=${MODEL_NAME} hint=${langHint} ms=${Date.now() - fallbackStart} text="${text.slice(0, 120)}"`
      );
      return { text, model: MODEL_NAME };
    }
    return null;
  } catch (err) {
    console.warn(
      `[STT] fallback ${MODEL_NAME} failed: ${err instanceof Error ? err.message : String(err)}`
    );
    return null;
  }
}

/**
 * Executes one conversational turn using the official @google/genai Interactions API
 * with a strict 10-second timeout so Twilio webhooks never hang.
 */
function formatUzsFromUsd(usd: number): string {
  const uzs = Math.round((Number(usd || 0) * 12900) / 500) * 500;
  return `${uzs.toString().replace(/\B(?=(\d{3})+(?!\d))/g, " ")} so'm`;
}

function buildToolFallbackReply(
  fnName: string,
  toolResult: unknown,
  lang: VoiceLang,
  currency: "UZS" | "USD"
): string {
  if (fnName === "search_student_meals" && Array.isArray(toolResult)) {
    if (toolResult.length === 0) {
      return lang === "uz"
        ? "Afsuski, bu budjetga mos hozircha issiq taom topilmadi."
        : "No matching surplus meals found under that budget right now.";
    }
    const top = toolResult.slice(0, 2) as Array<{
      title?: string;
      restaurantName?: string;
      currentPrice?: number;
    }>;
    const items = top.map((m) => {
      const priceLabel =
        currency === "UZS"
          ? formatUzsFromUsd(Number(m.currentPrice ?? 0))
          : `$${Number(m.currentPrice ?? 0).toFixed(2)}`;
      return `${m.title ?? "Taom"} (${m.restaurantName ?? ""}, ${priceLabel})`;
    });
    return lang === "uz"
      ? `Hozir mavjud taomlar: ${items.join(" va ")}. Qaysi birini band qilamiz?`
      : `Available right now: ${items.join(" and ")}. Would you like to reserve one?`;
  }
  if (fnName === "create_student_order" && toolResult && typeof toolResult === "object") {
    const ord = toolResult as {
      orderCode?: string;
      pickupQrCode?: string;
      deliveryPin?: string;
      totalPaidUsd?: number;
      batchTitle?: string;
    };
    if (ord.orderCode) {
      const priceLabel =
        currency === "UZS"
          ? formatUzsFromUsd(Number(ord.totalPaidUsd ?? 0))
          : `$${Number(ord.totalPaidUsd ?? 0).toFixed(2)}`;
      return lang === "uz"
        ? `Buyurtma berildi! ${ord.orderCode} (${ord.batchTitle ?? "Taom"}), jami ${priceLabel}. Olish QR: ${ord.pickupQrCode ?? ""}, maxfiy PIN: ${ord.deliveryPin ?? ""}.`
        : `Order confirmed! ${ord.orderCode} (${ord.batchTitle ?? "Meal"}), total ${priceLabel}. Pickup QR: ${ord.pickupQrCode ?? ""}, PIN: ${ord.deliveryPin ?? ""}.`;
    }
  }
  return lang === "uz" ? "So'rovingiz bajarildi!" : "Action completed.";
}

export async function runVoiceTurn(params: {
  role: VoiceRole;
  userPrompt: string;
  lang?: VoiceLang;
  currency?: "UZS" | "USD";
  previousInteractionId?: string;
  studentAuthUserId?: string | null;
  actor?: AuthActor;
  allowMutations?: boolean;
}): Promise<VoiceTurnResult> {
  const startedAt = Date.now();
  const lang: VoiceLang = params.lang === "uz" ? "uz" : "en";
  const currency: "UZS" | "USD" =
    params.currency === "USD" ? "USD" : params.currency === "UZS" ? "UZS" : lang === "uz" ? "UZS" : "USD";
  const toolOptions = {
    studentAuthUserId: params.studentAuthUserId,
    actor: params.actor,
    allowMutations: params.allowMutations,
  };
  const apiKey = config.geminiApiKey;
  console.log(`[VoiceAI] start role=${params.role} lang=${lang} currency=${currency} model=${MODEL_NAME}`);

  if (!apiKey || apiKey === "your_gemini_api_key_here") {
    const res = await runLocalFallback(params.role, params.userPrompt, lang, toolOptions);
    console.log(`[VoiceAI] done ms=${Date.now() - startedAt} usedFallback=true (no key) tool=${res.toolUsed ?? "none"}`);
    return res;
  }

  try {
    const ai = new GoogleGenAI({ apiKey, httpOptions: { timeout: VOICE_TIMEOUT_MS } });
    const interaction = await withTimeout(
      ai.interactions.create({
        model: MODEL_NAME,
        system_instruction: getSystemInstruction(params.role, lang, currency),
        input: params.userPrompt,
        tools: VOICE_TOOLS,
        ...(params.previousInteractionId ? { previous_interaction_id: params.previousInteractionId } : {}),
      }),
      VOICE_TIMEOUT_MS
    );

    const functionCall = interaction.steps?.find((s) => s.type === "function_call");
    if (functionCall && "name" in functionCall && "id" in functionCall) {
      const fnName = String(functionCall.name);
      const fnArgs = (functionCall.arguments ?? {}) as Record<string, unknown>;
      const toolResult = await executeTool(fnName, fnArgs, params.role, toolOptions);

      const finalInteraction = await withTimeout(
        ai.interactions.create({
          model: MODEL_NAME,
          system_instruction: getSystemInstruction(params.role, lang, currency),
          previous_interaction_id: interaction.id,
          tools: VOICE_TOOLS,
          input: [
            {
              type: "function_result",
              name: fnName,
              call_id: String(functionCall.id),
              result: [{ type: "text", text: JSON.stringify(toolResult) }],
            },
          ],
        }),
        VOICE_TIMEOUT_MS
      );

      const rawReply = finalInteraction.output_text?.trim();
      const replyText = rawReply
        ? rawReply
        : buildToolFallbackReply(fnName, toolResult, lang, currency);
      console.log(`[VoiceAI] done ms=${Date.now() - startedAt} usedFallback=false tool=${fnName} synthesized=${!rawReply}`);
      return {
        replyText,
        toolUsed: fnName,
        interactionId: finalInteraction.id,
        usedFallback: false,
      };
    }

    console.log(`[VoiceAI] done ms=${Date.now() - startedAt} usedFallback=false tool=none`);
    return {
      replyText: interaction.output_text ?? "Could you repeat that?",
      interactionId: interaction.id,
      usedFallback: false,
    };
  } catch (err) {
    console.error("[VoiceAI] Gemini error:", err instanceof Error ? err.message : String(err));
    const res = await runLocalFallback(params.role, params.userPrompt, lang, toolOptions);
    console.log(`[VoiceAI] done ms=${Date.now() - startedAt} usedFallback=true tool=${res.toolUsed ?? "none"}`);
    return res;
  }
}
