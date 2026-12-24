# Student Food AI — Voice-Powered Campus Surplus Marketplace

Built for the **Twilio Voice AI Hackathon** (`twilio.devpost.com`, submission deadline **January 26, 2027 @ 06:00 GMT+5**).

- **Live Web App (Vercel):** https://student-food-ai.vercel.app
- **Supabase Database:** 16 PostgreSQL tables + Row-Level Security + Realtime (`food_batches`, `orders`)
- **License:** MIT

**Student Food AI** connects **restaurants/choyxonas**, **verified students**, and **student couriers (Campus Runners)** into one closed-loop, Voice AI-powered campus circular economy:
- **20-Second Voice AI Restaurant Listings:** Closing kitchens call in (no typing!) — Twilio Voice AI + **Gemini Helium** captures dish, portions, closing time, storage condition, and allergens, applies **Dynamic Decay Pricing**, and publishes live.
- **Verified Students Only (3rd-Degree Price Discrimination):** Protects restaurant daytime prices while unlocking 50–70% evening discounts + **-5% Eco-Bonus** for reusable containers on self-pickup.
- **Student Courier Batch Delivery:** Students earn extra income delivering 2–4 dorm orders on foot/bike after evening lectures (zero fuel cost).
- **Dual-Handshake & Accountability:**
  1. **Handshake #1:** Courier scans restaurant Pickup QR (`picked_up`).
  2. **Handshake #2:** Golden Rule — *PIN first, then handover*. Escrow releases only after matching 4-digit buyer PIN.
  3. **Safety Escalation:** 15-min delay check call & 30-sec buyer missing-PIN call via Twilio Voice AI.
  4. **Dual-Condition Lock Rule:** Unpaid breach triggers `6-month suspension` + `unpaid_debt`; account unlocks ONLY when `NOW() >= suspended_until AND unpaid_debt = 0` (with appeal workflow).

---

## Twilio Setup: Limited Trial (\$0 Today) vs. Full Access (\$25 Hackathon Promo)

### 1. Request Your Free \$25 Twilio Hackathon Promo Code
- **Form:** https://forms.gle/ovVrkQKSnznaJCSC8 (Deadline: **Jan 22, 2027 @ 12:00 pm PT**)
- **Note:** Holiday pause runs **Dec 23 – Jan 4**; submit early to get prioritized on Jan 5. Codes expire **Jan 25, 2027 @ 5:00 pm PT**.
- **Redeem:** Twilio Console → **Billing** → **Add more funds** → **Redeem promo code** → submit.

### 2. Webhook Modes Supported by `voice-server/`
Deploy `voice-server/` in 1 click using **`render.yaml`** (Render free web service) or **`voice-server/railway.json`** (Railway), then configure your Twilio Voice Webhook:

- **Limited Trial Mode (\$0 — works immediately!):**
  - `POST https://<your-voice-server-url>/twilio/voice?role=restaurant&mode=gather`
  - Uses Programmable Voice `<Gather input="speech">` → Gemini Helium → `<Say voice="Polly.Joanna">`.
- **Full Access Mode (Unlocks after redeeming \$25 promo code):**
  - `POST https://<your-voice-server-url>/twilio/voice?role=restaurant`
  - Uses **Twilio `<ConversationRelay>`** WebSocket (`wss://<your-voice-server-url>/ws?role=...`) with Deepgram STT + ElevenLabs TTS.
- **SMS PIN Delivery:** `POST https://<your-voice-server-url>/twilio/sms` (`{ to, body }`).

---

## Clean Modular Repository Structure

```text
student-food-ai/
├── LICENSE                       # MIT License (Devpost open-source requirement)
├── .gitignore                    # Blocks secrets, build artifacts, node_modules
├── render.yaml                   # 1-click Render Blueprint for voice-server
├── preview.html                  # Zero-install interactive demo (open directly in Chrome!)
├── supabase/
│   ├── schema.sql                # Entry point pointing to ordered migrations
│   └── migrations/
│       ├── 001_core_schema.sql   # 7 enums, 16 tables, security-invoker view, indexes
│       ├── 002_rls_security.sql  # RLS enabled on all 16 tables + owner-scoped policies
│       ├── 003_seed_pilot.sql    # Idempotent pilot seed data (3 restaurants, 4 batches)
│       └── 004_realtime_and_auth.sql # Realtime publication + authenticated INSERT policies
├── voice-server/                 # Modular Node.js + WebSocket + Twilio + @google/genai
│   ├── package.json
│   ├── railway.json              # 1-click Railway deployment config
│   ├── tsconfig.json
│   ├── .env.example
│   └── src/
│       ├── config.ts             # Typed env configuration
│       ├── pricing.ts            # Dynamic Decay Pricing, Batch Economics & Dual-Unlock Rule
│       ├── supabaseClient.ts     # Optional backend-only Supabase admin client
│       ├── store.ts              # Live in-memory campus store (Supabase-ready)
│       ├── geminiTools.ts        # Interactions API Function Calling loop (gemini-helium)
│       ├── routes/
│       │   ├── api.ts            # REST API router (/health, /api/state, /api/orders, /api/voice/simulate)
│       │   └── twilio.ts         # ConversationRelay + Limited Trial <Gather> + Outbound + SMS
│       └── server.ts             # Thin HTTP + WebSocket entrypoint (/ws, /ws/dashboard)
└── web/                          # Modular Next.js 15.5.9 + TypeScript + Tailwind CSS app
    ├── package.json
    ├── tsconfig.json
    ├── next.config.ts
    ├── tailwind.config.ts
    ├── postcss.config.mjs
    ├── .env.example
    └── src/
        ├── lib/                  # types.ts, pricing.ts, mockData.ts, api.ts, i18n.ts, supabase.ts
        ├── components/           # Navbar, VoiceSandbox, StudentMarketplace, RestaurantPortal, CourierPortal, AdminDashboard, PriceDecaySparkline, StudentVerifyModal, CourierPledgeModal
        └── app/                  # layout.tsx, globals.css, page.tsx
```

---

## Local Quick Start
```bash
# Voice AI Server
cd voice-server && cp .env.example .env && npm install && npm run dev

# Web Frontend
cd web && cp .env.example .env.local && npm install && npm run dev
```
