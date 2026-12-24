"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { AdminDashboard } from "@/components/AdminDashboard";
import { CourierPledgeModal } from "@/components/CourierPledgeModal";
import { CourierPortal } from "@/components/CourierPortal";
import { Navbar } from "@/components/Navbar";
import { RestaurantPortal } from "@/components/RestaurantPortal";
import { StudentMarketplace } from "@/components/StudentMarketplace";
import { StudentVerifyModal, VerifiedStudentInfo } from "@/components/StudentVerifyModal";
import { VoiceSandbox } from "@/components/VoiceSandbox";
import { simulateVoiceTurn } from "@/lib/api";
import { Lang } from "@/lib/i18n";
import {
  INITIAL_BATCHES,
  INITIAL_COURIER,
  INITIAL_DISPUTES,
  INITIAL_IMPACT,
  INITIAL_ORDERS,
  INITIAL_RESTAURANTS,
} from "@/lib/mockData";
import { calculateDynamicPrice, isAccountUnlocked } from "@/lib/pricing";
import { fetchLiveCatalog, subscribeToLiveBatches } from "@/lib/supabase";
import {
  CourierProfile,
  DisputeCase,
  FoodBatch,
  ImpactMetrics,
  OrderItem,
  Restaurant,
  RoleTab,
  StorageType,
  VoiceRole,
  VoiceTranscriptEntry,
} from "@/lib/types";

const DEFAULT_PROMPTS: Record<VoiceRole, string> = {
  restaurant: "We have 10 portions of hot Samarkand plov left, halal, closing in 50 minutes.",
  student: "I have $2.50, what hot halal meal is closest to Dorm #3?",
  courier: "Accept the batch order for Dorm #3",
  safety_check: "Buyer is not opening door or giving PIN for SF-101",
};

export default function StudentFoodAIApp() {
  const [activeTab, setActiveTab] = useState<RoleTab>("student");
  const [lang, setLang] = useState<Lang>("en");
  const [dbConnected, setDbConnected] = useState<boolean>(false);

  const [restaurants, setRestaurants] = useState<Restaurant[]>(INITIAL_RESTAURANTS);
  const [batches, setBatches] = useState<FoodBatch[]>(INITIAL_BATCHES);
  const [orders, setOrders] = useState<OrderItem[]>(INITIAL_ORDERS);
  const [courier, setCourier] = useState<CourierProfile>(INITIAL_COURIER);
  const [disputes, setDisputes] = useState<DisputeCase[]>(INITIAL_DISPUTES);
  const [impact, setImpact] = useState<ImpactMetrics>(INITIAL_IMPACT);
  const [timeShiftMin, setTimeShiftMin] = useState<number>(0);
  const [ownContainer, setOwnContainer] = useState<boolean>(true);
  const [toast, setToast] = useState<string | null>(null);

  const [verifyOpen, setVerifyOpen] = useState<boolean>(false);
  const [pledgeOpen, setPledgeOpen] = useState<boolean>(false);
  const [verifiedStudent, setVerifiedStudent] = useState<VerifiedStudentInfo | null>({
    fullName: "Azizbek Tursunov",
    university: "Tashkent State University of Economics",
    universityEmail: "aziz@student.edu",
    studentIdCode: "TSUE-2027-0412",
    dormRoom: "Dorm #3, Room 308",
  });

  const [voiceRole, setVoiceRole] = useState<VoiceRole>("restaurant");
  const [voiceInput, setVoiceInput] = useState<string>(DEFAULT_PROMPTS.restaurant);
  const [voiceBusy, setVoiceBusy] = useState<boolean>(false);
  const [transcript, setTranscript] = useState<VoiceTranscriptEntry[]>([
    {
      speaker: "ai",
      text: "Twilio ConversationRelay ready (model: gemini-helium). Try any voice command or call our campus line!",
    },
  ]);

  const showToast = useCallback((msg: string) => {
    setToast(msg);
    setTimeout(() => setToast(null), 4000);
  }, []);

  const syncFromSupabase = useCallback(async () => {
    const res = await fetchLiveCatalog();
    if (res.connected) {
      setDbConnected(true);
      if (res.restaurants && res.restaurants.length > 0) {
        setRestaurants(res.restaurants);
      }
      if (res.batches && res.batches.length > 0) {
        setBatches(res.batches);
      }
    }
  }, []);

  useEffect(() => {
    void syncFromSupabase();
    const unsubscribe = subscribeToLiveBatches(() => {
      void syncFromSupabase();
    });
    return () => {
      unsubscribe();
    };
  }, [syncFromSupabase]);

  const pricedBatches = useMemo(() => {
    return batches.map((b) => {
      const effectiveMinLeft = Math.max(0, b.minutesLeft - timeShiftMin);
      const calc = calculateDynamicPrice(
        b.originalPrice,
        b.minPrice,
        b.totalWindowMinutes,
        effectiveMinLeft,
        b.initialQty,
        b.remainingQty
      );
      return { ...b, effectiveMinLeft, ...calc };
    });
  }, [batches, timeShiftMin]);

  const addBatch = (payload: {
    restaurantId: string;
    title: string;
    quantity: number;
    originalPrice: number;
    minPrice: number;
    minutesLeft: number;
    storageType: StorageType;
    allergens: string[];
    sourceChannel: "voice_ai" | "merchant_web";
  }) => {
    const rest = restaurants.find((r) => r.id === payload.restaurantId) ?? restaurants[0];
    const newBatch: FoodBatch = {
      id: `batch-${Date.now()}`,
      restaurantId: rest.id,
      restaurantName: rest.name,
      title: payload.title,
      storageType: payload.storageType,
      allergens: payload.allergens,
      cookedAt: "20:20",
      expiresAt: "23:10",
      minutesLeft: payload.minutesLeft,
      totalWindowMinutes: Math.max(payload.minutesLeft, 120),
      originalPrice: payload.originalPrice,
      minPrice: payload.minPrice,
      initialQty: payload.quantity,
      remainingQty: payload.quantity,
      distanceKm: rest.distanceKm,
      walkMinutes: rest.walkMinutes,
      freshnessScore: rest.freshnessScore,
      verifiedFresh: rest.verifiedFresh,
      sourceChannel: payload.sourceChannel,
      status: "active",
    };
    setBatches((prev) => [newBatch, ...prev]);
    showToast(`Published ${newBatch.initialQty}x ${newBatch.title} live!`);
  };

  const handleReserve = (batchId: string, mode: "self_pickup" | "student_delivery") => {
    if (!verifiedStudent) {
      setVerifyOpen(true);
      showToast("Please verify your Student ID first.");
      return;
    }
    const target = pricedBatches.find((b) => b.id === batchId);
    if (!target || target.remainingQty <= 0) return;

    const ecoDiscount = mode === "self_pickup" && ownContainer ? Number((target.currentPrice * 0.05).toFixed(2)) : 0;
    const deliveryFee = mode === "student_delivery" ? 0.45 : 0;
    const pin = String(1000 + Math.floor(Math.random() * 9000));
    const code = `SF-${100 + orders.length + 1}`;

    setBatches((prev) =>
      prev.map((b) =>
        b.id === batchId
          ? { ...b, remainingQty: b.remainingQty - 1, status: b.remainingQty - 1 === 0 ? "sold_out" : "active" }
          : b
      )
    );

    const newOrder: OrderItem = {
      id: `ord-${Date.now()}`,
      orderCode: code,
      batchId: target.id,
      batchTitle: target.title,
      restaurantName: target.restaurantName,
      studentName: verifiedStudent.fullName,
      studentDorm: verifiedStudent.dormRoom,
      quantity: 1,
      fulfillmentMode: mode,
      bringOwnContainer: mode === "self_pickup" && ownContainer,
      unitPriceUsd: target.currentPrice,
      ecoDiscountUsd: ecoDiscount,
      deliveryFeeUsd: deliveryFee,
      totalPaidUsd: Number((target.currentPrice - ecoDiscount + deliveryFee).toFixed(2)),
      pickupQrCode: `QR-${code}`,
      deliveryPin: pin,
      courierName: mode === "student_delivery" && courier.isOnline ? courier.name : null,
      status: mode === "student_delivery" ? (courier.isOnline ? "courier_assigned" : "batched_for_courier") : "reserved",
      escrowStatus: "held",
      pinIssueFlagged: false,
    };

    setOrders((prev) => [newOrder, ...prev]);
    showToast(`Order ${code} held in Escrow! Delivery PIN: ${pin}`);
  };

  const handlePickupQr = (orderId: string) => {
    setOrders((prev) => prev.map((o) => (o.id === orderId ? { ...o, status: "picked_up" } : o)));
    showToast("Handshake #1 complete: Courier scanned Restaurant Pickup QR.");
  };

  const handleVerifyPin = (order: OrderItem, rawPin: string) => {
    if (rawPin.trim() !== order.deliveryPin) {
      showToast("Invalid PIN! Golden Rule: never hand over food without matching 4-digit PIN.");
      return;
    }
    setOrders((prev) =>
      prev.map((o) => (o.id === order.id ? { ...o, status: "delivered", escrowStatus: "released" } : o))
    );
    const batch = batches.find((b) => b.id === order.batchId);
    const saved = Math.max(0, (batch?.originalPrice ?? order.unitPriceUsd * 2) - order.unitPriceUsd) + order.ecoDiscountUsd;
    const payout = order.fulfillmentMode === "student_delivery" ? 1.3 : 0;

    setImpact((prev) => ({
      totalMealsRescued: prev.totalMealsRescued + order.quantity,
      totalFoodKgRescued: Number((prev.totalFoodKgRescued + 0.45 * order.quantity).toFixed(2)),
      totalCo2KgPrevented: Number((prev.totalCo2KgPrevented + 1.15 * order.quantity).toFixed(2)),
      totalStudentSavingsUsd: Number((prev.totalStudentSavingsUsd + saved).toFixed(2)),
      totalRestaurantRecoveredUsd: Number((prev.totalRestaurantRecoveredUsd + order.unitPriceUsd * 0.88).toFixed(2)),
      totalCourierEarningsUsd: Number((prev.totalCourierEarningsUsd + payout).toFixed(2)),
    }));
    if (payout > 0) {
      setCourier((c) => ({
        ...c,
        completedDeliveries: c.completedDeliveries + 1,
        totalEarningsUsd: Number((c.totalEarningsUsd + payout).toFixed(2)),
      }));
    }
    showToast(`Handshake #2 verified! Escrow released for ${order.orderCode}.`);
  };

  const handleFlagPinIssue = (order: OrderItem) => {
    setOrders((prev) =>
      prev.map((o) =>
        o.id === order.id ? { ...o, status: "disputed", escrowStatus: "disputed_hold", pinIssueFlagged: true } : o
      )
    );
    setDisputes((prev) => [
      {
        id: `dsp-${Date.now()}`,
        orderCode: order.orderCode,
        targetRole: "student",
        category: "missing_pin",
        description: "Courier logged GPS + arrival photo. 30-sec Twilio Voice AI call triggered to verify buyer receipt.",
        trustWeightUsed: 1.0,
        collusionFlag: false,
        crossBuyerFreshYes: 0,
        crossBuyerFreshNo: 0,
        status: "investigating",
        appealState: "none",
      },
      ...prev,
    ]);
    showToast(`30s Twilio safety call triggered for ${order.orderCode}.`);
  };

  const handleRunVoice = async () => {
    const prompt = voiceInput.trim();
    if (!prompt) return;
    setVoiceBusy(true);
    setTranscript((prev) => [...prev, { speaker: "caller", text: prompt }]);

    const remote = await simulateVoiceTurn(voiceRole, prompt);
    if (remote) {
      setTranscript((prev) => [
        ...prev,
        ...(remote.toolUsed ? [{ speaker: "tool" as const, text: `Called ${remote.toolUsed}()` }] : []),
        { speaker: "ai", text: remote.replyText },
      ]);
      setVoiceBusy(false);
      return;
    }

    if (voiceRole === "restaurant") {
      const qtyMatch = prompt.match(/(\d+)/);
      const qty = qtyMatch ? Number(qtyMatch[1]) : 8;
      addBatch({
        restaurantId: restaurants[0]?.id ?? "rest-1",
        title: prompt.toLowerCase().includes("samsa") ? "Tandoor Samsa Combo" : "Evening Samarkand Plov",
        quantity: qty,
        originalPrice: 4.4,
        minPrice: 1.35,
        minutesLeft: 50,
        storageType: "hot",
        allergens: ["halal"],
        sourceChannel: "voice_ai",
      });
      setTranscript((prev) => [
        ...prev,
        { speaker: "tool", text: `publish_surplus_batch(qty=${qty}, storage='hot', allergens=['halal'])` },
        { speaker: "ai", text: `Published ${qty} fresh surplus portions live for verified students!` },
      ]);
    } else if (voiceRole === "student") {
      const cheapest = [...pricedBatches].sort((a, b) => a.currentPrice - b.currentPrice)[0];
      setTranscript((prev) => [
        ...prev,
        { speaker: "tool", text: "search_student_meals(max_budget=2.50)" },
        {
          speaker: "ai",
          text: cheapest
            ? `Best option is ${cheapest.title} at $${cheapest.currentPrice.toFixed(2)} (${cheapest.discountPercent}% off, ${cheapest.walkMinutes} min walk).`
            : "No meals currently available.",
        },
      ]);
    } else if (voiceRole === "courier") {
      const openOrder = orders.find((o) => o.status !== "delivered");
      setTranscript((prev) => [
        ...prev,
        { speaker: "tool", text: `accept_courier_batch(order='${openOrder?.orderCode ?? "SF-101"}')` },
        {
          speaker: "ai",
          text: `Assigned! Scan pickup QR ${openOrder?.pickupQrCode ?? "QR-101"} first, then verify buyer's 4-digit PIN BEFORE handing over food.`,
        },
      ]);
    } else if (orders[0]) {
      handleFlagPinIssue(orders[0]);
      setTranscript((prev) => [
        ...prev,
        { speaker: "tool", text: `escalate_dispute_or_delay(order='${orders[0].orderCode}')` },
        { speaker: "ai", text: `Safety escalation logged for ${orders[0].orderCode}. Escrow frozen while Twilio calls the buyer.` },
      ]);
    }
    setVoiceBusy(false);
  };

  return (
    <div className="mx-auto max-w-7xl px-4 py-6 sm:px-6 lg:px-8">
      {toast && (
        <div className="fixed bottom-5 right-5 z-50 rounded-xl border border-emerald-500/40 bg-slate-900/95 px-4 py-3 text-sm font-medium text-emerald-300 shadow-2xl">
          {toast}
        </div>
      )}

      <StudentVerifyModal
        open={verifyOpen}
        current={verifiedStudent}
        onClose={() => setVerifyOpen(false)}
        onVerify={(info) => {
          setVerifiedStudent(info);
          showToast(`Verified student: ${info.fullName} (${info.studentIdCode})`);
        }}
      />

      <CourierPledgeModal
        open={pledgeOpen}
        alreadyAccepted={courier.agreementAccepted}
        onClose={() => setPledgeOpen(false)}
        onAccept={() => {
          setCourier((c) => ({ ...c, agreementAccepted: true, isOnline: true }));
          showToast("Digital Courier Agreement signed! Runner mode enabled.");
        }}
      />

      <Navbar
        activeTab={activeTab}
        lang={lang}
        dbConnected={dbConnected}
        verifiedStudentName={verifiedStudent?.fullName ?? null}
        onSelectTab={setActiveTab}
        onToggleLang={() => setLang((l) => (l === "en" ? "uz" : "en"))}
        onOpenVerify={() => setVerifyOpen(true)}
      />

      <VoiceSandbox
        voiceRole={voiceRole}
        voiceInput={voiceInput}
        voiceBusy={voiceBusy}
        transcript={transcript}
        timeShiftMin={timeShiftMin}
        onChangeRole={(r) => {
          setVoiceRole(r);
          setVoiceInput(DEFAULT_PROMPTS[r]);
        }}
        onChangeInput={setVoiceInput}
        onRunVoice={handleRunVoice}
        onChangeTimeShift={setTimeShiftMin}
        onNotify={showToast}
      />

      {activeTab === "student" && (
        <StudentMarketplace
          batches={pricedBatches}
          lang={lang}
          ownContainer={ownContainer}
          courierOnline={courier.isOnline}
          onToggleContainer={setOwnContainer}
          onReserve={handleReserve}
        />
      )}

      {activeTab === "restaurant" && (
        <RestaurantPortal
          restaurants={restaurants}
          onPublishManual={(payload) => addBatch({ ...payload, sourceChannel: "merchant_web" })}
        />
      )}

      {activeTab === "courier" && (
        <CourierPortal
          courier={courier}
          orders={orders}
          onOpenPledge={() => setPledgeOpen(true)}
          onToggleOnline={() => {
            if (!courier.agreementAccepted) {
              setPledgeOpen(true);
              return;
            }
            if (!courier.isOnline && !isAccountUnlocked(courier.suspendedUntil, courier.unpaidDebtUsd)) {
              showToast("Account locked: BOTH 6-month suspension expiry and debt repayment are required.");
              return;
            }
            setCourier((c) => ({ ...c, isOnline: !c.isOnline }));
          }}
          onSimulateBreach={() => {
            setCourier((c) => ({
              ...c,
              suspendedUntil: new Date(Date.now() + 180 * 86400 * 1000).toISOString(),
              unpaidDebtUsd: 4.5,
              isOnline: false,
            }));
            showToast("Simulated breach: 6-month suspension + $4.50 debt applied.");
          }}
          onPayDebt={() => {
            setCourier((c) => ({ ...c, unpaidDebtUsd: 0 }));
            showToast("Debt settled ($0.00). Account stays locked until 6-month timer expires.");
          }}
          onResetLock={() => {
            setCourier((c) => ({ ...c, suspendedUntil: null, unpaidDebtUsd: 0, isOnline: true }));
            showToast("Demo account restored to active state.");
          }}
          onPickupQr={handlePickupQr}
          onVerifyPin={handleVerifyPin}
          onFlagPinIssue={handleFlagPinIssue}
        />
      )}

      {activeTab === "admin" && <AdminDashboard impact={impact} disputes={disputes} />}
    </div>
  );
}
