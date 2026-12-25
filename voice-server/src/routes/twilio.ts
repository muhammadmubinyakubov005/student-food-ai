import crypto from "node:crypto";
import { Router } from "express";
import twilio from "twilio";
import { config } from "../config.js";
import { store } from "../store.js";
import {
  runVoiceTurn,
  synthesizeVoiceAudio,
  VoiceLang,
  VoiceRole,
} from "../geminiTools.js";
import { twilioSignatureMiddleware } from "../middleware/security.js";

const AUDIO_CACHE_MAX = 80;
const AUDIO_DEFAULT_TTL_MS = 15 * 60_000;
const AUDIO_STATIC_TTL_MS = 30 * 60_000;
const TTS_WEBHOOK_TIMEOUT_MS = 7000;

const twilioAudioCache = new Map<string, { buf: Buffer; expiresAt: number }>();

const GREETINGS: Record<VoiceLang, Record<VoiceRole, string>> = {
  uz: {
    restaurant:
      "Assalomu alaykum! Men Student Food AI yordamchisiman. Bugun qaysi issiq taomlardan nechta porsiya qoldi va soat nechada yopilasiz?",
    student:
      "Assalomu alaykum! Men Student Food AI yordamchisiman. Qancha budjetga qanday issiq ovqat qidiryapsiz? Ayting, hozir topib beraman.",
    courier:
      "Salom kuryer! Kampus yaqinida yangi yetkazib berish buyurtmasi tayyor. Tafsilotlarni eshitib qabul qilasizmi?",
    safety_check:
      "Assalomu alaykum! Bu Student Food AI xavfsizlik tekshiruvi. Faol buyurtmangiz bilan hammasi joyidami?",
  },
  en: {
    restaurant:
      "Welcome to Student Food AI! Tell me what fresh surplus food is left tonight, how many portions, and when you close.",
    student:
      "Hi! I am your Student Food AI concierge. Tell me your budget and what kind of evening meal you want near campus.",
    courier:
      "Hey Campus Runner! We have a dorm delivery batch ready on your walk home. Would you like to hear the details?",
    safety_check:
      "Hi, this is the Student Food AI automated safety check. Is everything okay with your active campus delivery?",
  },
};

const REPROMPTS: Record<VoiceLang, string> = {
  uz: "Kechirasiz, ovozingiz aniq eshitilmadi. Marhamat, qaytadan balandroq ayting, sizni tinglayapman.",
  en: "Sorry, I did not catch that. Please go ahead and say it again, I am listening.",
};

const GOODBYES: Record<VoiceLang, string> = {
  uz: "Student Food AI xizmatidan foydalanganingiz uchun rahmat. Xayr, salomat bo'ling!",
  en: "Thanks for calling Student Food AI. Goodbye!",
};

const SPEECH_HINTS: Record<VoiceLang, string> = {
  uz: "palov, osh, somsa, lagmon, pishiriq, halol, issiq, ovqat, porsiya, dollar, buyurtma, band qil, qabul, rahmat, xayr",
  en: "plov, samsa, lagman, bakery, halal, hot, portions, budget, order, book, accept, goodbye",
};

const GOODBYE_REGEX = /\b(xayr|rahmat xayr|tugadi|bye|goodbye|hang up|stop call)\b/i;

function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function parseRole(raw: unknown): VoiceRole {
  const s = String(raw ?? "restaurant");
  return s in GREETINGS.en ? (s as VoiceRole) : "restaurant";
}

function parseLang(raw: unknown, phoneHint?: unknown): VoiceLang {
  const s = String(raw ?? "").trim().toLowerCase();
  if (s === "uz") return "uz";
  if (s === "en") return "en";
  return String(phoneHint ?? "").trim().startsWith("+998") ? "uz" : "en";
}

function pruneAudioCache(now: number): void {
  for (const [key, entry] of twilioAudioCache.entries()) {
    if (now >= entry.expiresAt) {
      twilioAudioCache.delete(key);
    }
  }
  while (twilioAudioCache.size >= AUDIO_CACHE_MAX) {
    const oldestKey = twilioAudioCache.keys().next().value;
    if (!oldestKey) break;
    twilioAudioCache.delete(oldestKey);
  }
}

function storeCachedAudio(id: string, buf: Buffer, ttlMs: number): void {
  const now = Date.now();
  pruneAudioCache(now);
  twilioAudioCache.set(id, { buf, expiresAt: now + ttlMs });
}

function getCachedAudio(id: string): Buffer | null {
  const entry = twilioAudioCache.get(id);
  if (!entry) return null;
  if (Date.now() >= entry.expiresAt) {
    twilioAudioCache.delete(id);
    return null;
  }
  return entry.buf;
}

async function buildPromptTag(
  text: string,
  lang: VoiceLang,
  cacheKey?: string,
  ttlMs = AUDIO_DEFAULT_TTL_MS
): Promise<string> {
  if (cacheKey && getCachedAudio(cacheKey)) {
    const audioUrl = `${config.publicUrl}/twilio/audio/${cacheKey}.wav`;
    return `<Play>${escapeXml(audioUrl)}</Play>`;
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const tts = await Promise.race([
      synthesizeVoiceAudio(text, lang),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), TTS_WEBHOOK_TIMEOUT_MS);
      }),
    ]);

    if (tts?.audioBase64) {
      const id = cacheKey || crypto.randomBytes(8).toString("hex");
      const buf = Buffer.from(tts.audioBase64, "base64");
      if (buf.length > 0) {
        storeCachedAudio(id, buf, ttlMs);
        const audioUrl = `${config.publicUrl}/twilio/audio/${id}.wav`;
        return `<Play>${escapeXml(audioUrl)}</Play>`;
      }
    }
  } catch (err) {
    console.warn(
      `[Twilio Audio] TTS generation failed, falling back to Say: ${
        err instanceof Error ? err.message : String(err)
      }`
    );
  } finally {
    if (timer) clearTimeout(timer);
  }

  return `<Say voice="Polly.Joanna">${escapeXml(text)}</Say>`;
}

function buildGatherUrl(opts: {
  role: VoiceRole;
  lang: VoiceLang;
  retry: number;
  prev?: string;
}): string {
  const base = `${config.publicUrl}/twilio/gather-turn?role=${encodeURIComponent(
    opts.role
  )}&lang=${encodeURIComponent(opts.lang)}&retry=${encodeURIComponent(String(opts.retry))}`;
  return opts.prev ? `${base}&prev=${encodeURIComponent(opts.prev)}` : base;
}

function buildGatherTwiml(opts: {
  promptTag: string;
  lang: VoiceLang;
  actionUrl: string;
  redirectUrl: string;
}): string {
  const sttLang = opts.lang === "uz" ? "uz-UZ" : "en-US";
  const hints = escapeXml(SPEECH_HINTS[opts.lang]);
  return `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Gather input="speech" language="${sttLang}" timeout="8" speechTimeout="2" hints="${hints}" action="${escapeXml(
    opts.actionUrl
  )}" method="POST">
    ${opts.promptTag}
  </Gather>
  <Redirect method="POST">${escapeXml(opts.redirectUrl)}</Redirect>
</Response>`;
}

export async function sendDemoSms(
  to: string,
  body: string
): Promise<{ simulated: boolean; messageSid?: string }> {
  if (!config.twilio.isConfigured) {
    console.log(`[SMS Simulated -> ${to}] ${body}`);
    return { simulated: true };
  }
  const client = twilio(config.twilio.accountSid, config.twilio.authToken);
  const message = await client.messages.create({
    to,
    from: config.twilio.phoneNumber,
    body,
  });
  return { simulated: false, messageSid: message.sid };
}

export function createTwilioRouter(broadcastState: () => void): Router {
  const router = Router();

  /**
   * Temporary WAV media endpoint for Twilio <Play> (Gemini 3.8 HD TTS audio).
   * Intentionally unauthenticated and outside rate-limiters so Twilio can fetch promptly.
   */
  router.get("/twilio/audio/:id.wav", (req, res) => {
    const id = String(req.params.id ?? "").replace(/[^a-zA-Z0-9_-]/g, "");
    const buf = id ? getCachedAudio(id) : null;
    if (!buf) {
      res.status(404).json({ error: "Audio clip not found or expired" });
      return;
    }
    res
      .status(200)
      .setHeader("Content-Type", "audio/wav")
      .setHeader("Content-Length", String(buf.length))
      .setHeader("Cache-Control", "public, max-age=300")
      .send(buf);
  });

  /**
   * Unified Voice Webhook:
   * - Default (?mode=gather): Programmable Voice <Gather input="speech"> + Gemini 3.8 TTS WAV
   * - Full Access (?mode=relay): Twilio <ConversationRelay> WebSocket streaming
   */
  router.post("/twilio/voice", twilioSignatureMiddleware, async (req, res) => {
    const role = parseRole(req.query.role);
    const lang = parseLang(req.query.lang, req.body?.To ?? req.body?.From);
    const mode = String(req.query.mode ?? "gather");
    const greetingText = GREETINGS[lang][role];

    if (mode === "gather") {
      const promptTag = await buildPromptTag(
        greetingText,
        lang,
        `greet-${lang}-${role}`,
        AUDIO_STATIC_TTL_MS
      );
      const gatherTwiml = buildGatherTwiml({
        promptTag,
        lang,
        actionUrl: buildGatherUrl({ role, lang, retry: 0 }),
        redirectUrl: buildGatherUrl({ role, lang, retry: 1 }),
      });
      res.type("text/xml").send(gatherTwiml);
      return;
    }

    const wsTarget = escapeXml(
      `${config.wsUrl}/ws?role=${encodeURIComponent(role)}&lang=${encodeURIComponent(lang)}`
    );
    const relayTwiml = `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Connect>
    <ConversationRelay
      url="${wsTarget}"
      welcomeGreeting="${escapeXml(greetingText)}"
      transcriptionProvider="deepgram"
      ttsProvider="elevenlabs"
    />
  </Connect>
</Response>`;
    res.type("text/xml").send(relayTwiml);
  });

  /**
   * Multi-Turn Speech Handler (Twilio <Gather input="speech"> -> Gemini + Studio TTS WAV)
   */
  router.post("/twilio/gather-turn", twilioSignatureMiddleware, async (req, res) => {
    const role = parseRole(req.query.role);
    const lang = parseLang(req.query.lang, req.body?.To ?? req.body?.From);
    const previousInteractionId = req.query.prev ? String(req.query.prev) : undefined;
    const rawRetry = Number(req.query.retry ?? 0);
    const retry = Number.isFinite(rawRetry) ? Math.max(0, Math.floor(rawRetry)) : 0;
    const speech = String(req.body.SpeechResult ?? "").trim();
    const callerFrom = String(req.body.From ?? "Twilio Caller");

    if (!speech) {
      if (retry < 2) {
        const nextRetry = retry + 1;
        const repromptTag = await buildPromptTag(
          REPROMPTS[lang],
          lang,
          `reprompt-${lang}`,
          AUDIO_STATIC_TTL_MS
        );
        const twiml = buildGatherTwiml({
          promptTag: repromptTag,
          lang,
          actionUrl: buildGatherUrl({
            role,
            lang,
            retry: nextRetry,
            prev: previousInteractionId,
          }),
          redirectUrl: buildGatherUrl({
            role,
            lang,
            retry: nextRetry,
            prev: previousInteractionId,
          }),
        });
        res.type("text/xml").send(twiml);
        return;
      }

      const byeTag = await buildPromptTag(
        GOODBYES[lang],
        lang,
        `goodbye-${lang}`,
        AUDIO_STATIC_TTL_MS
      );
      res.type("text/xml").send(`<?xml version="1.0" encoding="UTF-8"?>
<Response>
  ${byeTag}
  <Hangup/>
</Response>`);
      return;
    }

    if (speech.length <= 36 && GOODBYE_REGEX.test(speech)) {
      const byeTag = await buildPromptTag(
        GOODBYES[lang],
        lang,
        `goodbye-${lang}`,
        AUDIO_STATIC_TTL_MS
      );
      store.addVoiceLog({
        role,
        direction: "inbound",
        callerLabel: `${callerFrom} (Gather/${lang.toUpperCase()})`,
        summary: "Caller ended call politely",
        transcript: [
          { speaker: "caller", text: speech },
          { speaker: "ai", text: GOODBYES[lang] },
        ],
      });
      broadcastState();
      res.type("text/xml").send(`<?xml version="1.0" encoding="UTF-8"?>
<Response>
  ${byeTag}
  <Hangup/>
</Response>`);
      return;
    }

    const result = await runVoiceTurn({
      role,
      lang,
      userPrompt: speech,
      previousInteractionId,
    });

    store.addVoiceLog({
      role,
      direction: "inbound",
      callerLabel: `${callerFrom} (Gather/${lang.toUpperCase()})`,
      summary: result.toolUsed ? `Executed ${result.toolUsed}` : `Live speech turn (${lang})`,
      toolCallName: result.toolUsed,
      transcript: [
        { speaker: "caller", text: speech },
        ...(result.toolUsed ? [{ speaker: "tool" as const, text: `Called ${result.toolUsed}()` }] : []),
        { speaker: "ai", text: result.replyText },
      ],
    });
    broadcastState();

    const replyTag = await buildPromptTag(result.replyText, lang);
    const twiml = buildGatherTwiml({
      promptTag: replyTag,
      lang,
      actionUrl: buildGatherUrl({
        role,
        lang,
        retry: 0,
        prev: result.interactionId,
      }),
      redirectUrl: buildGatherUrl({
        role,
        lang,
        retry: 1,
        prev: result.interactionId,
      }),
    });
    res.type("text/xml").send(twiml);
  });

  /**
   * Outbound Voice Call Trigger (Courier Dispatch, 15-min Late Check, 30s Missing-PIN Check)
   */
  router.post("/twilio/outbound", async (req, res) => {
    const to = String(req.body.to ?? "").trim();
    const role = parseRole(req.body.role);
    const lang = parseLang(req.body.lang, to);
    const mode = String(req.body.mode ?? "gather");
    if (!to) {
      res.status(400).json({ error: "Destination phone number 'to' is required" });
      return;
    }

    // Pre-warm greeting & reprompt WAV clips while the phone is ringing
    void buildPromptTag(GREETINGS[lang][role], lang, `greet-${lang}-${role}`, AUDIO_STATIC_TTL_MS);
    void buildPromptTag(REPROMPTS[lang], lang, `reprompt-${lang}`, AUDIO_STATIC_TTL_MS);

    if (!config.twilio.isConfigured) {
      const simulated = store.addVoiceLog({
        role,
        direction: "outbound",
        callerLabel: to,
        summary: "Simulated outbound Twilio call (configure TWILIO_* env vars for live PSTN)",
        transcript: [
          { speaker: "ai", text: `Dialing ${to} with role=${role} lang=${lang} (mode=${mode})...` },
        ],
      });
      broadcastState();
      res.json({ simulated: true, log: simulated });
      return;
    }

    try {
      const client = twilio(config.twilio.accountSid, config.twilio.authToken);
      const call = await client.calls.create({
        to,
        from: config.twilio.phoneNumber,
        url: `${config.publicUrl}/twilio/voice?role=${encodeURIComponent(
          role
        )}&mode=${encodeURIComponent(mode)}&lang=${encodeURIComponent(lang)}`,
      });
      console.log(
        `[Twilio] outbound initiated to=${to} role=${role} lang=${lang} mode=${mode} sid=${call.sid}`
      );
      store.addVoiceLog({
        role,
        direction: "outbound",
        callerLabel: to,
        summary: `Outbound Twilio call queued (${lang.toUpperCase()}, SID: ${call.sid})`,
        transcript: [
          {
            speaker: "tool",
            text: `client.calls.create(to=${to}, role=${role}, lang=${lang}, mode=${mode}) -> ${call.sid}`,
          },
        ],
      });
      broadcastState();
      res.json({ simulated: false, callSid: call.sid });
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Twilio outbound call failed";
      console.error(`[Twilio] outbound failed to=${to} role=${role} lang=${lang}: ${msg}`);
      res.status(500).json({ error: msg });
    }
  });

  /**
   * SMS Delivery PIN & Pickup QR Sender
   */
  router.post("/twilio/sms", async (req, res) => {
    const to = String(req.body.to ?? "").trim();
    const body = String(req.body.body ?? "").trim();
    if (!to || !body) {
      res.status(400).json({ error: "Both 'to' and 'body' are required" });
      return;
    }
    try {
      const out = await sendDemoSms(to, body);
      console.log(`[Twilio] sms ${out.simulated ? "simulated" : "sent"} to=${to} sid=${out.messageSid ?? "none"}`);
      store.addVoiceLog({
        role: "student",
        direction: "outbound",
        callerLabel: to,
        summary: out.simulated
          ? "Simulated SMS PIN notification"
          : `Twilio SMS sent (SID: ${out.messageSid ?? "ok"})`,
        transcript: [{ speaker: "ai", text: body }],
      });
      broadcastState();
      res.json(out);
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Twilio SMS failed";
      console.error(`[Twilio] sms failed to=${to}: ${msg}`);
      res.status(500).json({ error: msg });
    }
  });

  return router;
}
