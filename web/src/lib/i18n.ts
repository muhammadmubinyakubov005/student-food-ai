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
  voiceTitle: string;
  voiceSub: string;
  runVoice: string;
  priceSimTitle: string;
  priceSimSub: string;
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
    voiceTitle: "Live Voice AI Sandbox (Twilio ConversationRelay + Gemini Helium)",
    voiceSub:
      "Test Restaurant, Student, Courier, and Safety Check voice flows — instant marketplace updates.",
    runVoice: "Run Voice AI",
    priceSimTitle: "Dynamic Pricing Time Simulator",
    priceSimSub:
      "Fast-forward closing time to watch surplus prices decay toward the safety floor",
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
    voiceTitle: "Jonli Voice AI Sandbox (Twilio ConversationRelay + Gemini Helium)",
    voiceSub:
      "Restoran, Talaba, Kuryer va Xavfsizlik qo'ng'iroqlarini brauzerda sinab ko'ring.",
    runVoice: "Voice AI Ishlatish",
    priceSimTitle: "Dinamik Narx Vaqt Simulyatori",
    priceSimSub:
      "Yopilish vaqtini oldinga suring — narx minimal chegaragacha tushishini ko'ring",
    viewPledge: "Raqamli Kuryer Shartnomasi",
  },
};
