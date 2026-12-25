"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  cancelRemoteOrder,
  confirmRemotePickup,
  createRemoteOrder,
  fetchAuthenticatedMe,
  fetchMyStudentProfile,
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
  submitStudentVerificationRequest,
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
import { STUDENT_DELIVERY_FEE_USD } from "@/lib/pricing";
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
import { VerifiedStudentInfo } from "@/components/StudentVerifyModal";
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

export const DEFAULT_PROMPTS: Record<Lang, Record<VoiceRole, string>> = {
  en: {
    restaurant: "We have 10 portions of hot Samarkand plov left, halal, closing in 50 minutes.",
    student: "What hot halal meal is available under $3?",
    courier: "Accept the batch order SF-101 for Dorm #3",
    safety_check: "Buyer is not opening door or giving PIN for SF-101",
  },
  uz: {
    restaurant: "Bizda 10 porsiya issiq Samarqand palovi qoldi, halol, 50 daqiqada yopilamiz.",
    student: "35 000 so'mgacha qanday issiq halol ovqat bor?",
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

function mapSupabaseUser(user: {
  id: string;
  email?: string;
  user_metadata?: Record<string, unknown>;
}): AuthUserProfile {
  // Never trust user_metadata.role for elevated privileges; default strictly to student
  // until /api/auth/me or public.users confirms the authoritative DB role.
  return {
    id: user.id,
    email: user.email ?? "",
    fullName: String(user.user_metadata?.full_name ?? user.email ?? "User"),
    role: "student",
    source: "supabase",
  };
}

async function resolveAuthoritativeProfile(user: {
  id: string;
  email?: string;
  user_metadata?: Record<string, unknown>;
}): Promise<AuthUserProfile> {
  const base = mapSupabaseUser(user);
  const me = await fetchAuthenticatedMe();
  if (me.ok && me.data && me.data.authenticated) {
    const safeRole: RoleTab = VALID_ROLES.includes(me.data.role) ? me.data.role : "student";
    return {
      ...base,
      email: me.data.email || base.email,
      fullName: me.data.fullName || base.fullName,
      role: safeRole,
    };
  }
  const sb = getSupabaseBrowser();
  if (sb) {
    const { data } = await sb
      .from("users")
      .select("role, full_name")
      .eq("auth_user_id", user.id)
      .maybeSingle();
    if (data && data.role && VALID_ROLES.includes(data.role as RoleTab)) {
      return {
        ...base,
        fullName: String(data.full_name || base.fullName),
        role: data.role as RoleTab,
      };
    }
  }
  return base;
}

export function useMarketplaceState() {
  const [authUser, setAuthUser] = useState<AuthUserProfile | null>(null);
  const [authLoading, setAuthLoading] = useState<boolean>(true);

  const [lang, setLang] = useState<Lang>("uz");
  const [currency, setCurrency] = useState<CurrencyCode>("UZS");
  const [uzsRate, setUzsRate] = useState<number>(DEFAULT_UZS_RATE);
  const [detectedCountry, setDetectedCountry] = useState<string>("");
  const [dbConnected, setDbConnected] = useState<boolean>(false);
  const [wsConnected, setWsConnected] = useState<boolean>(false);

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
  const [verifiedStudent, setVerifiedStudent] = useState<VerifiedStudentInfo | null>(null);

  const [voiceRole, setVoiceRole] = useState<VoiceRole>("student");
  const [voiceInput, setVoiceInput] = useState<string>("");
  const [phoneNumber, setPhoneNumber] = useState<string>("+998200127556");
  const [voiceBusy, setVoiceBusy] = useState<boolean>(false);
  const [callBusy, setCallBusy] = useState<boolean>(false);
  const [smsBusy, setSmsBusy] = useState<boolean>(false);
  const [smsBusyOrderId, setSmsBusyOrderId] = useState<string | null>(null);
  const [cancelBusyOrderId, setCancelBusyOrderId] = useState<string | null>(null);
  const [publishBusy, setPublishBusy] = useState<boolean>(false);
  const [resetBusy, setResetBusy] = useState<boolean>(false);
  const [audioEnabled, setAudioEnabled] = useState<boolean>(true);
  const [speaking, setSpeaking] = useState<boolean>(false);
  const [voiceEngineLabel, setVoiceEngineLabel] = useState<string>("Gemini 3.8 HD Voice");
  const audioElRef = useRef<HTMLAudioElement | null>(null);
  const audioUrlRef = useRef<string | null>(null);
  const voiceInteractionIdRef = useRef<string | undefined>(undefined);
  const [transcript, setTranscript] = useState<VoiceTranscriptEntry[]>([
    {
      speaker: "ai",
      text: "Student Food AI ovozli yordamchi tayyor! Savol bering yoki tez sinov tugmasini bosing.",
    },
  ]);

  const showToast = useCallback((msg: string) => {
    setToast(msg);
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    toastTimerRef.current = setTimeout(() => {
      setToast(null);
      toastTimerRef.current = null;
    }, 5000);
  }, []);

  useEffect(() => {
    return () => {
      if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    };
  }, []);

  // Geo & Currency auto-detection
  useEffect(() => {
    let active = true;
    const manualCurrency = safeGetStorage("sf_currency_manual");
    const manualLang = safeGetStorage("sf_lang_manual");

    if (manualCurrency === "UZS" || manualCurrency === "USD") {
      setCurrency(manualCurrency);
    }
    if (manualLang === "uz" || manualLang === "en") {
      setLang(manualLang);
    }

    let tzIsUz = false;
    try {
      const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || "";
      tzIsUz = /tashkent|samarkand/i.test(tz);
    } catch {
      tzIsUz = false;
    }

    if (!manualCurrency) setCurrency(tzIsUz ? "UZS" : "USD");
    if (!manualLang) setLang(tzIsUz ? "uz" : "en");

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
            setLang(data.defaultLang === "uz" ? "uz" : "en");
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

  // Keep API role context and student verification status synced with backend DB
  useEffect(() => {
    setApiRoleContext(authUser ? authUser.role : null);
    if (authUser && authUser.role === "student") {
      setVoiceRole("student");
      void fetchMyStudentProfile().then((res) => {
        if (res.ok && res.data?.student) {
          const st = res.data.student;
          setVerifiedStudent({
            fullName: st.fullName || authUser.fullName,
            university: st.universityName,
            universityEmail: st.universityEmail || authUser.email,
            studentIdCode: st.studentIdCode,
            dormRoom: st.dormRoom,
            status: st.status,
          });
        }
      });
    } else if (authUser && authUser.role !== "admin") {
      setVoiceRole(authUser.role);
    } else if (!authUser) {
      setVerifiedStudent(null);
    }
  }, [authUser, lang]);

  // Supabase Auth session loader
  useEffect(() => {
    const sb = getSupabaseBrowser();
    if (!sb) {
      setAuthLoading(false);
      return;
    }

    let settled = false;
    const safetyTimer = setTimeout(() => {
      if (!settled) {
        settled = true;
        setAuthLoading(false);
      }
    }, 2500);

    void sb.auth
      .getSession()
      .then(async ({ data }) => {
        const user = data.session?.user;
        if (user) {
          const profile = await resolveAuthoritativeProfile(user);
          setAuthUser(profile);
        }
      })
      .catch(() => {
        // Never leave the user stuck on Loading if WebView storage/network fails
      })
      .finally(() => {
        settled = true;
        clearTimeout(safetyTimer);
        setAuthLoading(false);
      });

    const { data: sub } = sb.auth.onAuthStateChange((_event, session) => {
      const user = session?.user;
      if (user) {
        void resolveAuthoritativeProfile(user).then((profile) => setAuthUser(profile));
      } else {
        setAuthUser(null);
      }
      settled = true;
      clearTimeout(safetyTimer);
      setAuthLoading(false);
    });
    return () => {
      clearTimeout(safetyTimer);
      sub.subscription.unsubscribe();
    };
  }, []);

  const applyRemoteSnapshot = useCallback((snapshot?: RemoteSnapshot) => {
    if (!snapshot) return;
    voiceServerActiveRef.current = true;
    if (snapshot.restaurants && snapshot.restaurants.length > 0) {
      setRestaurants(snapshot.restaurants);
    }
    if (snapshot.studentApplications) setStudentApplications(snapshot.studentApplications);
    if (snapshot.batches) setBatches(mapRemoteBatches(snapshot.batches));
    if (snapshot.orders) setOrders(mapRemoteOrders(snapshot.orders));
    if (snapshot.payments) setPayments(snapshot.payments);
    if (snapshot.weeklyPayouts) setWeeklyPayouts(snapshot.weeklyPayouts);
    if (snapshot.couriers && snapshot.couriers.length > 0) {
      setCouriers(snapshot.couriers.map(mapRemoteCourier));
    }
    if (snapshot.disputes) setDisputes(snapshot.disputes);
    if (snapshot.voiceLogs) setVoiceLogs(snapshot.voiceLogs);
    if (snapshot.auditLogs) setAuditLogs(snapshot.auditLogs);
    if (snapshot.impact) setImpact(snapshot.impact);
  }, []);

  const syncFromSupabase = useCallback(async () => {
    const res = await fetchLiveCatalog();
    if (res.connected) {
      setDbConnected(true);
      if (!voiceServerActiveRef.current) {
        if (res.restaurants && res.restaurants.length > 0) setRestaurants(res.restaurants);
        if (res.batches && res.batches.length > 0) setBatches(res.batches);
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
      if (active && snapshot) applyRemoteSnapshot(snapshot);
    });

    void syncFromSupabase();
    const unsubscribeDb = subscribeToLiveBatches(() => {
      void syncFromSupabase();
    });

    const connectWs = async () => {
      if (!active || attempts >= maxAttempts) return;
      if (!authUser) {
        setWsConnected(false);
        return;
      }
      const sb = getSupabaseBrowser();
      let token: string | null = null;
      if (sb) {
        try {
          const { data } = await sb.auth.getSession();
          token = data.session?.access_token ?? null;
        } catch {
          token = null;
        }
      }
      if (!token) {
        setWsConnected(false);
        return;
      }
      attempts += 1;
      try {
        ws = new WebSocket(getDashboardWsUrl(token));
        ws.onopen = () => {
          if (!active) return;
          attempts = 0;
          setWsConnected(true);
        };
        ws.onclose = () => {
          if (!active) return;
          setWsConnected(false);
          if (attempts < maxAttempts) {
            reconnectTimer = setTimeout(() => void connectWs(), 5000);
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

    void connectWs();

    return () => {
      active = false;
      unsubscribeDb();
      if (reconnectTimer) clearTimeout(reconnectTimer);
      if (ws) ws.close();
    };
  }, [applyRemoteSnapshot, syncFromSupabase, authUser]);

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

  const toggleCurrency = useCallback(() => {
    setCurrency((prev) => {
      const next: CurrencyCode = prev === "UZS" ? "USD" : "UZS";
      safeSetStorage("sf_currency_manual", next);
      return next;
    });
  }, []);

  const toggleLang = useCallback(() => {
    setLang((l) => {
      const next: Lang = l === "en" ? "uz" : "en";
      safeSetStorage("sf_lang_manual", next);
      return next;
    });
  }, []);

  const handleSignOut = useCallback(async () => {
    const sb = getSupabaseBrowser();
    if (sb && authUser?.source === "supabase") {
      await sb.auth.signOut();
    }
    setAuthUser(null);
    showToast(lang === "uz" ? "Hisobdan chiqildi." : "Signed out.");
  }, [authUser, lang, showToast]);

  const addBatch = async (payload: {
    restaurantId: string;
    title: string;
    quantity: number;
    originalPrice: number;
    minPrice: number;
    minutesLeft: number;
    storageType: StorageType;
    dietaryTags?: string[];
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
      dietaryTags: payload.dietaryTags ?? [],
      allergens: payload.allergens,
      sourceChannel: payload.sourceChannel,
    });
    setPublishBusy(false);

    if (remote.ok && remote.data?.state) {
      applyRemoteSnapshot(remote.data.state);
      showToast(
        lang === "uz"
          ? `${payload.quantity}x ${payload.title} jonli joylashtirildi!`
          : `Published ${payload.quantity}x ${payload.title} live!`
      );
      return;
    }

    const rest = restaurants.find((r) => r.id === payload.restaurantId) ?? restaurants[0];
    const newBatch: FoodBatch = {
      id: `batch-${Date.now()}`,
      restaurantId: rest.id,
      restaurantName: rest.name,
      title: payload.title,
      storageType: payload.storageType,
      dietaryTags: payload.dietaryTags ?? [],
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
    showToast(
      lang === "uz"
        ? `${newBatch.initialQty}x ${newBatch.title} qo'shildi.`
        : `Published ${newBatch.initialQty}x ${newBatch.title}.`
    );
  };

  const handleSubmitStudentVerification = async (info: VerifiedStudentInfo) => {
    const res = await submitStudentVerificationRequest({
      universityName: info.university,
      universityEmail: info.universityEmail || undefined,
      studentIdCode: info.studentIdCode,
      dormRoom: info.dormRoom || undefined,
    });
    if (res.ok && res.data?.student) {
      setVerifiedStudent({
        ...info,
        studentIdCode: res.data.student.studentIdCode,
        status: res.data.student.status,
      });
      showToast(
        lang === "uz"
          ? "So'rovingiz qabul qilindi! Admin tekshiruvidan so'ng buyurtma berish ochiladi."
          : "Verification request submitted! Ordering unlocks after admin approval."
      );
      return;
    }
    showToast(
      res.error ??
        (lang === "uz"
          ? "Talaba ID yuborishda xatolik yuz berdi."
          : "Could not submit verification request.")
    );
  };

  const handleReserve = async (
    batchId: string,
    mode: "self_pickup" | "student_delivery",
    payment?: { paymentMethod?: "card_p2p" | "payme" | "click" | "demo_escrow"; paymentRef?: string }
  ) => {
    if (!verifiedStudent) {
      setVerifyOpen(true);
      showToast(lang === "uz" ? "Avval talabalikni tasdiqlang." : "Please verify your Student ID first.");
      return;
    }
    const target = pricedBatches.find((b) => b.id === batchId);
    if (!target || target.remainingQty <= 0) return;

    const paymentMethod = payment?.paymentMethod ?? "card_p2p";
    const paymentRef = payment?.paymentRef?.trim() || undefined;

    const remote = await createRemoteOrder({
      batchId,
      quantity: 1,
      studentName: verifiedStudent.fullName,
      studentDorm: verifiedStudent.dormRoom,
      fulfillmentMode: mode,
      bringOwnContainer: mode === "self_pickup" && ownContainer,
      sourceChannel: "web",
      paymentMethod,
      paymentRef,
    });

    if (remote.ok && remote.data) {
      applyRemoteSnapshot(remote.data.state);
      showToast(
        lang === "uz"
          ? `Buyurtma ${remote.data.orderCode} band qilindi! Maxfiy PIN: ${remote.data.deliveryPin} (3 daqiqa ichida bekor qilish mumkin)`
          : `Order ${remote.data.orderCode} confirmed! PIN: ${remote.data.deliveryPin} (3-min cancel window)`
      );
      return;
    }

    const ecoDiscount =
      mode === "self_pickup" && ownContainer ? Number((target.currentPrice * 0.05).toFixed(2)) : 0;
    const deliveryFee = mode === "student_delivery" ? STUDENT_DELIVERY_FEE_USD : 0;
    const pin = String(1000 + Math.floor(Math.random() * 9000));
    const code = `SF-${100 + orders.length + 1}`;
    const createdMs = Date.now();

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
      id: `ord-${createdMs}`,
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
      paymentMethod,
      paymentRef: paymentRef ?? null,
      createdAt: new Date(createdMs).toISOString(),
      cancelDeadlineAt: new Date(createdMs + 3 * 60_000).toISOString(),
      cancelledAt: null,
    };

    setOrders((prev) => [newOrder, ...prev]);
    showToast(
      lang === "uz"
        ? `Buyurtma ${code} band qilindi! Maxfiy PIN: ${pin} (3 daqiqa ichida bekor qilish mumkin)`
        : `Order ${code} confirmed! Delivery PIN: ${pin} (3-min cancel window)`
    );
  };

  const handleCancelOrder = async (orderId: string) => {
    const target = orders.find((o) => o.id === orderId);
    if (!target) return;

    setCancelBusyOrderId(orderId);
    const remote = await cancelRemoteOrder(orderId);
    setCancelBusyOrderId(null);

    if (remote.ok && remote.data) {
      applyRemoteSnapshot(remote.data.state);
      showToast(
        lang === "uz"
          ? `Buyurtma ${remote.data.orderCode} bekor qilindi.`
          : `Order ${remote.data.orderCode} cancelled.`
      );
      return;
    }

    // If the live server responded with a rejection (expired/locked), enforce it strictly
    if (wsConnected || dbConnected) {
      showToast(
        remote.error ??
          (lang === "uz"
            ? "Bekor qilish muddati tugagan — endi bekor qilib bo'lmaydi."
            : "Cancellation window has expired — order is locked.")
      );
      return;
    }

    // Offline local demo fallback with the exact same 3-minute & pre-pickup lock
    const allowedStatus =
      target.status === "reserved" ||
      target.status === "batched_for_courier" ||
      target.status === "courier_assigned";
    const deadlineMs = target.cancelDeadlineAt ? new Date(target.cancelDeadlineAt).getTime() : 0;
    if (!allowedStatus || !Number.isFinite(deadlineMs) || Date.now() > deadlineMs) {
      showToast(
        lang === "uz"
          ? "Bekor qilish muddati (3 daqiqa) tugagan yoki taom olib ketilgan — bekor qilib bo'lmaydi."
          : "Cancellation window (3 min) expired or meal already picked up."
      );
      return;
    }

    setOrders((prev) =>
      prev.map((o) =>
        o.id === orderId
          ? { ...o, status: "cancelled", escrowStatus: "refunded", cancelledAt: new Date().toISOString() }
          : o
      )
    );
    setBatches((prev) =>
      prev.map((b) =>
        b.id === target.batchId
          ? {
              ...b,
              remainingQty: Math.min(b.initialQty, b.remainingQty + target.quantity),
              status: "active",
            }
          : b
      )
    );
    showToast(
      lang === "uz"
        ? `Buyurtma ${target.orderCode} bekor qilindi.`
        : `Order ${target.orderCode} cancelled.`
    );
  };

  const handlePickupQr = async (orderId: string, qrCode: string) => {
    const cleanQr = qrCode.trim();
    if (!cleanQr) {
      showToast(lang === "uz" ? "Avval Pickup QR kodini kiriting." : "Please enter the Pickup QR code first.");
      return;
    }
    const remote = await confirmRemotePickup(orderId, cleanQr);
    if (remote.ok && remote.data?.state) {
      applyRemoteSnapshot(remote.data.state);
      showToast(lang === "uz" ? "1-tasdiq bajarildi: QR skanerlandi." : "Handshake #1 complete: Pickup QR verified.");
      return;
    }
    if (!remote.ok && (wsConnected || dbConnected || remote.error)) {
      showToast(
        remote.error ?? (lang === "uz" ? "Pickup QR kodi noto'g'ri." : "Invalid Pickup QR code.")
      );
      return;
    }
    setOrders((prev) => prev.map((o) => (o.id === orderId ? { ...o, status: "picked_up" } : o)));
    showToast(lang === "uz" ? "1-tasdiq bajarildi: QR skanerlandi." : "Handshake #1 complete: Pickup QR verified.");
  };

  const handleVerifyPin = async (order: OrderItem, rawPin: string) => {
    const pin = rawPin.trim();
    if (!pin) {
      showToast(lang === "uz" ? "Avval 4 xonali PIN kodni kiriting." : "Enter the 4-digit buyer Delivery PIN first.");
      return;
    }
    const remote = await verifyRemoteDeliveryPin(order.id, pin);
    if (remote.ok && remote.data?.state) {
      applyRemoteSnapshot(remote.data.state);
      showToast(
        lang === "uz"
          ? `${order.orderCode} muvaffaqiyatli topshirildi!`
          : `Handshake #2 verified! Escrow released for ${order.orderCode}.`
      );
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
      showToast(
        lang === "uz"
          ? "PIN noto'g'ri! Oltin qoida: PIN mos kelmaguncha taomni bermang."
          : "Invalid PIN! Never hand over food without matching 4-digit PIN."
      );
      return;
    }
    setOrders((prev) =>
      prev.map((o) =>
        o.id === order.id ? { ...o, status: "delivered", escrowStatus: "released" } : o
      )
    );
    showToast(
      lang === "uz"
        ? `${order.orderCode} muvaffaqiyatli topshirildi!`
        : `Handshake #2 verified! Escrow released for ${order.orderCode}.`
    );
  };

  const handleFlagPinIssue = async (order: OrderItem) => {
    const remote = await flagRemotePinIssue(order.id);
    if (remote.ok && remote.data?.state) {
      applyRemoteSnapshot(remote.data.state);
      showToast(
        lang === "uz"
          ? `${order.orderCode} bo'yicha xavfsizlik tekshiruvi boshlandi.`
          : `30s Twilio safety call triggered for ${order.orderCode}.`
      );
      return;
    }
    setOrders((prev) =>
      prev.map((o) =>
        o.id === order.id
          ? { ...o, status: "disputed", escrowStatus: "disputed_hold", pinIssueFlagged: true }
          : o
      )
    );
    showToast(
      lang === "uz"
        ? `${order.orderCode} bo'yicha xavfsizlik tekshiruvi boshlandi.`
        : `30s Twilio safety call triggered for ${order.orderCode}.`
    );
  };

  const handleToggleOnline = async () => {
    if (!courier.agreementAccepted) {
      setPledgeOpen(true);
      return;
    }
    if (!courier.isOnline && !isAccountUnlocked(courier.suspendedUntil, courier.unpaidDebtUsd)) {
      showToast(
        lang === "uz"
          ? "Akkaunt bloklangan: muddat tugashi va qarz to'lanishi shart."
          : "Account locked: suspension expiry and debt repayment are required."
      );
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
    showToast(
      lang === "uz"
        ? "Kuryer shartnomasi tasdiqlandi! Ish rejimi yoqildi."
        : "Digital Courier Agreement signed! Runner mode enabled."
    );
  };

  const handleSimulateBreach = async () => {
    const remote = await simulateRemoteCourierBreach(courier.id, 4.5);
    if (remote.ok && remote.data?.state) applyRemoteSnapshot(remote.data.state);
  };

  const handlePayDebt = async () => {
    const remote = await payRemoteCourierDebt(courier.id);
    if (remote.ok && remote.data?.state) applyRemoteSnapshot(remote.data.state);
  };

  const handleResetLock = async () => {
    const remote = await resetRemoteCourierLock(courier.id);
    if (remote.ok && remote.data?.state) applyRemoteSnapshot(remote.data.state);
  };

  const handleResolveDispute = async (
    disputeId: string,
    decision: "dismiss" | "approve_appeal" | "uphold"
  ) => {
    const remote = await resolveRemoteDispute(disputeId, decision);
    if (remote.ok && remote.data?.state) applyRemoteSnapshot(remote.data.state);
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
      showToast("Sunday weekly payout batch executed!");
    } else {
      showToast(remote.error ?? "Could not execute Sunday payout.");
    }
  };

  const handleTestPayme = async (orderCode: string) => {
    const remote = await testPaymeWebhook(orderCode);
    if (remote.ok && remote.data?.state) {
      applyRemoteSnapshot(remote.data.state);
      showToast(`Payme webhook confirmed for ${orderCode}!`);
    } else {
      showToast(remote.error ?? "Payme webhook test failed.");
    }
  };

  const handleTestClick = async (orderCode: string) => {
    const remote = await testClickWebhook(orderCode);
    if (remote.ok && remote.data?.state) {
      applyRemoteSnapshot(remote.data.state);
      showToast(`Click webhook confirmed for ${orderCode}!`);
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
      showToast("Ma'lumotlar yangilandi!");
      return;
    }
    setRestaurants(INITIAL_RESTAURANTS);
    setBatches(INITIAL_BATCHES);
    setOrders(INITIAL_ORDERS);
    setCouriers(INITIAL_COURIERS);
    setDisputes(INITIAL_DISPUTES);
    setImpact(INITIAL_IMPACT);
    showToast("Ma'lumotlar tiklandi!");
  };

  const handleCallPhone = async (phone: string) => {
    setCallBusy(true);
    const res = await triggerOutboundCall(phone, voiceRole, lang);
    setCallBusy(false);
    if (res.ok && !res.simulated) {
      showToast(
        lang === "uz"
          ? `${phone} ga qo'ng'iroq ketmoqda! Ko'targach 1 ni bosing, signal (bip) dan keyin gapiring.`
          : `Calling ${phone}! Press 1 after the trial notice, then speak after the beep.`
      );
      setTranscript((prev) => [
        ...prev,
        {
          speaker: "tool",
          text: `Twilio call -> ${phone} (lang=${lang}, SID: ${res.callSid ?? "ok"})`,
        },
      ]);
    } else if (res.ok && res.simulated) {
      showToast(lang === "uz" ? "Sinov qo'ng'irog'i bajarildi." : "Simulated outbound call.");
    } else {
      showToast(`Call error: ${res.error ?? "Could not start call."}`);
    }
  };

  const handleSendSms = async (phone: string) => {
    const active = orders[0];
    const body = active
      ? `Student Food AI: Buyurtma ${active.orderCode} (${active.batchTitle}). QR: ${active.pickupQrCode}. Maxfiy PIN: ${active.deliveryPin}`
      : "Student Food AI: Test SMS. Sizning tasdiqlash PIN kodingiz: 4829.";
    setSmsBusy(true);
    const res = await sendTwilioSms(phone, body);
    setSmsBusy(false);
    if (res.ok && !res.simulated) {
      showToast(lang === "uz" ? `SMS yuborildi: ${phone}` : `SMS sent to ${phone}`);
    } else if (res.ok && res.simulated) {
      showToast(lang === "uz" ? "Sinov SMS yuborildi." : "Simulated SMS sent.");
    } else {
      showToast(`SMS error: ${res.error ?? "Could not send SMS"}`);
    }
  };

  const handleSendOrderPinSms = async (order: OrderItem) => {
    setSmsBusyOrderId(order.id);
    const body = `Student Food AI: Buyurtma ${order.orderCode} (${order.batchTitle}). QR: ${order.pickupQrCode}. Maxfiy PIN: ${order.deliveryPin}.`;
    const res = await sendTwilioSms(phoneNumber.trim() || "+998200127556", body);
    setSmsBusyOrderId(null);
    if (res.ok) {
      showToast(
        lang === "uz"
          ? `${order.orderCode} PIN SMS yuborildi!`
          : `PIN SMS sent for ${order.orderCode}!`
      );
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

  const playBrowserFallbackSpeech = useCallback((text: string, targetLang: Lang) => {
    if (typeof window === "undefined" || !("speechSynthesis" in window)) return;
    try {
      window.speechSynthesis.cancel();
      const utter = new SpeechSynthesisUtterance(cleanSpeechText(text));
      utter.lang = targetLang === "uz" ? "uz-UZ" : "en-US";
      utter.rate = 0.96;
      utter.onstart = () => setSpeaking(true);
      utter.onend = () => setSpeaking(false);
      utter.onerror = () => setSpeaking(false);
      setVoiceEngineLabel("Browser Voice");
      window.speechSynthesis.speak(utter);
    } catch {
      setSpeaking(false);
    }
  }, []);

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
          audio.onended = () => stopAiAudio();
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
          // Fall through cleanly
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

  useEffect(() => {
    voiceInteractionIdRef.current = undefined;
  }, [voiceRole]);

  const clearVoiceChat = useCallback(() => {
    voiceInteractionIdRef.current = undefined;
    setTranscript([
      {
        speaker: "ai",
        text:
          lang === "uz"
            ? "Tarix tozalandi. Savol bering!"
            : "Cleared. Ask me anything!",
      },
    ]);
  }, [lang]);

  const handleRunVoice = async (overridePrompt?: string) => {
    const prompt = (overridePrompt ?? voiceInput).trim();
    if (!prompt) return;
    setVoiceInput("");
    stopAiAudio();
    setVoiceBusy(true);
    setTranscript((prev) => [...prev, { speaker: "caller", text: prompt }]);

    const remote = await simulateVoiceTurn(
      voiceRole,
      prompt,
      lang,
      currency,
      voiceInteractionIdRef.current
    );
    if (remote) {
      if (remote.interactionId) {
        voiceInteractionIdRef.current = remote.interactionId;
      }
      applyRemoteSnapshot(remote.state);
      setTranscript((prev) => [
        ...prev,
        ...(remote.toolUsed
          ? [{ speaker: "tool" as const, text: `Called ${remote.toolUsed}()` }]
          : []),
        { speaker: "ai", text: remote.replyText },
      ]);
      if (remote.toolUsed === "create_student_order") {
        showToast(
          lang === "uz"
            ? "Buyurtma yaratildi! 'Buyurtmalar' bo'limida QR va PIN tayyor."
            : "Order reserved! Check Orders for your QR & PIN."
        );
      }
      playAiAudio(remote.replyText, lang, remote.audioBase64, remote.audioMimeType);
      setVoiceBusy(false);
      return;
    }

    const cheapest = [...pricedBatches].sort((a, b) => a.currentPrice - b.currentPrice)[0];
    const reply = cheapest
      ? lang === "uz"
        ? `Eng arzon variant: ${cheapest.title}, narxi ${formatMoney(cheapest.currentPrice, currency, uzsRate)}.`
        : `Best option: ${cheapest.title} at ${formatMoney(cheapest.currentPrice, currency, uzsRate)}.`
      : lang === "uz"
      ? "Hozircha taomlar mavjud emas."
      : "No meals currently available.";
    setTranscript((prev) => [...prev, { speaker: "ai", text: reply }]);
    playAiAudio(reply, lang);
    setVoiceBusy(false);
  };

  return {
    authUser,
    setAuthUser,
    authLoading,
    lang,
    toggleLang,
    currency,
    toggleCurrency,
    uzsRate,
    detectedCountry,
    dbConnected,
    wsConnected,
    restaurants,
    studentApplications,
    batches,
    pricedBatches,
    orders,
    payments,
    weeklyPayouts,
    couriers,
    courier,
    disputes,
    voiceLogs,
    auditLogs,
    impact,
    timeShiftMin,
    setTimeShiftMin,
    ownContainer,
    setOwnContainer,
    toast,
    showToast,
    verifyOpen,
    setVerifyOpen,
    pledgeOpen,
    setPledgeOpen,
    verifiedStudent,
    setVerifiedStudent,
    voiceRole,
    setVoiceRole,
    voiceInput,
    setVoiceInput,
    phoneNumber,
    setPhoneNumber,
    voiceBusy,
    callBusy,
    smsBusy,
    smsBusyOrderId,
    cancelBusyOrderId,
    publishBusy,
    resetBusy,
    audioEnabled,
    setAudioEnabled,
    speaking,
    voiceEngineLabel,
    transcript,
    setTranscript,
    clearVoiceChat,
    handleSignOut,
    handleSubmitStudentVerification,
    addBatch,
    handleReserve,
    handleCancelOrder,
    handlePickupQr,
    handleVerifyPin,
    handleFlagPinIssue,
    handleToggleOnline,
    handleAcceptPledge,
    handleSimulateBreach,
    handlePayDebt,
    handleResetLock,
    handleResolveDispute,
    handleUpdateRestaurantStatus,
    handleUpdateCommission,
    handleVerifyStudentApp,
    handleRefundOrder,
    handleRunSundayPayout,
    handleTestPayme,
    handleTestClick,
    handleResetDemo,
    handleCallPhone,
    handleSendSms,
    handleSendOrderPinSms,
    stopAiAudio,
    handleRunVoice,
  };
}
