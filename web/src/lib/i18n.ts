export type Lang = "en" | "uz";

export interface UiStrings {
  badge: string;
  subtitle: string;
  tabs: {
    student: string;
    restaurant: string;
    courier: string;
    admin: string;
  };
  dbLive: string;
  dbDemo: string;
  verifiedStudent: string;
  verifyStudent: string;
  studentHeading: string;
  studentSub: string;
  ecoBonus: string;
  selfPickup: string;
  studentDelivery: string;
  searchPlaceholder: string;
  filters: {
    all: string;
    hot: string;
    bakery: string;
    halal: string;
    under2: string;
  };
  sortLabel: string;
  sortOptions: {
    price: string;
    time: string;
    distance: string;
  };
  emptyMealsTitle: string;
  emptyMealsSub: string;
  clearFilters: string;
  walkLabel: string;
  freshnessLabel: string;
  leftMinLabel: string;
  cookedLabel: string;
  expLabel: string;
  storageLabel: string;
  leftPortionsLabel: string;
  floorLabel: string;
  myOrdersTitle: string;
  myOrdersSub: string;
  pickupQrLabel: string;
  secretPinLabel: string;
  escrowLabel: string;
  sendPinSms: string;
  sendingSms: string;
  noOrdersYet: string;
  voiceTitle: string;
  voiceSub: string;
  liveSyncOn: string;
  restMode: string;
  roles: {
    restaurant: string;
    student: string;
    courier: string;
    safety_check: string;
  };
  audioOn: string;
  muted: string;
  callBarLabel: string;
  callNow: string;
  dialing: string;
  sendSmsPinBtn: string;
  callRoleHint: string;
  trialHint: string;
  quickPresetsLabel: string;
  promptPlaceholder: string;
  micBtn: string;
  runVoice: string;
  runningVoice: string;
  clearLog: string;
  priceSimTitle: string;
  priceSimSub: string;
  priceSimNow: string;
  restaurantFormTitle: string;
  restaurantFormSub: string;
  dishPlaceholder: string;
  portionsPlaceholder: string;
  basePricePlaceholder: string;
  storageOptions: {
    hot: string;
    bakery: string;
    chilled: string;
    ambient: string;
  };
  pickupClosesIn: string;
  minutesFloorHint: string;
  publishBatchBtn: string;
  publishingBatchBtn: string;
  freshBadge: string;
  sunkCostRecovered: string;
  commissionRate: string;
  redStrikesLabel: string;
  settlementLabel: string;
  settlementValue: string;
  courierRunnerSuffix: string;
  tierLabel: string;
  maxBatchLabel: string;
  earnedLabel: string;
  activeSigned: string;
  agreementPending: string;
  lockedUntilPrefix: string;
  debtLabel: string;
  rollingReserveLabel: string;
  digitalPledgeBtn: string;
  testLockBtn: string;
  payDebtBtn: string;
  resetBtn: string;
  onlineBtn: string;
  offlineBtn: string;
  handshake1Done: string;
  handshake1Btn: string;
  handshake2Btn: string;
  pinPlaceholder: string;
  fillDemoPin: string;
  flagPinBtn: string;
  demoPinView: string;
  courierNoOrders: string;
  modeDelivery: string;
  modePickup: string;
  adminKpis: {
    meals: string;
    foodKg: string;
    co2: string;
    studentSavings: string;
    merchantRecovered: string;
    courierIncome: string;
  };
  adminResetDemo: string;
  adminResetting: string;
  disputeQueueTitle: string;
  collusionBadge: string;
  humanReviewBadge: string;
  crossBuyerFresh: string;
  issueLabel: string;
  appealLabel: string;
  dismissCollusionBtn: string;
  approveAppealBtn: string;
  upholdStrikeBtn: string;
  resolvedPrefix: string;
  voiceLogsTitle: string;
  auditLogsTitle: string;
  noLogsYet: string;
  signInBtn: string;
  demoModePill: string;
  roleLockedPill: string;
  authModal: {
    title: string;
    subtitle: string;
    loginTab: string;
    signupTab: string;
    fullName: string;
    email: string;
    password: string;
    role: string;
    loginSubmit: string;
    signupSubmit: string;
    working: string;
    signedInAs: string;
    rbacToggleLabel: string;
    signOutBtn: string;
    quickDemoTitle: string;
    demoNote: string;
  };
  adminTabs: {
    overview: string;
    approvals: string;
    payments: string;
    logs: string;
  };
  adminApprovals: {
    restaurantsTitle: string;
    studentsTitle: string;
    approve: string;
    suspend: string;
    reject: string;
    saveComm: string;
    statusLabel: string;
    commissionLabel: string;
    noPending: string;
  };
  adminPayments: {
    ledgerTitle: string;
    ledgerSub: string;
    orderCol: string;
    providerCol: string;
    grossCol: string;
    restNetCol: string;
    commCol: string;
    courierCol: string;
    statusCol: string;
    actionCol: string;
    refundBtn: string;
    refundedBadge: string;
    testPaymeBtn: string;
    testClickBtn: string;
    payoutTitle: string;
    nextSundayLabel: string;
    totalPendingLabel: string;
    runPayoutBtn: string;
    exportCsvBtn: string;
    historyTitle: string;
    ordersCountLabel: string;
    allTimeLabel: string;
    noPayments: string;
  };
  langSwitchLabel: string;
  voicePanel: {
    collapseBtn: string;
    expandBtn: string;
    tabBrowserAi: string;
    tabTwilioPhone: string;
    tabPriceSim: string;
  };
  studentTabs: {
    meals: string;
    orders: string;
    map: string;
    trackOnMap: string;
    guideSteps: [string, string, string];
  };
  courierTabs: {
    deliveries: string;
    routeMap: string;
    demoToolsLabel: string;
  };
  map: {
    title: string;
    subtitle: string;
    onlineCouriers: string;
    noCouriersOnline: string;
    activeRoute: string;
    etaPrefix: string;
    minLabel: string;
    steps: {
      reserved: string;
      assigned: string;
      pickedUp: string;
      delivered: string;
    };
    walkMode: string;
    bikeMode: string;
    deliveriesLabel: string;
    online: string;
    offline: string;
    selectOrder: string;
    selfPickupNote: string;
    streetStyle: string;
    darkStyle: string;
    myLocation: string;
    centerCampus: string;
    liveMoving: string;
    distanceUnit: string;
    gpsLocated: string;
    gpsDenied: string;
    realRoadRoute: string;
  };
  verifyModal: {
    title: string;
    desc: string;
    fullName: string;
    university: string;
    email: string;
    studentId: string;
    dormRoom: string;
    submit: string;
  };
  pledgeModal: {
    title: string;
    items: Array<{ lead: string; body: string }>;
    agree: string;
    submit: string;
  };
  viewPledge: string;
}

export const I18N: Record<Lang, UiStrings> = {
  en: {
    badge: "Twilio Voice AI Hackathon · 3-Sided Campus Economy",
    subtitle:
      "Fresh evening surplus food for verified students · 20-sec Voice AI listing · Student Runner batch delivery",
    tabs: {
      student: "Student",
      restaurant: "Restaurant",
      courier: "Campus Runner",
      admin: "Admin & Impact",
    },
    dbLive: "Live Supabase DB",
    dbDemo: "Demo Data Mode",
    verifiedStudent: "Verified Student",
    verifyStudent: "Verify Student ID",
    studentHeading: "Verified Student Surplus Drops",
    studentSub:
      "3rd-degree price discrimination protects restaurant daytime prices while unlocking 50–70% evening discounts.",
    ecoBonus: "Bring Own Container (-5% Eco Bonus on Self-Pickup)",
    selfPickup: "Self-Pickup",
    studentDelivery: "Student Delivery (+$0.45)",
    searchPlaceholder: "Search plov, samsa, bakery, halal...",
    filters: {
      all: "All",
      hot: "Hot",
      bakery: "Bakery",
      halal: "Halal",
      under2: "Under $2",
    },
    sortLabel: "Sort:",
    sortOptions: {
      price: "Lowest Price",
      time: "Ending Soon",
      distance: "Closest Walk",
    },
    emptyMealsTitle: "No surplus meals match these filters.",
    emptyMealsSub: "Try clearing search or increasing closing-time simulation.",
    clearFilters: "Clear Filters",
    walkLabel: "min walk",
    freshnessLabel: "Freshness",
    leftMinLabel: "m left",
    cookedLabel: "Cooked",
    expLabel: "Exp",
    storageLabel: "Storage",
    leftPortionsLabel: "left",
    floorLabel: "Floor",
    myOrdersTitle: "My Active Orders (Pickup QR & Secret Delivery PIN)",
    myOrdersSub: "Golden Rule: share your 4-digit PIN only when the food is right in front of you.",
    pickupQrLabel: "Pickup QR",
    secretPinLabel: "Secret PIN",
    escrowLabel: "Escrow",
    sendPinSms: "SMS PIN",
    sendingSms: "Sending...",
    noOrdersYet: "No active orders yet — reserve any surplus drop above!",
    voiceTitle: "Live Voice AI Sandbox (Twilio + Gemini)",
    voiceSub:
      "Speak in browser OR trigger a real Twilio call/SMS from +1 737-250-8034.",
    liveSyncOn: "LIVE SYNC ON",
    restMode: "REST MODE",
    roles: {
      restaurant: "Restaurant",
      student: "Student",
      courier: "Courier",
      safety_check: "Safety Check",
    },
    audioOn: "Audio On",
    muted: "Muted",
    callBarLabel: "Twilio Live Phone / SMS:",
    callNow: "Call Now",
    dialing: "Dialing...",
    sendSmsPinBtn: "Test SMS PIN",
    callRoleHint: "Instant marketplace update on live call",
    trialHint:
      "When you pick up, Twilio Trial plays a mandatory 5-second English notice — press 1 on your keypad, and Student Food AI will speak with you live in your selected language!",
    quickPresetsLabel: "Quick Demo:",
    promptPlaceholder: "Speak or type what the caller says (press Enter to run)...",
    micBtn: "Mic",
    runVoice: "Run Voice AI",
    runningVoice: "Calling...",
    clearLog: "Clear",
    priceSimTitle: "Dynamic Pricing Time Simulator",
    priceSimSub:
      "Fast-forward closing time to watch surplus prices decay toward the safety floor",
    priceSimNow: "Now",
    restaurantFormTitle: "Quick Surplus Publish (Web Mirror of 20-sec Voice AI Call)",
    restaurantFormSub:
      "All batches require food safety storage condition & expiry tracking.",
    dishPlaceholder: "Dish name",
    portionsPlaceholder: "Portions",
    basePricePlaceholder: "Base USD",
    storageOptions: {
      hot: "Hot Meal",
      bakery: "Bakery",
      chilled: "Chilled",
      ambient: "Ambient",
    },
    pickupClosesIn: "Pickup closes in",
    minutesFloorHint: "minutes · Minimum floor auto-calculated at 30%",
    publishBatchBtn: "Publish Live Batch",
    publishingBatchBtn: "Publishing...",
    freshBadge: "Fresh",
    sunkCostRecovered: "Sunk-Cost Recovered",
    commissionRate: "Commission Rate",
    redStrikesLabel: "12-Mo Red Strikes",
    settlementLabel: "Settlement",
    settlementValue: "24h Hold / Sunday Payout",
    courierRunnerSuffix: "Campus Runner",
    tierLabel: "Tier",
    maxBatchLabel: "Max",
    earnedLabel: "Earned",
    activeSigned: "Active & Agreement Signed",
    agreementPending: "Agreement Pending",
    lockedUntilPrefix: "LOCKED: until",
    debtLabel: "Debt",
    rollingReserveLabel: "Rolling reserve:",
    digitalPledgeBtn: "Digital Pledge",
    testLockBtn: "Test 6-mo + Debt Lock",
    payDebtBtn: "Pay Debt",
    resetBtn: "Reset",
    onlineBtn: "ONLINE (Accepting Batches)",
    offlineBtn: "OFFLINE",
    handshake1Done: "Handshake #1 Complete (Pickup QR Verified)",
    handshake1Btn: "Handshake #1: Scan Pickup QR",
    handshake2Btn: "Handshake #2",
    pinPlaceholder: "Enter 4-digit PIN FIRST",
    fillDemoPin: "Fill Demo PIN",
    flagPinBtn: "Buyer Refused PIN → Trigger 30s AI Call",
    demoPinView: "Secret Buyer Delivery PIN (demo view):",
    courierNoOrders: "No assigned orders yet. Reserve a meal in the Student tab!",
    modeDelivery: "Delivery",
    modePickup: "Self-Pickup",
    adminKpis: {
      meals: "Meals Rescued",
      foodKg: "Food Saved (kg)",
      co2: "CO₂ Prevented",
      studentSavings: "Student Savings",
      merchantRecovered: "Merchant Recovered",
      courierIncome: "Student Courier Income",
    },
    adminResetDemo: "Reset Demo Data",
    adminResetting: "Resetting...",
    disputeQueueTitle: "Trust, Anti-Collusion & Appeal Review Queue",
    collusionBadge: "Collusion Cluster (0.1x Weight)",
    humanReviewBadge: "Human Review",
    crossBuyerFresh: "Cross-Buyer Fresh:",
    issueLabel: "Issue:",
    appealLabel: "Appeal:",
    dismissCollusionBtn: "Dismiss Collusion",
    approveAppealBtn: "Approve Appeal",
    upholdStrikeBtn: "Uphold Strike",
    resolvedPrefix: "Resolved:",
    voiceLogsTitle: "Live Voice AI Call & SMS Logs",
    auditLogsTitle: "Immutable Audit Ledger",
    noLogsYet: "No logs recorded yet.",
    signInBtn: "Sign In",
    demoModePill: "Demo Mode",
    roleLockedPill: "Role-Locked",
    authModal: {
      title: "Account & Role Access",
      subtitle:
        "Sign in with Supabase Auth for real role-based access, or switch demo roles cleanly during judging.",
      loginTab: "Sign In",
      signupTab: "Create Account",
      fullName: "Full Name",
      email: "Email",
      password: "Password",
      role: "Role",
      loginSubmit: "Sign In with Supabase",
      signupSubmit: "Create Account",
      working: "Please wait...",
      signedInAs: "Signed in as",
      rbacToggleLabel: "Enforce Role-Based Access Lock (RBAC)",
      signOutBtn: "Sign Out",
      quickDemoTitle: "1-Click Demo Role Switch",
      demoNote:
        "Uncheck RBAC Lock anytime to freely showcase all 4 marketplace perspectives in a single tab.",
    },
    adminTabs: {
      overview: "Overview & Disputes",
      approvals: "Approvals & Commission",
      payments: "Payments & Payouts",
      logs: "Voice & Audit Logs",
    },
    adminApprovals: {
      restaurantsTitle: "Partner Restaurant Approvals & Commission",
      studentsTitle: "Student ID Verification Queue",
      approve: "Approve",
      suspend: "Suspend",
      reject: "Reject",
      saveComm: "Save",
      statusLabel: "Status",
      commissionLabel: "Commission",
      noPending: "No student applications found.",
    },
    adminPayments: {
      ledgerTitle: "Cashless Split-Payment Ledger (Demo + Test Gateways)",
      ledgerSub:
        "MVP note: real customer funds are never held directly — split payouts run in sandbox mode until Payme/Click merchant agreement is active.",
      orderCol: "Order",
      providerCol: "Provider",
      grossCol: "Gross",
      restNetCol: "Merchant Net",
      commCol: "Fee",
      courierCol: "Courier",
      statusCol: "Status",
      actionCol: "Action",
      refundBtn: "Refund",
      refundedBadge: "Refunded",
      testPaymeBtn: "Test Payme Webhook",
      testClickBtn: "Test Click Webhook",
      payoutTitle: "Weekly Sunday Payout Report",
      nextSundayLabel: "Next Sunday Close:",
      totalPendingLabel: "Pending Net Payout:",
      runPayoutBtn: "Run Sunday Payout",
      exportCsvBtn: "Export CSV",
      historyTitle: "Recent Payout Runs",
      ordersCountLabel: "orders",
      allTimeLabel: "All-time recovered:",
      noPayments: "No payment records yet.",
    },
    langSwitchLabel: "O'zbekcha",
    voicePanel: {
      collapseBtn: "Collapse",
      expandBtn: "Expand",
      tabBrowserAi: "Browser Voice AI",
      tabTwilioPhone: "Twilio Phone & SMS",
      tabPriceSim: "Price Simulator",
    },
    studentTabs: {
      meals: "Surplus Meals",
      orders: "My Orders",
      map: "Live Map & Couriers",
      trackOnMap: "Track on Map",
      guideSteps: [
        "1. Choose surplus meal",
        "2. Reserve & get QR/PIN",
        "3. Track runner on map",
      ],
    },
    courierTabs: {
      deliveries: "Active Deliveries",
      routeMap: "Campus Route Map",
      demoToolsLabel: "Demo Safety Controls:",
    },
    map: {
      title: "Live Campus Route Map & Active Couriers",
      subtitle:
        "Track real-time Student Runners walking or biking from partner kitchens to dorms.",
      onlineCouriers: "online",
      noCouriersOnline: "No couriers online right now — Self-Pickup is available.",
      activeRoute: "Active Route:",
      etaPrefix: "ETA:",
      minLabel: "min",
      steps: {
        reserved: "Reserved",
        assigned: "Runner Assigned",
        pickedUp: "Picked Up (QR)",
        delivered: "Delivered (PIN)",
      },
      walkMode: "On foot",
      bikeMode: "Bike",
      deliveriesLabel: "deliveries",
      online: "ONLINE",
      offline: "OFFLINE",
      selectOrder: "Track:",
      selfPickupNote: "Self-Pickup route: walk directly from your dorm to the restaurant.",
      streetStyle: "Street Map",
      darkStyle: "Dark Map",
      myLocation: "My GPS",
      centerCampus: "Campus",
      liveMoving: "LIVE GPS",
      distanceUnit: "m",
      gpsLocated: "Centered on your live GPS location.",
      gpsDenied: "GPS permission blocked — staying on Tashkent TSUE Campus.",
      realRoadRoute: "Real street route (OSRM)",
    },
    verifyModal: {
      title: "Student Verification",
      desc: "Verified student access enables 3rd-degree price discrimination so partner restaurants can offer 50–70% evening discounts without hurting daytime full-price demand.",
      fullName: "Full Name",
      university: "University",
      email: "Student Email",
      studentId: "Student ID Code",
      dormRoom: "Dorm & Room",
      submit: "Confirm Verified Student Access",
    },
    pledgeModal: {
      title: "Digital Courier Agreement",
      items: [
        {
          lead: "1. Dual-Handshake Pickup:",
          body: "I will scan the restaurant Pickup QR code and count all items before departing.",
        },
        {
          lead: "2. PIN-First Golden Rule:",
          body: "I will verify the buyer's 4-digit secret Delivery PIN before handing over any meal.",
        },
        {
          lead: "3. Financial Liability & Dual-Lock:",
          body: "Unexcused non-delivery creates a meal debt equal to the order value and triggers a 6-month suspension. Access restores ONLY when both the 6-month period ends AND the debt reaches $0.00.",
        },
        {
          lead: "4. Fair Appeal Right:",
          body: "If an emergency occurs or a buyer refuses to share the PIN, I can trigger the 30-sec Twilio Voice AI call and submit an appeal for human review.",
        },
      ],
      agree: "I agree to the Campus Runner Digital Pledge & Accountability Rules.",
      submit: "Sign Agreement & Enable Runner Mode",
    },
    viewPledge: "Courier Digital Agreement",
  },
  uz: {
    badge: "Twilio Voice AI Hackathon · 3 Tomonlama Talaba Ekotizimi",
    subtitle:
      "Tasdiqlangan talabalar uchun kechki arzon taomlar · 20 soniyalik Voice AI e'lon · Talaba kuryer yetkazish",
    tabs: {
      student: "Talaba",
      restaurant: "Restoran",
      courier: "Talaba Kuryer",
      admin: "Admin va Ta'sir",
    },
    dbLive: "Jonli Supabase Baza",
    dbDemo: "Demo Rejim",
    verifiedStudent: "Tasdiqlangan Talaba",
    verifyStudent: "Talabalikni Tasdiqlash",
    studentHeading: "Talabalar Uchun Kechki Chegirmali Taomlar",
    studentSub:
      "3-darajali narx diskriminatsiyasi restoran kunduzgi narxini himoya qiladi va talabalarga 50–70% chegirma beradi.",
    ecoBonus: "O'z idishingiz bilan keling (-5% Eco Bonus, Self-Pickup)",
    selfPickup: "O'zim olib ketaman",
    studentDelivery: "Talaba kuryer (+$0.45)",
    searchPlaceholder: "Palov, somsa, pishiriq, halol qidirish...",
    filters: {
      all: "Barchasi",
      hot: "Issiq",
      bakery: "Pishiriq",
      halal: "Halol",
      under2: "$2 dan arzon",
    },
    sortLabel: "Saralash:",
    sortOptions: {
      price: "Eng arzon",
      time: "Tez tugaydigan",
      distance: "Eng yaqin",
    },
    emptyMealsTitle: "Bu filtrga mos taom topilmadi.",
    emptyMealsSub: "Filtrni tozalang yoki vaqt simulyatorini o'zgartiring.",
    clearFilters: "Filtrni tozalash",
    walkLabel: "daq piyoda",
    freshnessLabel: "Yangilik",
    leftMinLabel: "daq qoldi",
    cookedLabel: "Pishgan",
    expLabel: "Muddati",
    storageLabel: "Saqlash",
    leftPortionsLabel: "dona qoldi",
    floorLabel: "Min narx",
    myOrdersTitle: "Mening Faol Buyurtmalarim (QR va Maxfiy PIN)",
    myOrdersSub: "Oltin qoida: 4 xonali PIN kodni faqat ovqatni qo'lingizga olganingizda ayting.",
    pickupQrLabel: "Olish QR",
    secretPinLabel: "Maxfiy PIN",
    escrowLabel: "Escrow",
    sendPinSms: "SMS PIN",
    sendingSms: "Yuborilmoqda...",
    noOrdersYet: "Hozircha buyurtma yo'q — yuqoridagi taomlardan birini band qiling!",
    voiceTitle: "Jonli Voice AI Sandbox (Twilio + Gemini)",
    voiceSub:
      "Brauzerda gapiring YOKI +1 737-250-8034 dan haqiqiy Twilio qo'ng'iroq/SMS yuboring.",
    liveSyncOn: "JONLI SINXRON",
    restMode: "REST REJIM",
    roles: {
      restaurant: "Restoran",
      student: "Talaba",
      courier: "Kuryer",
      safety_check: "Tekshiruv",
    },
    audioOn: "Ovoz Yoqilgan",
    muted: "Ovoz O'chirilgan",
    callBarLabel: "Twilio Jonli Qo'ng'iroq / SMS:",
    callNow: "Qo'ng'iroq qilish",
    dialing: "Terilmoqda...",
    sendSmsPinBtn: "SMS PIN sinash",
    callRoleHint: "Qo'ng'iroq paytida bozor jonli yangilanadi",
    trialHint:
      "Qo'ng'iroqni ko'targaningizda Twilio Trial 5 soniyalik inglizcha ogohlantirish aytadi — telefonda 1 tugmasini bosing, shundan keyin Student Food AI siz bilan o'zbek tilida jonli gaplashadi!",
    quickPresetsLabel: "Tez sinov:",
    promptPlaceholder: "Gapiring yoki buyruqni yozing (Enter — ishga tushirish)...",
    micBtn: "Mikrofon",
    runVoice: "Voice AI Ishlatish",
    runningVoice: "Bajarilmoqda...",
    clearLog: "Tozalash",
    priceSimTitle: "Dinamik Narx Vaqt Simulyatori",
    priceSimSub:
      "Yopilish vaqtini oldinga suring — narx minimal chegaragacha tushishini ko'ring",
    priceSimNow: "Hozir",
    restaurantFormTitle: "Tezkor E'lon (20 soniyalik Voice AI qo'ng'iroqning veb ko'rinishi)",
    restaurantFormSub:
      "Barcha partiyalar uchun saqlash sharoiti va yaroqlilik muddati majburiy.",
    dishPlaceholder: "Taom nomi",
    portionsPlaceholder: "Porsiya",
    basePricePlaceholder: "Asl narx USD",
    storageOptions: {
      hot: "Issiq taom",
      bakery: "Pishiriq",
      chilled: "Sovutilgan",
      ambient: "Oddiy harorat",
    },
    pickupClosesIn: "Olib ketish tugaydi:",
    minutesFloorHint: "daqiqada · Minimal narx avtomatik 30% qilib olinadi",
    publishBatchBtn: "Jonli E'lon Qilish",
    publishingBatchBtn: "Joylanmoqda...",
    freshBadge: "Yangi",
    sunkCostRecovered: "Qaytarilgan xarajat",
    commissionRate: "Komissiya stavkasi",
    redStrikesLabel: "12 oylik qizil jarima",
    settlementLabel: "Hisob-kitob",
    settlementValue: "24 soat Escrow / Yakshanba to'lov",
    courierRunnerSuffix: "Talaba Kuryer",
    tierLabel: "Daraja",
    maxBatchLabel: "Maks",
    earnedLabel: "Daromad",
    activeSigned: "Faol va Shartnoma imzolangan",
    agreementPending: "Shartnoma kutilmoqda",
    lockedUntilPrefix: "BLOKLANGAN: muddat",
    debtLabel: "Qarz",
    rollingReserveLabel: "Zaxira fondi:",
    digitalPledgeBtn: "Raqamli Shartnoma",
    testLockBtn: "6-oy + Qarz blokini sinash",
    payDebtBtn: "Qarzni to'lash",
    resetBtn: "Tiklash",
    onlineBtn: "ONLAYN (Buyurtma qabul qilinmoqda)",
    offlineBtn: "OFLAYN",
    handshake1Done: "1-tasdiq bajarildi (Olish QR skanerlandi)",
    handshake1Btn: "1-tasdiq: Olish QR skanerlash",
    handshake2Btn: "2-tasdiq",
    pinPlaceholder: "Avval 4 xonali PIN kiriting",
    fillDemoPin: "Demo PIN kiritish",
    flagPinBtn: "Xaridor PIN bermadi → 30s AI qo'ng'iroq",
    demoPinView: "Xaridor maxfiy PIN kodi (demo ko'rinish):",
    courierNoOrders: "Hozircha biriktirilgan buyurtma yo'q. Talaba bo'limidan buyurtma bering!",
    modeDelivery: "Yetkazib berish",
    modePickup: "O'zi olib ketish",
    adminKpis: {
      meals: "Qutqarilgan taomlar",
      foodKg: "Tejalgan oziq-ovqat (kg)",
      co2: "Oldi olingan CO₂",
      studentSavings: "Talaba tejagan mablag'",
      merchantRecovered: "Restoran foydasi",
      courierIncome: "Talaba kuryer daromadi",
    },
    adminResetDemo: "Demo ma'lumotlarni tiklash",
    adminResetting: "Tiklanmoqda...",
    disputeQueueTitle: "Ishonch, Soxta Baho va Apellyatsiya Navbati",
    collusionBadge: "Til biriktirish shubhasi (0.1x vazn)",
    humanReviewBadge: "Inson tekshiruvi",
    crossBuyerFresh: "Boshqa xaridorlar 'Yangi':",
    issueLabel: "Muammo:",
    appealLabel: "Apellyatsiya:",
    dismissCollusionBtn: "Shubhani rad etish",
    approveAppealBtn: "Apellyatsiyani qabul qilish",
    upholdStrikeBtn: "Jarimani tasdiqlash",
    resolvedPrefix: "Hal etildi:",
    voiceLogsTitle: "Jonli Voice AI Qo'ng'iroq va SMS Jurnali",
    auditLogsTitle: "O'zgarmas Audit Jurnali",
    noLogsYet: "Hozircha yozuvlar yo'q.",
    signInBtn: "Kirish",
    demoModePill: "Demo Rejim",
    roleLockedPill: "Rol Himoyalangan",
    authModal: {
      title: "Akkaunt va Rol Himoyasi",
      subtitle:
        "Haqiqiy rolga asoslangan kirish (RBAC) uchun Supabase Auth orqali kiring yoki hakamlar uchun demo rolni tanlang.",
      loginTab: "Kirish",
      signupTab: "Ro'yxatdan o'tish",
      fullName: "To'liq ism-familiya",
      email: "Email",
      password: "Parol",
      role: "Rol",
      loginSubmit: "Supabase orqali kirish",
      signupSubmit: "Akkaunt yaratish",
      working: "Kutilmoqda...",
      signedInAs: "Kirilgan akkaunt:",
      rbacToggleLabel: "Rolga asoslangan kirish blokini (RBAC) yoqish",
      signOutBtn: "Chiqish",
      quickDemoTitle: "1 bosishda Demo Rolni tanlash",
      demoNote:
        "RBAC qulfini o'chirib qo'ysangiz, bitta oynada barcha 4 ta rolni erkin ko'rsatishingiz mumkin.",
    },
    adminTabs: {
      overview: "Umumiy va Nizolar",
      approvals: "Tasdiqlash va Komissiya",
      payments: "To'lovlar va Payout",
      logs: "Voice va Audit Loglar",
    },
    adminApprovals: {
      restaurantsTitle: "Hamkor Restoranlarni Tasdiqlash va Komissiya",
      studentsTitle: "Talabalik Hujjatini Tasdiqlash Navbati",
      approve: "Tasdiqlash",
      suspend: "To'xtatish",
      reject: "Rad etish",
      saveComm: "Saqlash",
      statusLabel: "Holat",
      commissionLabel: "Komissiya",
      noPending: "Talaba arizalari topilmadi.",
    },
    adminPayments: {
      ledgerTitle: "Naqd pulsiz Split-To'lov Jurnali (Demo + Test Shlyuzlar)",
      ledgerSub:
        "MVP qoidasi: haqiqiy mablag' o'zimizda ushlab turilmaydi — Payme/Click shartnomasi tasdiqlangunga qadar sinov rejimida ishlaydi.",
      orderCol: "Buyurtma",
      providerCol: "Provayder",
      grossCol: "Jami",
      restNetCol: "Restoran",
      commCol: "Komissiya",
      courierCol: "Kuryer",
      statusCol: "Holat",
      actionCol: "Amal",
      refundBtn: "Qaytarish",
      refundedBadge: "Qaytarildi",
      testPaymeBtn: "Payme Webhook sinash",
      testClickBtn: "Click Webhook sinash",
      payoutTitle: "Yakshanbalik Haftalik Payout Hisoboti",
      nextSundayLabel: "Keyingi yakshanba yopilish:",
      totalPendingLabel: "To'lanadigan sof summa:",
      runPayoutBtn: "Yakshanba to'lovini bajarish",
      exportCsvBtn: "CSV yuklab olish",
      historyTitle: "Oxirgi payout amallari",
      ordersCountLabel: "ta buyurtma",
      allTimeLabel: "Jami qaytarilgan:",
      noPayments: "Hozircha to'lov yozuvlari yo'q.",
    },
    langSwitchLabel: "English",
    voicePanel: {
      collapseBtn: "Yig'ish",
      expandBtn: "Ochish",
      tabBrowserAi: "Brauzer Voice AI",
      tabTwilioPhone: "Twilio Qo'ng'iroq / SMS",
      tabPriceSim: "Narx Simulyatori",
    },
    studentTabs: {
      meals: "Chegirmali Taomlar",
      orders: "Buyurtmalarim",
      map: "Jonli Xarita va Kuryerlar",
      trackOnMap: "Xaritada ko'rish",
      guideSteps: [
        "1. Taomni tanlang",
        "2. Band qiling — QR va PIN oling",
        "3. Kuryerni xaritada kuzating",
      ],
    },
    courierTabs: {
      deliveries: "Faol Yetkazishlar",
      routeMap: "Yo'l Xaritasi",
      demoToolsLabel: "Demo xavfsizlik sinovi:",
    },
    map: {
      title: "Jonli Kampus Yo'l Xaritasi va Kuryerlar",
      subtitle:
        "Restorandan yotoqxonagacha piyoda yoki velosipedda kelayotgan talaba kuryerlarni jonli kuzating.",
      onlineCouriers: "onlayn",
      noCouriersOnline: "Hozircha onlayn kuryer yo'q — O'zingiz olib ketishingiz mumkin.",
      activeRoute: "Faol marshrut:",
      etaPrefix: "Yetish vaqti:",
      minLabel: "daq",
      steps: {
        reserved: "Band qilindi",
        assigned: "Kuryer biriktirildi",
        pickedUp: "Olindi (QR)",
        delivered: "Yetkazildi (PIN)",
      },
      walkMode: "Piyoda",
      bikeMode: "Velosiped",
      deliveriesLabel: "yetkazish",
      online: "ONLAYN",
      offline: "OFLAYN",
      selectOrder: "Kuzatish:",
      selfPickupNote: "O'zi olib ketish yo'li: yotoqxonadan to'g'ridan-to'g'ri restoranga boring.",
      streetStyle: "Ko'cha xaritasi",
      darkStyle: "Qorong'i",
      myLocation: "Mening GPS",
      centerCampus: "Kampus",
      liveMoving: "JONLI GPS",
      distanceUnit: "m",
      gpsLocated: "Sizning haqiqiy GPS joylashuvingiz ko'rsatildi.",
      gpsDenied: "GPS ruxsati berilmagan — Toshkent TDIU kampusi ko'rsatilmoqda.",
      realRoadRoute: "Haqiqiy ko'cha marshruti (OSRM)",
    },
    verifyModal: {
      title: "Talabalikni Tasdiqlash",
      desc: "Tasdiqlangan talaba maqomi restoran kunduzgi narxlarini saqlagan holda kechki 50–70% chegirmalardan foydalanish imkonini beradi.",
      fullName: "To'liq ism-familiya",
      university: "Universitet",
      email: "Talaba emaili",
      studentId: "Student ID kodi",
      dormRoom: "Yotoqxona va xona",
      submit: "Tasdiqlangan talaba huquqini yoqish",
    },
    pledgeModal: {
      title: "Raqamli Kuryer Shartnomasi",
      items: [
        {
          lead: "1. Ikki bosqichli olish (Handshake #1):",
          body: "Taomni olishdan oldin restoran Pickup QR kodini skanerlayman va sonini sanab olaman.",
        },
        {
          lead: "2. PIN-birinchi oltin qoidasi:",
          body: "Taomni topshirishdan OLDIN xaridorning 4 xonali maxfiy Delivery PIN kodini tasdiqlayman.",
        },
        {
          lead: "3. Moliyaviy javobgarlik va Ikki shartli blok:",
          body: "Sababsiz yetkazmaslik buyurtma qiymatiga teng qarz va 6 oylik blok beradi. Akkaunt FAQAT 6 oy tugaganda VA qarz $0.00 bo'lganda ochiladi.",
        },
        {
          lead: "4. Adolatli apellyatsiya huquqi:",
          body: "Favqulodda holat yoki xaridor PIN bermasa, 30 soniyalik Twilio AI qo'ng'irog'ini yoqib inson tekshiruviga topshirishim mumkin.",
        },
      ],
      agree: "Campus Runner raqamli shartnomasi va javobgarlik qoidalariga roziman.",
      submit: "Shartnomani imzolash va Kuryer rejimini yoqish",
    },
    viewPledge: "Raqamli Kuryer Shartnomasi",
  },
};