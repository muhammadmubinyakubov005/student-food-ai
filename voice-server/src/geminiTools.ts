import { GoogleGenAI } from "@google/genai";
import { config } from "./config.js";
import { store, StorageType } from "./store.js";

export type VoiceRole = "restaurant" | "student" | "courier" | "safety_check";

const MODEL_NAME = config.geminiModel;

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
        allergens: { type: "array", items: { type: "string" }, description: "e.g. ['halal', 'gluten', 'dairy']" },
      },
      required: ["title", "quantity"],
    },
  },
  {
    type: "function" as const,
    name: "search_student_meals",
    description: "Search active surplus meals for a verified student by max budget or keyword.",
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
    description: "Reserve a surplus meal for a student with Escrow hold and return pickup QR / 4-digit delivery PIN.",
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

function getSystemInstruction(role: VoiceRole): string {
  const base =
    "You are the real-time Twilio Voice AI coordinator for Student Food AI — a closed-loop campus marketplace connecting restaurants, verified students, and student couriers. Keep spoken responses concise (1-3 short sentences), warm, and easy to hear on a phone call. Never read markdown symbols.";
  if (role === "restaurant") {
    return `${base} You are speaking with a busy restaurant/choyxona owner closing soon. Capture dish name, portion quantity, closing minutes, storage type (hot/bakery/chilled), and allergens, then call publish_surplus_batch.`;
  }
  if (role === "student") {
    return `${base} You are the Student Voice Concierge. Help verified students search affordable surplus meals using search_student_meals and reserve them using create_student_order. Always mention the 4-digit delivery PIN or self-pickup QR code when an order is created.`;
  }
  if (role === "courier") {
    return `${base} You are dispatching a student runner (Campus Runner) on their walk back to the dorm. Offer the batch order, confirm acceptance with accept_courier_batch, remind them of Dual-Handshake (scan Pickup QR first, verify buyer PIN BEFORE handing over food), or verify a PIN with verify_delivery_pin.`;
  }
  return `${base} You are placing an automated 15-minute delay or missing-PIN safety check call. Ask calmly if everything is okay and call escalate_dispute_or_delay if needed.`;
}

function executeTool(name: string, args: Record<string, unknown>) {
  switch (name) {
    case "publish_surplus_batch": {
      return store.publishBatch({
        title: String(args.title ?? "Evening Surplus Combo"),
        quantity: Number(args.quantity ?? 6),
        originalPrice: Number(args.original_price ?? 4.0),
        minutesUntilClose: Number(args.minutes_until_close ?? 90),
        storageType: (args.storage_type as StorageType) ?? "hot",
        allergens: Array.isArray(args.allergens) ? args.allergens.map(String) : ["halal"],
        sourceChannel: "voice_ai",
      });
    }
    case "search_student_meals": {
      return store.searchMeals(Number(args.max_budget_usd ?? 5), String(args.query ?? ""));
    }
    case "create_student_order": {
      return store.createOrder({
        batchId: String(args.batch_id),
        quantity: Number(args.quantity ?? 1),
        fulfillmentMode: (args.fulfillment_mode as "self_pickup" | "student_delivery") ?? "self_pickup",
        bringOwnContainer: Boolean(args.bring_own_container),
        studentDorm: String(args.student_dorm ?? "Dorm #3, Room 210"),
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
function runLocalFallback(role: VoiceRole, prompt: string): VoiceTurnResult {
  const lower = prompt.toLowerCase();

  if (role === "restaurant") {
    const qtyMatch = prompt.match(/(\d+)\s*(portion|porsiya|box|samsa|osh|plov|lagman|manti|piece|ta)?/i);
    const qty = qtyMatch ? Math.min(40, Math.max(1, Number(qtyMatch[1]))) : 8;
    const minMatch = prompt.match(/(\d+)\s*(min|minute|daq)/i);
    const minsLeft = minMatch ? Number(minMatch[1]) : 90;
    const dish =
      lower.includes("manti") ? "Steamed Beef Manti" :
      lower.includes("samsa") ? "Tandoor Samsa Combo" :
      lower.includes("bakery") || lower.includes("pastry") || lower.includes("bread") ? "Evening Mystery Bakery Box" :
      lower.includes("lagman") ? "Hot Lagman Bowl" :
      "Evening Samarkand Plov";
    const batch = store.publishBatch({
      title: dish,
      quantity: qty,
      originalPrice: lower.includes("samsa") ? 2.8 : 4.2,
      minutesUntilClose: minsLeft,
      storageType: lower.includes("bakery") || lower.includes("samsa") ? "bakery" : "hot",
      allergens: lower.includes("bakery") ? ["gluten", "dairy"] : ["halal"],
      sourceChannel: "voice_ai",
    });
    return {
      replyText: `Got it! I published ${batch.initialQty} portions of ${batch.title} dynamically priced at $${batch.currentPrice.toFixed(2)} (${batch.discountPercent}% off, floor $${batch.minPrice.toFixed(2)}). Verified students can see it live right now.`,
      toolUsed: "publish_surplus_batch",
      usedFallback: true,
    };
  }

  if (role === "student") {
    const budgetMatch = prompt.match(/\$?(\d+(?:\.\d+)?)/);
    const budget = budgetMatch ? Number(budgetMatch[1]) : 3.0;
    const meals = store.searchMeals(budget);
    if (!meals.length) {
      return {
        replyText: `I couldn't find active meals under $${budget.toFixed(2)} right now. Check back in 15 minutes when dynamic discounts drop further!`,
        toolUsed: "search_student_meals",
        usedFallback: true,
      };
    }
    const top = meals[0];
    if (lower.includes("book") || lower.includes("order") || lower.includes("reserve") || lower.includes("buy") || lower.includes("yes")) {
      const order = store.createOrder({
        batchId: top.id,
        quantity: 1,
        fulfillmentMode: lower.includes("deliver") ? "student_delivery" : "self_pickup",
        bringOwnContainer: lower.includes("container"),
        sourceChannel: "voice_ai",
      });
      return {
        replyText: `Booked! Order ${order.orderCode} for ${order.batchTitle} is reserved in Escrow for $${order.totalPaidUsd.toFixed(2)}. Your pickup QR is ${order.pickupQrCode} and your secret 4-digit delivery PIN is ${order.deliveryPin}.`,
        toolUsed: "create_student_order",
        usedFallback: true,
      };
    }
    return {
      replyText: `Best match under $${budget.toFixed(2)} is ${top.title} from ${top.restaurantName} at $${top.currentPrice.toFixed(2)} (${top.discountPercent}% off, ${top.walkMinutes} min walk). Say "book it" to hold it in Escrow.`,
      toolUsed: "search_student_meals",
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
          replyText: `PIN verified! Handshake 2 complete for ${done.orderCode}. Escrow has been released and your earnings updated.`,
          toolUsed: "verify_delivery_pin",
          usedFallback: true,
        };
      } catch (err) {
        return {
          replyText: err instanceof Error ? err.message : "PIN did not match. Do not hand over the meal until PIN matches.",
          toolUsed: "verify_delivery_pin",
          usedFallback: true,
        };
      }
    }
    if (openOrder && (lower.includes("accept") || lower.includes("yes") || lower.includes("take") || lower.includes("ok"))) {
      const assigned = store.acceptCourierBatch("cour-1", openOrder.id);
      return {
        replyText: `Awesome! ${assigned.orderCode} is assigned to you. Step 1: scan pickup QR ${assigned.pickupQrCode} at ${assigned.restaurantName}. Step 2: verify the buyer's 4-digit PIN BEFORE handing over the meal.`,
        toolUsed: "accept_courier_batch",
        usedFallback: true,
      };
    }
    return {
      replyText: openOrder
        ? `Batch alert: ${openOrder.orderCode} at ${openOrder.restaurantName} to ${openOrder.studentDorm}, 6-minute walk. Say "accept" to lock it in.`
        : "There are no pending student delivery batches right now. You will receive a call as soon as a dorm batch forms.",
      usedFallback: true,
    };
  }

  const flaggedOrder = store.orders.find((o) => o.status === "picked_up" || o.status === "courier_assigned") ?? store.orders[0];
  if (flaggedOrder) {
    store.flagPinIssue(flaggedOrder.id);
    return {
      replyText: `Safety escalation logged for ${flaggedOrder.orderCode}. Escrow is frozen while we place a 30-second verification call to the buyer.`,
      toolUsed: "escalate_dispute_or_delay",
      usedFallback: true,
    };
  }
  return {
    replyText: "All active deliveries are currently on schedule with no safety escalations.",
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

/**
 * Executes one conversational turn using the official @google/genai Interactions API
 * with a strict 10-second timeout so Twilio webhooks never hang.
 */
export async function runVoiceTurn(params: {
  role: VoiceRole;
  userPrompt: string;
  previousInteractionId?: string;
}): Promise<VoiceTurnResult> {
  const startedAt = Date.now();
  const apiKey = config.geminiApiKey;
  console.log(`[VoiceAI] start role=${params.role} model=${MODEL_NAME}`);

  if (!apiKey || apiKey === "your_gemini_api_key_here") {
    const res = runLocalFallback(params.role, params.userPrompt);
    console.log(`[VoiceAI] done ms=${Date.now() - startedAt} usedFallback=true (no key) tool=${res.toolUsed ?? "none"}`);
    return res;
  }

  try {
    const ai = new GoogleGenAI({ apiKey, httpOptions: { timeout: VOICE_TIMEOUT_MS } });
    const interaction = await withTimeout(
      ai.interactions.create({
        model: MODEL_NAME,
        system_instruction: getSystemInstruction(params.role),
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
      const toolResult = executeTool(fnName, fnArgs);

      const finalInteraction = await withTimeout(
        ai.interactions.create({
          model: MODEL_NAME,
          system_instruction: getSystemInstruction(params.role),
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

      console.log(`[VoiceAI] done ms=${Date.now() - startedAt} usedFallback=false tool=${fnName}`);
      return {
        replyText: finalInteraction.output_text ?? "Action completed.",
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
    const res = runLocalFallback(params.role, params.userPrompt);
    console.log(`[VoiceAI] done ms=${Date.now() - startedAt} usedFallback=true tool=${res.toolUsed ?? "none"}`);
    return res;
  }
}
