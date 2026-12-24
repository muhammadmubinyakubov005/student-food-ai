# Student Food AI — Voice-Powered Campus Surplus Marketplace

Built for the **Twilio Voice AI Hackathon** (`twilio.devpost.com`, submission deadline **January 26, 2027 @ 06:00 GMT+5**).

**Student Food AI** connects **restaurants/choyxonas**, **verified students**, and **student couriers (Campus Runners)** into one closed-loop, Voice AI-powered campus circular economy:
- **20-Second Voice AI Restaurant Listings:** Closing kitchens call in (no typing!) — Twilio ConversationRelay + **Gemini Helium** captures dish, portions, closing time, storage condition, and allergens, applies **Dynamic Decay Pricing**, and publishes live.
- **Verified Students Only (3rd-Degree Price Discrimination):** Protects restaurant daytime prices while unlocking 50–70% evening discounts + **-5% Eco-Bonus** for reusable containers on self-pickup.
- **Student Courier Batch Delivery:** Students earn extra income delivering 2–4 dorm orders on foot/bike after evening lectures (zero fuel cost).
- **Dual-Handshake & Accountability:**
  1. **Handshake #1:** Courier scans restaurant Pickup QR (`picked_up`).
  2. **Handshake #2:** Golden Rule — *PIN first, then handover*. Escrow releases only after matching 4-digit buyer PIN.
  3. **Safety Escalation:** 15-min delay check call & 30-sec buyer missing-PIN call via Twilio Voice AI.
  4. **Dual-Condition Lock Rule:** Unpaid breach triggers `6-month suspension` + `unpaid_debt`; account unlocks ONLY when `NOW() >= suspended_until AND unpaid_debt = 0` (with appeal workflow).

---

## Clean Modular Repository Structure

```text
student-food-ai/
├── LICENSE                       # MIT License (Devpost open-source requirement)
├── .gitignore                    # Blocks secrets, build artifacts, node_modules
├── preview.html                  # Zero-install interactive demo (open directly in Chrome!)
├── supabase/
│   ├── schema.sql                # Entry point pointing to ordered migrations
│   └── migrations/
│       ├── 001_core_schema.sql   # 7 enums, 16 tables, security-invoker view, immutable audit trigger
│       ├── 002_rls_security.sql  # RLS enabled on all 16 tables + least-privilege owner policies
│       └── 003_seed_pilot.sql    # Idempotent pilot seed data (3 restaurants, 2 students, 4 batches)
├── voice-server/                 # Modular Node.js + WebSocket + Twilio ConversationRelay + @google/genai
│   ├── package.json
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
│       │   └── twilio.ts         # TwiML & outbound call router (/twilio/voice, /twilio/outbound)
│       └── server.ts             # Thin HTTP + WebSocket entrypoint (/ws, /ws/dashboard)
└── web/                          # Modular Next.js 15 + TypeScript + Tailwind CSS app
    ├── package.json
    ├── tsconfig.json
    ├── next.config.ts
    ├── tailwind.config.ts
    ├── postcss.config.mjs
    ├── .env.example
    └── src/
        ├── lib/                  # types.ts, pricing.ts, mockData.ts, api.ts
        ├── components/           # Navbar, VoiceSandbox, StudentMarketplace, RestaurantPortal, CourierPortal, AdminDashboard
        └── app/                  # layout.tsx, globals.css, page.tsx
```

---

## Quick Start

### Option A — Instant Preview (Zero Install)
Open `preview.html` directly in Chrome to test all 4 roles, Dynamic Decay Pricing slider, Dual-Handshake QR/PIN, 6-month + debt lock tester, and microphone-enabled Voice AI Sandbox.

### Option B — Full Stack (`voice-server` + `web` + Supabase)
1. **Install Node.js 22 LTS & Git** locally:
   - https://nodejs.org/
   - https://git-scm.com/
2. **Start Voice AI Server:**
   ```bash
   cd voice-server
   cp .env.example .env   # add GEMINI_API_KEY, TWILIO_*, SUPABASE_*
   npm install
   npm run dev
   ```
3. **Start Web App:**
   ```bash
   cd web
   cp .env.example .env.local
   npm install
   npm run dev
   ```
4. **Connect Twilio ConversationRelay:**
   - Expose port `8080` via ngrok or deploy `voice-server/` to Railway/Render.
   - Set your Twilio number's Voice Webhook to `POST https://<your-public-url>/twilio/voice?role=restaurant`.

---

## 4-Week Hackathon Sprint (Dec 24, 2026 – Jan 25, 2027)
- **Week 1:** Modular monorepo, Supabase (16 tables + RLS), GitHub, Vercel live deploy, Twilio ConversationRelay + `gemini-helium`.
- **Week 2:** Full Student Voice Concierge + Courier Voice Dispatch + live DB sync.
- **Week 3:** Live Twilio PSTN phone testing + Admin Trust/Anti-Collusion/Appeal queue polish.
- **Week 4:** End-to-end QA, 3-minute demo video, Devpost submission.
