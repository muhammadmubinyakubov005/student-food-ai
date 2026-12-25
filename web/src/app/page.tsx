"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AdminDashboard } from "@/components/AdminDashboard";
import { AuthModal } from "@/components/AuthModal";
import { CourierPledgeModal } from "@/components/CourierPledgeModal";
import { CourierPortal } from "@/components/CourierPortal";
import { Navbar } from "@/components/Navbar";
import { RestaurantPortal } from "@/components/RestaurantPortal";
import { StudentMarketplace } from "@/components/StudentMarketplace";
import { StudentVerifyModal, VerifiedStudentInfo } from "@/components/StudentVerifyModal";
import { VoiceSandbox } from "@/components/VoiceSandbox";
import {
  confirmRemotePickup,
  createRemoteOrder,
  fetchRemoteState,
  flagRemotePinIssue,
  getDashboardWsUrl,
  mapRemoteBatches,
  mapRemoteCourier,
  mapRemoteOrders,
  payRemoteCourierDebt,
  publishRemoteBatch,
  refundRemoteOrder,
  RemoteSnapshot,
  resetRemoteCourierLock,
  resetRemoteDemo,
  resolveRemoteDispute,
  runRemoteSundayPayout,
  sendTwilioSms,
  setApiRoleContext,
  signRemoteCourierAgreement,
  simulateRemoteCourierBreach,
  simulateVoiceTurn,
  testClickWebhook,
  testPaymeWebhook,
  toggleRemoteCourier,
  triggerOutboundCall,
  updateRemoteRestaurantCommission,
  updateRemoteRestaurantStatus,
  verifyRemoteDeliveryPin,
  verifyRemoteStudentApplication,
} from "@/lib/api";
import { CurrencyCode, DEFAULT_UZS_RATE, formatMoney } from "@/lib/currency";
import { Lang } from "@/lib/i18n";
import {
  INITIAL_BATCHES,
  INITIAL_COURIER,
  INITIAL_COURIERS,
  INITIAL_DISPUTES,
  INITIAL_IMPACT,
  INITIAL_ORDERS,
  INITIAL_RESTAURANTS,
} from "@/lib/mockData";
import { calculateDynamicPrice, isAccountUnlocked } from "@/lib/pricing";
import { fetchLiveCatalog, getSupabaseBrowser, subscribeToLiveBatches } from "@/lib/supabase";
import {
  AuditLogItem,
  AuthUserProfile,
  CourierProfile,
  DisputeCase,
  FoodBatch,
  ImpactMetrics,
  OrderItem,
  PaymentItem,
  Restaurant,
  RoleTab,
  StorageType,
  StudentApplication,
  VoiceLogItem,
  VoiceRole,
  VoiceTranscriptEntry,
  WeeklyPayoutSummary,
} from "@/lib/types";

const DEFAULT_PROMPTS: Record<Lang, Record<VoiceRole, string>> = {
  en: {
    restaurant: "We have 10 portions of hot Samarkand plov left, halal, closing in 50 minutes.",
    student: "What hot halal meal is available under $3?",
    courier: "Accept the batch order SF-101 for Dorm #3",
    safety_check: "Buyer is not opening door or giving PIN for SF-101",
  },
  uz: {
    restaurant: "Bizda 10 porsiya issiq Samarqand palovi qoldi, halol, 50 daqiqada yopilamiz.",
    student: "3 dollargacha qanday issiq halol ovqat bor?",
    courier: "3-yotoqxona uchun SF-101 buyurtmasini qabul qilaman",
    safety_check: "SF-101 buyurtmasida xaridor eshikni ochmayapti va PIN bermayapti",
  },
};

const VALID_ROLES: RoleTab[] = ["student", "restaurant", "courier", "admin"];

function safeGetStorage(key: string): string | null {
  try {
    return typeof window !== "undefined" ? window.localStorage.getItem(key) : null;
  } catch {
    return null;
  }
}

function safeSetStorage(key: string, value: string): void {
  try {
    if (typeof window !== "undefined") {
      window.localStorage.setItem(key, value);
    }
  } catch {
    // Ignore restricted WebView storage
  }
}

function cleanSpeechText(raw: string): string {
  return raw
    .replace(/[*_`#>~]+/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function base64ToBlob(base64: string, mimeType: string): Blob {
  const byteStr = atob(base64);
  const bytes = new Uint8Array(byteStr.length);
  for (let i = 0; i < byteStr.length; i++) {
    bytes[i] = byteStr.charCodeAt(i);
  }
  return new Blob([bytes], { type: mimeType });
}

export default function StudentFoodAIApp() {
  const [activeTab, setActiveTab] = useState<RoleTab>("student");
  const [lang, setLang] = useState<Lang>("en");
  const [currency, setCurrency] = useState<CurrencyCode>("USD");
  const [uzsRate, setUzsRate] = useState<number>(DEFAULT_UZS_RATE);
  const [detectedCountry, setDetectedCountry] = useState<string>("");
  const [dbConnected, setDbConnected] = useState<boolean>(false);
  const [wsConnected, setWsConnected] = useState<boolean>(false);

  const [authUser, setAuthUser] = useState<AuthUserProfile | null>(null);
  const [authOpen, setAuthOpen] = useState<boolean>(false);
  const [rbacLocked, setRbacLocked] = useState<boolean>(false);

  const [restaurants, setRestaurants] = useState<Restaurant[]>(INITIAL_RESTAURANTS);
  const [studentApplications, setStudentApplications] = useState<StudentApplication[]>([]);
  const [batches, setBatches] = useState<FoodBatch[]>(INITIAL_BATCHES);
  const [orders, setOrders] = useState<OrderItem[]>(INITIAL_ORDERS);
  const [payments, setPayments] = useState<PaymentItem[]>([]);
  const [weeklyPayouts, setWeeklyPayouts] = useState<WeeklyPayoutSummary | null>(null);
  const [couriers, setCouriers] = useState<CourierProfile[]>(INITIAL_COURIERS);
  const courier = couriers[0] ?? INITIAL_COURIER;
  const [disputes, setDisputes] = useState<DisputeCase[]>(INITIAL_DISPUTES);
  const [voiceLogs, setVoiceLogs] = useState<VoiceLogItem[]>([]);
  const [auditLogs, setAuditLogs] = useState<AuditLogItem[]>([]);
  const [impact, setImpact] = useState<ImpactMetrics>(INITIAL_IMPACT);

  const [timeShiftMin, setTimeShiftMin] = useState<number>(0);
  const [ownContainer, setOwnContainer] = useState<boolean>(true);
  const [toast, setToast] = useState<string | null>(null);
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const voiceServerActiveRef = useRef<boolean>(false);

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
  const [voiceInput, setVoiceInput] = useState<string>(DEFAULT_PROMPTS.en.restaurant);
  const [phoneNumber, setPhoneNumber] = useState<string>("+998200127556");
  const [voiceBusy, setVoiceBusy] = useState<boolean>(false);
  const [callBusy, setCallBusy] = useState<boolean>(false);
  const [smsBusy, setSmsBusy] = useState<boolean>(false);
  const [smsBusyOrderId, setSmsBusyOrderId] = useState<string | null>(null);
  const [publishBusy, setPublishBusy] = useState<boolean>(false);
  const [resetBusy, setResetBusy] = useState<boolean>(false);
  const [audioEnabled, setAudioEnabled] = useState<boolean>(true);
  const [speaking, setSpeaking] = useState<boolean>(false);
  const [voiceEngineLabel, setVoiceEngineLabel] = useState<string>("Gemini 3.8 HD Voice");
  const audioElRef = useRef<HTMLAudioElement | null>(null);
  const audioUrlRef = useRef<string | null>(null);
  const [transcript, setTranscript] = useState<VoiceTranscriptEntry[]>([
    {
      speaker: "ai",
      text: "Student Food AI Voice ready! Try a Quick Demo chip, speak via Mic, or test live Twilio SMS/Call.",
    },
  ]);

  const showToast = useCallback((msg: string) => {
    setToast(msg);
    if (toastTimerRef.current) {
      clearTimeout(toastTimerRef.current);
    }
    toastTimerRef.current = setTimeout(() => {
      setToast(null);
      toastTimerRef.current = null;
    }, 5000);
  }, []);

  useEffect(() => {
    return () => {
      if (toastTimerRef.current) {
        clearTimeout(toastTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    let active = true;
    const manualCurrency = safeGetStorage("sf_currency_manual");
    const manualLang = safeGetStorage("sf_lang_manual");

    if (manualCurrency === "UZS" || manualCurrency === "USD") {
      setCurrency(manualCurrency);
    }
    if (manualLang === "uz" || manualLang === "en") {
      setLang(manualLang);
      setVoiceInput(DEFAULT_PROMPTS[manualLang].restaurant);
    }

    let tzIsUz = false;
    try {
      const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || "";
      tzIsUz = /tashkent|samarkand/i.test(tz);
    } catch {
      tzIsUz = false;
    }

    if (!manualCurrency && tzIsUz) {
      setCurrency("UZS");
    }
    if (!manualLang && tzIsUz) {
      setLang("uz");
      setVoiceInput(DEFAULT_PROMPTS.uz.restaurant);
    }

    void fetch("/api/geo", { cache: "no-store" })
      .then((res) => (res.ok ? res.json() : null))
      .then(
        (
          data: {
            country?: string;
            currency?: CurrencyCode;
            defaultLang?: Lang;
            uzsRate?: number;
          } | null
        ) => {
          if (!active || !data) return;
          if (data.country) setDetectedCountry(data.country);
          if (typeof data.uzsRate === "number" && data.uzsRate > 1000) {
            setUzsRate(data.uzsRate);
          }
          if (!manualCurrency && data.country && data.country !== "UNKNOWN") {
            setCurrency(data.country === "UZ" ? "UZS" : "USD");
          }
          if (!manualLang && data.country && data.country !== "UNKNOWN") {
            const nextLang: Lang = data.defaultLang === "uz" ? "uz" : "en";
            setLang(nextLang);
            setVoiceInput(DEFAULT_PROMPTS[nextLang].restaurant);
          }
        }
      )
      .catch(() => {
        // Ignore network errors and keep timezone/manual fallback
      });

    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    setApiRoleContext(rbacLocked && authUser ? authUser.role : null);
    if (rbacLocked && authUser && authUser.role !== "admin" && activeTab !== authUser.role) {
      setActiveTab(authUser.role);
    }
  }, [rbacLocked, authUser, activeTab]);

  useEffect(() => {
    const sb = getSupabaseBrowser();
    if (!sb) return;
    void sb.auth.getSession().then(({ data }) => {
      const user = data.session?.user;
      if (user) {
        const rawRole = String(user.user_metadata?.role ?? "student");
        const role: RoleTab = VALID_ROLES.includes(rawRole as RoleTab)
          ? (rawRole as RoleTab)
          : "student";
        setAuthUser({
          id: user.id,
          email: user.email ?? "",
          fullName: String(user.user_metadata?.full_name ?? user.email ?? "User"),
          role,
          source: "supabase",
        });
      }
    });
    const { data: sub } = sb.auth.onAuthStateChange((_event, session) => {
      const user = session?.user;
      if (user) {
        const rawRole = String(user.user_metadata?.role ?? "student");
        const role: RoleTab = VALID_ROLES.includes(rawRole as RoleTab)
          ? (rawRole as RoleTab)
          : "student";
        setAuthUser({
          id: user.id,
          email: user.email ?? "",
          fullName: String(user.user_metadata?.full_name ?? user.email ?? "User"),
          role,
          source: "supabase",
        });
      }
    });
    return () => {
      sub.subscription.unsubscribe();
    };
  }, []);

  const applyRemoteSnapshot = useCallback((snapshot?: RemoteSnapshot) => {
    if (!snapshot) return;
    voiceServerActiveRef.current = true;
    if (snapshot.restaurants && snapshot.restaurants.length > 0) {
      setRestaurants(snapshot.restaurants);
    }
    if (snapshot.studentApplications) {
      setStudentApplications(snapshot.studentApplications);
    }
    if (snapshot.batches) {
      setBatches(mapRemoteBatches(snapshot.batches));
    }
    if (snapshot.orders) {
      setOrders(mapRemoteOrders(snapshot.orders));
    }
    if (snapshot.payments) {
      setPayments(snapshot.payments);
    }
    if (snapshot.weeklyPayouts) {
      setWeeklyPayouts(snapshot.weeklyPayouts);
    }
    if (snapshot.couriers && snapshot.couriers.length > 0) {
      setCouriers(snapshot.couriers.map(mapRemoteCourier));
    }
    if (snapshot.disputes) {
      setDisputes(snapshot.disputes);
    }
    if (snapshot.voiceLogs) {
      setVoiceLogs(snapshot.voiceLogs);
    }
    if (snapshot.auditLogs) {
      setAuditLogs(snapshot.auditLogs);
    }
    if (snapshot.impact) {
      setImpact(snapshot.impact);
    }
  }, []);

  const syncFromSupabase = useCallback(async () => {
    const res = await fetchLiveCatalog();
    if (res.connected) {
      setDbConnected(true);
      if (!voiceServerActiveRef.current) {
        if (res.restaurants && res.restaurants.length > 0) {
          setRestaurants(res.restaurants);
        }
        if (res.batches && res.batches.length > 0) {
          setBatches(res.batches);
        }
      }
    }
  }, []);

  useEffect(() => {
    let active = true;
    let ws: WebSocket | null = null;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let attempts = 0;
    const maxAttempts = 6;

    void fetchRemoteState().then((snapshot) => {
      if (active && snapshot) {
        applyRemoteSnapshot(snapshot);
      }
    });

    void syncFromSupabase();
    const unsubscribeDb = subscribeToLiveBatches(() => {
      void syncFromSupabase();
    });

    const connectWs = () => {
      if (!active || attempts >= maxAttempts) return;
      attempts += 1;
      try {
        ws = new WebSocket(getDashboardWsUrl());
        ws.onopen = () => {
          if (!active) return;
          attempts = 0;
          setWsConnected(true);
        };
        ws.onclose = () => {
          if (!active) return;
          setWsConnected(false);
          if (attempts < maxAttempts) {
            reconnectTimer = setTimeout(connectWs, 5000);
          }
        };
        ws.onerror = () => {
          if (active) setWsConnected(false);
        };
        ws.onmessage = (event) => {
          try {
            const parsed = JSON.parse(String(event.data)) as {
              type?: string;
              data?: RemoteSnapshot;
            };
            if (parsed.type === "state_update" && parsed.data) {
              applyRemoteSnapshot(parsed.data);
            }
          } catch {
            // Ignore malformed ws message
          }
        };
      } catch {
        setWsConnected(false);
      }
    };

    connectWs();

    return () => {
      active = false;
      unsubscribeDb();
      if (reconnectTimer) clearTimeout(reconnectTimer);
      if (ws) ws.close();
    };
  }, [applyRemoteSnapshot, syncFromSupabase]);

  const verifiedRestaurantIds = useMemo(() => {
    return new Set(
      restaurants
        .filter((r) => (r.verificationStatus ?? "verified") === "verified")
        .map((r) => r.id)
    );
  }, [restaurants]);

  const pricedBatches = useMemo(() => {
    return batches
      .filter((b) => verifiedRestaurantIds.size === 0 || verifiedRestaurantIds.has(b.restaurantId))
      .map((b) => {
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
  }, [batches, timeShiftMin, verifiedRestaurantIds]);

  const addBatch = async (payload: {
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
    setPublishBusy(true);
    const remote = await publishRemoteBatch({
      restaurantId: payload.restaurantId,
      title: payload.title,
      quantity: payload.quantity,
      originalPrice: payload.originalPrice,
      minPrice: payload.minPrice,
      minutesUntilClose: payload.minutesLeft,
      storageType: payload.storageType,
      allergens: payload.allergens,
      sourceChannel: payload.sourceChannel,
    });
    setPublishBusy(false);

    if (remote.ok && remote.data?.state) {
      applyRemoteSnapshot(remote.data.state);
      showToast(`Published ${payload.quantity}x ${payload.title} live!`);
      return;
    }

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
    showToast(`Published ${newBatch.initialQty}x ${newBatch.title} (local demo fallback).`);
  };

  const handleReserve = async (batchId: string, mode: "self_pickup" | "student_delivery") => {
    if (!verifiedStudent) {
      setVerifyOpen(true);
      showToast("Please verify your Student ID first.");
      return;
    }
    const target = pricedBatches.find((b) => b.id === batchId);
    if (!target || target.remainingQty <= 0) return;

    const remote = await createRemoteOrder({
      batchId,
      quantity: 1,
      studentName: verifiedStudent.fullName,
      studentDorm: verifiedStudent.dormRoom,
      fulfillmentMode: mode,
      bringOwnContainer: mode === "self_pickup" && ownContainer,
      sourceChannel: "web",
    });

    if (remote.ok && remote.data) {
      applyRemoteSnapshot(remote.data.state);
      showToast(`Order ${remote.data.orderCode} held in Escrow! PIN: ${remote.data.deliveryPin}`);
      return;
    }

    const ecoDiscount =
      mode === "self_pickup" && ownContainer ? Number((target.currentPrice * 0.05).toFixed(2)) : 0;
    const deliveryFee = mode === "student_delivery" ? 0.45 : 0;
    const pin = String(1000 + Math.floor(Math.random() * 9000));
    const code = `SF-${100 + orders.length + 1}`;

    setBatches((prev) =>
      prev.map((b) =>
        b.id === batchId
          ? {
              ...b,
              remainingQty: b.remainingQty - 1,
              status: b.remainingQty - 1 === 0 ? "sold_out" : "active",
            }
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
      status:
        mode === "student_delivery"
          ? courier.isOnline
            ? "courier_assigned"
            : "batched_for_courier"
          : "reserved",
      escrowStatus: "held",
      pinIssueFlagged: false,
    };

    setOrders((prev) => [newOrder, ...prev]);
    showToast(`Order ${code} held in Escrow! Delivery PIN: ${pin}`);
  };

  const handlePickupQr = async (orderId: string) => {
    const remote = await confirmRemotePickup(orderId);
    if (remote.ok && remote.data?.state) {
      applyRemoteSnapshot(remote.data.state);
      showToast("Handshake #1 complete: Courier scanned Restaurant Pickup QR.");
      return;
    }
    setOrders((prev) => prev.map((o) => (o.id === orderId ? { ...o, status: "picked_up" } : o)));
    showToast("Handshake #1 complete: Courier scanned Restaurant Pickup QR.");
  };

  const handleVerifyPin = async (order: OrderItem, rawPin: string) => {
    const pin = rawPin.trim();
    if (!pin) {
      showToast("Enter the 4-digit buyer Delivery PIN first.");
      return;
    }

    const remote = await verifyRemoteDeliveryPin(order.id, pin);
    if (remote.ok && remote.data?.state) {
      applyRemoteSnapshot(remote.data.state);
      showToast(`Handshake #2 verified! Escrow released for ${order.orderCode}.`);
      return;
    }
    if (
      !remote.ok &&
      remote.error &&
      remote.error !== "Failed to fetch" &&
      !remote.error.includes("aborted")
    ) {
      showToast(remote.error);
      return;
    }

    if (pin !== order.deliveryPin) {
      showToast("Invalid PIN! Golden Rule: never hand over food without matching 4-digit PIN.");
      return;
    }
    setOrders((prev) =>
      prev.map((o) =>
        o.id === order.id ? { ...o, status: "delivered", escrowStatus: "released" } : o
      )
    );
    showToast(`Handshake #2 verified! Escrow released for ${order.orderCode}.`);
  };

  const handleFlagPinIssue = async (order: OrderItem) => {
    const remote = await flagRemotePinIssue(order.id);
    if (remote.ok && remote.data?.state) {
      applyRemoteSnapshot(remote.data.state);
      showToast(`30s Twilio safety call triggered for ${order.orderCode}.`);
      return;
    }
    setOrders((prev) =>
      prev.map((o) =>
        o.id === order.id
          ? { ...o, status: "disputed", escrowStatus: "disputed_hold", pinIssueFlagged: true }
          : o
      )
    );
    showToast(`30s Twilio safety call triggered for ${order.orderCode}.`);
  };

  const handleToggleOnline = async () => {
    if (!courier.agreementAccepted) {
      setPledgeOpen(true);
      return;
    }
    if (!courier.isOnline && !isAccountUnlocked(courier.suspendedUntil, courier.unpaidDebtUsd)) {
      showToast("Account locked: BOTH 6-month suspension expiry and debt repayment are required.");
      return;
    }
    const remote = await toggleRemoteCourier(courier.id);
    if (remote.ok && remote.data?.state) {
      applyRemoteSnapshot(remote.data.state);
      return;
    }
    if (!remote.ok && remote.error && remote.error !== "Failed to fetch") {
      showToast(remote.error);
      return;
    }
    setCouriers((prev) =>
      prev.map((c, idx) => (idx === 0 ? { ...c, isOnline: !c.isOnline } : c))
    );
  };

  const handleAcceptPledge = async () => {
    const remote = await signRemoteCourierAgreement(courier.id);
    if (remote.ok && remote.data?.state) {
      applyRemoteSnapshot(remote.data.state);
    } else {
      setCouriers((prev) =>
        prev.map((c, idx) =>
          idx === 0 ? { ...c, agreementAccepted: true, isOnline: true } : c
        )
      );
    }
    showToast("Digital Courier Agreement signed! Runner mode enabled.");
  };

  const handleSimulateBreach = async () => {
    const remote = await simulateRemoteCourierBreach(courier.id, 4.5);
    if (remote.ok && remote.data?.state) {
      applyRemoteSnapshot(remote.data.state);
    } else {
      setCouriers((prev) =>
        prev.map((c, idx) =>
          idx === 0
            ? {
                ...c,
                suspendedUntil: new Date(Date.now() + 180 * 86400 * 1000).toISOString(),
                unpaidDebtUsd: 4.5,
                isOnline: false,
              }
            : c
        )
      );
    }
    showToast("Simulated breach: 6-month suspension + $4.50 debt applied.");
  };

  const handlePayDebt = async () => {
    const remote = await payRemoteCourierDebt(courier.id);
    if (remote.ok && remote.data?.state) {
      applyRemoteSnapshot(remote.data.state);
    } else {
      setCouriers((prev) =>
        prev.map((c, idx) => (idx === 0 ? { ...c, unpaidDebtUsd: 0 } : c))
      );
    }
    showToast("Debt settled ($0.00). Account stays locked until 6-month timer expires.");
  };

  const handleResetLock = async () => {
    const remote = await resetRemoteCourierLock(courier.id);
    if (remote.ok && remote.data?.state) {
      applyRemoteSnapshot(remote.data.state);
    } else {
      setCouriers((prev) =>
        prev.map((c, idx) =>
          idx === 0
            ? { ...c, suspendedUntil: null, unpaidDebtUsd: 0, isOnline: true }
            : c
        )
      );
    }
    showToast("Demo account restored to active state.");
  };

  const handleResolveDispute = async (
    disputeId: string,
    decision: "dismiss" | "approve_appeal" | "uphold"
  ) => {
    const remote = await resolveRemoteDispute(disputeId, decision);
    if (remote.ok && remote.data?.state) {
      applyRemoteSnapshot(remote.data.state);
    }
    showToast(`Dispute resolved: ${decision.replace("_", " ")}.`);
  };

  const handleUpdateRestaurantStatus = async (
    restaurantId: string,
    status: "verified" | "pending" | "suspended"
  ) => {
    const remote = await updateRemoteRestaurantStatus(restaurantId, status);
    if (remote.ok && remote.data?.state) {
      applyRemoteSnapshot(remote.data.state);
      showToast(`Restaurant status updated to ${status.toUpperCase()}.`);
    } else {
      showToast(remote.error ?? "Could not update restaurant status.");
    }
  };

  const handleUpdateCommission = async (restaurantId: string, rate: number) => {
    const remote = await updateRemoteRestaurantCommission(restaurantId, rate);
    if (remote.ok && remote.data?.state) {
      applyRemoteSnapshot(remote.data.state);
      showToast(`Commission updated to ${Math.round(rate * 100)}%.`);
    } else {
      showToast(remote.error ?? "Could not update commission.");
    }
  };

  const handleVerifyStudentApp = async (studentId: string, status: "verified" | "rejected") => {
    const remote = await verifyRemoteStudentApplication(studentId, status);
    if (remote.ok && remote.data?.state) {
      applyRemoteSnapshot(remote.data.state);
      showToast(`Student application marked as ${status.toUpperCase()}.`);
    } else {
      showToast(remote.error ?? "Could not verify student application.");
    }
  };

  const handleRefundOrder = async (orderId: string) => {
    const remote = await refundRemoteOrder(orderId, "Admin refund issued");
    if (remote.ok && remote.data?.state) {
      applyRemoteSnapshot(remote.data.state);
      showToast("Order refunded and recorded in immutable audit ledger.");
    } else {
      showToast(remote.error ?? "Refund failed.");
    }
  };

  const handleRunSundayPayout = async () => {
    const remote = await runRemoteSundayPayout();
    if (remote.ok && remote.data?.state) {
      applyRemoteSnapshot(remote.data.state);
      showToast("Sunday weekly payout batch executed (demo settlement)!");
    } else {
      showToast(remote.error ?? "Could not execute Sunday payout.");
    }
  };

  const handleTestPayme = async (orderCode: string) => {
    const remote = await testPaymeWebhook(orderCode);
    if (remote.ok && remote.data?.state) {
      applyRemoteSnapshot(remote.data.state);
      showToast(`Payme JSON-RPC webhook confirmed for ${orderCode}!`);
    } else {
      showToast(remote.error ?? "Payme webhook test failed.");
    }
  };

  const handleTestClick = async (orderCode: string) => {
    const remote = await testClickWebhook(orderCode);
    if (remote.ok && remote.data?.state) {
      applyRemoteSnapshot(remote.data.state);
      showToast(`Click Shop API webhook confirmed for ${orderCode}!`);
    } else {
      showToast(remote.error ?? "Click webhook test failed.");
    }
  };

  const handleResetDemo = async () => {
    setResetBusy(true);
    const remote = await resetRemoteDemo();
    setResetBusy(false);
    if (remote.ok && remote.data?.state) {
      applyRemoteSnapshot(remote.data.state);
      showToast("Live demo data reset to fresh pilot state!");
      return;
    }
    setRestaurants(INITIAL_RESTAURANTS);
    setBatches(INITIAL_BATCHES);
    setOrders(INITIAL_ORDERS);
    setCouriers(INITIAL_COURIERS);
    setDisputes(INITIAL_DISPUTES);
    setImpact(INITIAL_IMPACT);
    showToast("Local demo data reset!");
  };

  const handleCallPhone = async (phone: string) => {
    setCallBusy(true);
    const res = await triggerOutboundCall(phone, voiceRole, lang);
    setCallBusy(false);
    if (res.ok && !res.simulated) {
      showToast(
        lang === "uz"
          ? `${phone} ga qo'ng'iroq ketmoqda! Twilio Trial xabaridan keyin 1 ni bosing, qisqa signal (bip) eshitilgach o'zbek yoki ingliz tilida bemalol gapiring!`
          : `Calling ${phone} from +1 737-250-8034! Press 1 after the Twilio Trial message, wait for the short BEEP, then speak in Uzbek or English!`
      );
      setTranscript((prev) => [
        ...prev,
        {
          speaker: "tool",
          text: `Twilio outbound call initiated -> ${phone} (lang=${lang}, SID: ${res.callSid ?? "ok"})`,
        },
      ]);
    } else if (res.ok && res.simulated) {
      showToast(
        `Simulated outbound call to ${phone} (configure TWILIO_AUTH_TOKEN on Render for live PSTN).`
      );
    } else {
      showToast(`Call error: ${res.error ?? "Check Twilio Geo Permissions or verified caller ID."}`);
      setTranscript((prev) => [
        ...prev,
        { speaker: "tool", text: `Twilio call error: ${res.error ?? "unknown"}` },
      ]);
    }
  };

  const handleSendSms = async (phone: string) => {
    const active = orders[0];
    const body = active
      ? `Student Food AI: Order ${active.orderCode} (${active.batchTitle}). Pickup QR: ${active.pickupQrCode}. Secret Delivery PIN: ${active.deliveryPin} — share ONLY upon handover!`
      : "Student Food AI: Test SMS from +1 737-250-8034. Your student surplus food verification PIN is 4829.";
    setSmsBusy(true);
    const res = await sendTwilioSms(phone, body);
    setSmsBusy(false);
    if (res.ok && !res.simulated) {
      showToast(`SMS sent to ${phone}! (SID: ${res.messageSid ?? "ok"})`);
      setTranscript((prev) => [
        ...prev,
        { speaker: "tool", text: `Twilio SMS sent -> ${phone} (${res.messageSid ?? "ok"})` },
      ]);
    } else if (res.ok && res.simulated) {
      showToast(`Simulated SMS to ${phone} (configure TWILIO_* on Render for live delivery).`);
    } else {
      showToast(`SMS error: ${res.error ?? "Check Twilio trial limits or verified number."}`);
      setTranscript((prev) => [
        ...prev,
        { speaker: "tool", text: `Twilio SMS error: ${res.error ?? "unknown"}` },
      ]);
    }
  };

  const handleSendOrderPinSms = async (order: OrderItem) => {
    setSmsBusyOrderId(order.id);
    const body = `Student Food AI: Order ${order.orderCode} (${order.batchTitle}). Pickup QR: ${order.pickupQrCode}. Secret PIN: ${order.deliveryPin}. Share PIN ONLY when meal arrives!`;
    const res = await sendTwilioSms(phoneNumber.trim() || "+998200127556", body);
    setSmsBusyOrderId(null);
    if (res.ok && !res.simulated) {
      showToast(`PIN SMS for ${order.orderCode} sent to ${phoneNumber}!`);
    } else if (res.ok && res.simulated) {
      showToast(`PIN SMS simulated for ${order.orderCode}.`);
    } else {
      showToast(`SMS error: ${res.error ?? "Could not send SMS"}`);
    }
  };

  const stopAiAudio = useCallback(() => {
    if (audioElRef.current) {
      audioElRef.current.pause();
      audioElRef.current = null;
    }
    if (audioUrlRef.current) {
      URL.revokeObjectURL(audioUrlRef.current);
      audioUrlRef.current = null;
    }
    if (typeof window !== "undefined" && "speechSynthesis" in window) {
      window.speechSynthesis.cancel();
    }
    setSpeaking(false);
  }, []);

  const playBrowserFallbackSpeech = useCallback(
    (text: string, targetLang: Lang) => {
      if (typeof window === "undefined" || !("speechSynthesis" in window)) return;
      try {
        window.speechSynthesis.cancel();
        const utter = new SpeechSynthesisUtterance(cleanSpeechText(text));
        utter.lang = targetLang === "uz" ? "uz-UZ" : "en-US";
        utter.rate = 0.96;
        utter.pitch = 1.0;

        const voices = window.speechSynthesis.getVoices();
        const preferred = voices.find((v) =>
          targetLang === "uz"
            ? v.lang.toLowerCase().startsWith("uz") || v.lang.toLowerCase().startsWith("tr")
            : /natural|aria|jenny|google|samantha|microsoft/i.test(v.name) &&
              v.lang.toLowerCase().startsWith("en")
        );
        if (preferred) {
          utter.voice = preferred;
        }

        utter.onstart = () => setSpeaking(true);
        utter.onend = () => setSpeaking(false);
        utter.onerror = () => setSpeaking(false);
        setVoiceEngineLabel("Browser Voice");
        window.speechSynthesis.speak(utter);
      } catch {
        setSpeaking(false);
      }
    },
    []
  );

  const playAiAudio = useCallback(
    (text: string, targetLang: Lang, audioBase64?: string, audioMimeType?: string) => {
      stopAiAudio();
      if (!audioEnabled) return;

      if (audioBase64) {
        try {
          const blob = base64ToBlob(audioBase64, audioMimeType || "audio/wav");
          const url = URL.createObjectURL(blob);
          const audio = new Audio(url);
          audioElRef.current = audio;
          audioUrlRef.current = url;
          setVoiceEngineLabel("Gemini 3.8 HD Voice");
          setSpeaking(true);
          audio.onended = () => {
            stopAiAudio();
          };
          audio.onerror = () => {
            stopAiAudio();
            playBrowserFallbackSpeech(text, targetLang);
          };
          void audio.play().catch(() => {
            stopAiAudio();
            playBrowserFallbackSpeech(text, targetLang);
          });
          return;
        } catch {
          // Fall through cleanly to browser voice
        }
      }

      playBrowserFallbackSpeech(text, targetLang);
    },
    [audioEnabled, playBrowserFallbackSpeech, stopAiAudio]
  );

  useEffect(() => {
    return () => {
      stopAiAudio();
    };
  }, [stopAiAudio]);

  const handleRunVoice = async (overridePrompt?: string) => {
    const prompt = (overridePrompt ?? voiceInput).trim();
    if (!prompt) return;
    stopAiAudio();
    setVoiceBusy(true);
    setTranscript((prev) => [...prev, { speaker: "caller", text: prompt }]);

    const remote = await simulateVoiceTurn(voiceRole, prompt, lang);
    if (remote) {
      applyRemoteSnapshot(remote.state);
      setTranscript((prev) => [
        ...prev,
        ...(remote.toolUsed
          ? [{ speaker: "tool" as const, text: `Called ${remote.toolUsed}()` }]
          : []),
        { speaker: "ai", text: remote.replyText },
      ]);
      playAiAudio(remote.replyText, lang, remote.audioBase64, remote.audioMimeType);
      if (remote.toolUsed === "publish_surplus_batch") {
        showToast(
          lang === "uz"
            ? "Yangi taom Talaba bozorida jonli paydo bo'ldi!"
            : "Live surplus card updated in Student Marketplace!"
        );
      }
      setVoiceBusy(false);
      return;
    }

    if (voiceRole === "restaurant") {
      const qtyMatch = prompt.match(/(\d+)/);
      const qty = qtyMatch ? Number(qtyMatch[1]) : 8;
      await addBatch({
        restaurantId: restaurants[0]?.id ?? "rest-1",
        title:
          prompt.toLowerCase().includes("samsa") || prompt.toLowerCase().includes("somsa")
            ? "Tandoor Samsa Combo"
            : "Evening Samarkand Plov",
        quantity: qty,
        originalPrice: 4.4,
        minPrice: 1.35,
        minutesLeft: 50,
        storageType: "hot",
        allergens: ["halal"],
        sourceChannel: "voice_ai",
      });
      const reply =
        lang === "uz"
          ? `${qty} porsiya yangi taom talabalar uchun jonli joylashtirildi.`
          : `Published ${qty} fresh surplus portions live for verified students!`;
      setTranscript((prev) => [
        ...prev,
        {
          speaker: "tool",
          text: `publish_surplus_batch(qty=${qty}, storage='hot', allergens=['halal'])`,
        },
        { speaker: "ai", text: reply },
      ]);
      playAiAudio(reply, lang);
    } else if (voiceRole === "student") {
      const cheapest = [...pricedBatches].sort((a, b) => a.currentPrice - b.currentPrice)[0];
      const reply = cheapest
        ? lang === "uz"
          ? `Eng yaxshi variant ${cheapest.title}, narxi ${formatMoney(cheapest.currentPrice, currency, uzsRate)}.`
          : `Best option is ${cheapest.title} at ${formatMoney(cheapest.currentPrice, currency, uzsRate)} (${cheapest.discountPercent}% off, ${cheapest.walkMinutes} min walk).`
        : lang === "uz"
        ? "Hozircha taomlar mavjud emas."
        : "No meals currently available.";
      setTranscript((prev) => [
        ...prev,
        { speaker: "tool", text: "search_student_meals(max_budget=3.00)" },
        { speaker: "ai", text: reply },
      ]);
      playAiAudio(reply, lang);
    } else if (voiceRole === "courier") {
      const openOrder = orders.find((o) => o.status !== "delivered");
      const reply =
        lang === "uz"
          ? `Biriktirildi! Avval ${openOrder?.pickupQrCode ?? "QR-101"} QR kodini skanerlang, keyin PIN kodni tekshiring.`
          : `Assigned! Scan pickup QR ${openOrder?.pickupQrCode ?? "QR-101"} first, then verify buyer's 4-digit PIN BEFORE handing over food.`;
      setTranscript((prev) => [
        ...prev,
        {
          speaker: "tool",
          text: `accept_courier_batch(order='${openOrder?.orderCode ?? "SF-101"}')`,
        },
        { speaker: "ai", text: reply },
      ]);
      playAiAudio(reply, lang);
    } else if (orders[0]) {
      await handleFlagPinIssue(orders[0]);
      const reply =
        lang === "uz"
          ? `${orders[0].orderCode} buyurtmasi bo'yicha xavfsizlik tekshiruvi ochildi.`
          : `Safety escalation logged for ${orders[0].orderCode}. Escrow frozen while Twilio calls the buyer.`;
      setTranscript((prev) => [
        ...prev,
        { speaker: "tool", text: `escalate_dispute_or_delay(order='${orders[0].orderCode}')` },
        { speaker: "ai", text: reply },
      ]);
      playAiAudio(reply, lang);
    }
    setVoiceBusy(false);
  };

  return (
    <div className="mx-auto max-w-7xl px-4 py-6 sm:px-6 lg:px-8">
      {toast && (
        <div className="fixed bottom-5 right-5 z-50 max-w-sm rounded-xl border border-emerald-500/40 bg-slate-900/95 px-4 py-3 text-sm font-medium text-emerald-300 shadow-2xl">
          {toast}
        </div>
      )}

      <AuthModal
        lang={lang}
        open={authOpen}
        authUser={authUser}
        rbacLocked={rbacLocked}
        onClose={() => setAuthOpen(false)}
        onAuthChange={(user) => {
          setAuthUser(user);
          if (user && user.source === "supabase" && user.role !== "admin") {
            setRbacLocked(true);
          }
          if (user && user.role !== "admin") {
            setActiveTab(user.role);
          }
        }}
        onToggleRbacLock={setRbacLocked}
        onNotify={showToast}
      />

      <StudentVerifyModal
        lang={lang}
        open={verifyOpen}
        current={verifiedStudent}
        onClose={() => setVerifyOpen(false)}
        onVerify={(info) => {
          setVerifiedStudent(info);
          showToast(`Verified student: ${info.fullName} (${info.studentIdCode})`);
        }}
      />

      <CourierPledgeModal
        lang={lang}
        open={pledgeOpen}
        alreadyAccepted={courier.agreementAccepted}
        onClose={() => setPledgeOpen(false)}
        onAccept={() => void handleAcceptPledge()}
      />

      <Navbar
        activeTab={activeTab}
        lang={lang}
        currency={currency}
        detectedCountry={detectedCountry}
        dbConnected={dbConnected}
        verifiedStudentName={verifiedStudent?.fullName ?? null}
        authUser={authUser}
        rbacLocked={rbacLocked}
        onSelectTab={setActiveTab}
        onToggleCurrency={() =>
          setCurrency((prev) => {
            const next: CurrencyCode = prev === "UZS" ? "USD" : "UZS";
            safeSetStorage("sf_currency_manual", next);
            return next;
          })
        }
        onToggleLang={() =>
          setLang((l) => {
            const next: Lang = l === "en" ? "uz" : "en";
            safeSetStorage("sf_lang_manual", next);
            setVoiceInput(DEFAULT_PROMPTS[next][voiceRole]);
            return next;
          })
        }
        onOpenVerify={() => setVerifyOpen(true)}
        onOpenAuth={() => setAuthOpen(true)}
      />

      <VoiceSandbox
        lang={lang}
        voiceRole={voiceRole}
        voiceInput={voiceInput}
        voiceBusy={voiceBusy}
        callBusy={callBusy}
        smsBusy={smsBusy}
        audioEnabled={audioEnabled}
        speaking={speaking}
        voiceEngineLabel={voiceEngineLabel}
        wsConnected={wsConnected}
        transcript={transcript}
        timeShiftMin={timeShiftMin}
        phoneNumber={phoneNumber}
        onChangePhone={setPhoneNumber}
        onChangeRole={(r) => {
          setVoiceRole(r);
          setVoiceInput(DEFAULT_PROMPTS[lang][r]);
        }}
        onChangeInput={setVoiceInput}
        onRunVoice={(override) => void handleRunVoice(override)}
        onCallPhone={(phone) => void handleCallPhone(phone)}
        onSendSms={(phone) => void handleSendSms(phone)}
        onClearTranscript={() =>
          setTranscript([
            {
              speaker: "ai",
              text:
                lang === "uz"
                  ? "Tarix tozalandi. Tez sinov tugmasini bosing yoki buyruq yozing!"
                  : "Transcript cleared. Try a Quick Demo chip or type your next voice prompt!",
            },
          ])
        }
        onToggleAudio={() => {
          if (audioEnabled) stopAiAudio();
          setAudioEnabled((a) => !a);
        }}
        onStopAudio={stopAiAudio}
        onChangeTimeShift={setTimeShiftMin}
        onNotify={showToast}
      />

      {activeTab === "student" && authUser?.role === "student" && (
        <div className="mb-4 flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-emerald-500/30 bg-emerald-500/10 px-4 py-3 text-xs">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-sm font-bold text-white">{authUser.fullName}</span>
              {verifiedStudent?.studentIdCode && (
                <span className="rounded-full bg-emerald-500/20 px-2 py-0.5 font-mono text-[10px] font-semibold text-emerald-300">
                  {verifiedStudent.studentIdCode}
                </span>
              )}
            </div>
            <div className="mt-0.5 truncate text-slate-300">
              {authUser.email} ·{" "}
              {lang === "uz"
                ? `Faol buyurtmalar: ${orders.length}`
                : `Active orders: ${orders.length}`}
            </div>
          </div>
          <button
            type="button"
            onClick={() => setAuthOpen(true)}
            className="shrink-0 rounded-xl border border-slate-600 bg-slate-900/80 px-3 py-1.5 font-semibold text-slate-200 hover:border-emerald-500/50 hover:text-emerald-300"
          >
            {lang === "uz" ? "Profil / Chiqish" : "Profile / Sign Out"}
          </button>
        </div>
      )}

      {activeTab === "student" && (
        <StudentMarketplace
          batches={pricedBatches}
          couriers={couriers}
          orders={orders}
          lang={lang}
          currency={currency}
          uzsRate={uzsRate}
          ownContainer={ownContainer}
          courierOnline={courier.isOnline}
          smsBusyOrderId={smsBusyOrderId}
          onToggleContainer={setOwnContainer}
          onReserve={(id, mode) => void handleReserve(id, mode)}
          onSendOrderPinSms={(order) => void handleSendOrderPinSms(order)}
        />
      )}

      {activeTab === "restaurant" && (
        <RestaurantPortal
          lang={lang}
          currency={currency}
          uzsRate={uzsRate}
          restaurants={restaurants}
          busy={publishBusy}
          onPublishManual={(payload) => void addBatch({ ...payload, sourceChannel: "merchant_web" })}
        />
      )}

      {activeTab === "courier" && (
        <CourierPortal
          lang={lang}
          currency={currency}
          uzsRate={uzsRate}
          courier={courier}
          couriers={couriers}
          orders={orders}
          onOpenPledge={() => setPledgeOpen(true)}
          onToggleOnline={() => void handleToggleOnline()}
          onSimulateBreach={() => void handleSimulateBreach()}
          onPayDebt={() => void handlePayDebt()}
          onResetLock={() => void handleResetLock()}
          onPickupQr={(orderId) => void handlePickupQr(orderId)}
          onVerifyPin={(order, pin) => void handleVerifyPin(order, pin)}
          onFlagPinIssue={(order) => void handleFlagPinIssue(order)}
        />
      )}

      {activeTab === "admin" && (
        <AdminDashboard
          lang={lang}
          currency={currency}
          uzsRate={uzsRate}
          impact={impact}
          restaurants={restaurants}
          studentApplications={studentApplications}
          payments={payments}
          weeklyPayouts={weeklyPayouts}
          disputes={disputes}
          voiceLogs={voiceLogs}
          auditLogs={auditLogs}
          resetBusy={resetBusy}
          onResolveDispute={(id, decision) => void handleResolveDispute(id, decision)}
          onUpdateRestaurantStatus={(id, status) => void handleUpdateRestaurantStatus(id, status)}
          onUpdateCommission={(id, rate) => void handleUpdateCommission(id, rate)}
          onVerifyStudentApp={(id, status) => void handleVerifyStudentApp(id, status)}
          onRefundOrder={(orderId) => void handleRefundOrder(orderId)}
          onRunSundayPayout={() => void handleRunSundayPayout()}
          onTestPayme={(code) => void handleTestPayme(code)}
          onTestClick={(code) => void handleTestClick(code)}
          onResetDemo={() => void handleResetDemo()}
        />
      )}
    </div>
  );
}