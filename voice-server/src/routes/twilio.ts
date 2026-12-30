import crypto from "node:crypto";
import { Router } from "express";
import twilio from "twilio";
import { config, isProductionEnv } from "../config.js";
import { isPgConfigured } from "../db/pool.js";
import { pgRepo } from "../db/repository.js";
import { store } from "../store.js";
import {
  runVoiceTurn,
  synthesizeVoiceAudio,
  transcribeAudioBuffer,
  VoiceLang,
  VoiceRole,
} from "../geminiTools.js";
import {
  requireAdminAuth,
  signVoiceWsToken,
  twilioSignatureMiddleware,
} from "../middleware/security.js";

const E164_PHONE_REGEX = /^\+[1-9]\d{7,15}$/;
const MAX_SMS_BODY_LEN = 320;

async function saveVoiceLog(entry: {
  role: VoiceRole;
  direction: "inbound" | "outbound" | "browser_sandbox";
  callerLabel: string;
  summary: string;
  toolCallName?: string;
  transcript: Array<{ speaker: "caller" | "ai" | "tool"; text: string }>;
}) {
  if (isPgConfigured()) {
    return pgRepo.addVoiceLog(entry);
  }
  if (isProductionEnv()) {
    return null;
  }
  return store.addVoiceLog(entry);
}

const AUDIO_CACHE_MAX = 80;
const AUDIO_DEFAULT_TTL_MS = 15 * 60_000;
const AUDIO_STATIC_TTL_MS = 60 * 60_000;
const TTS_WEBHOOK_TIMEOUT_MS = 5500;
const TTS_PREWARM_TIMEOUT_MS = 10_000;
const RECORD_JOB_TTL_MS = 5 * 60_000;
const RECORD_JOB_MAX = 100;

interface RecordJobResult {
  promptTag?: string;
  interactionId?: string;
  replyLang: VoiceLang;
  empty?: boolean;
  hangup?: boolean;
}

interface RecordJob {
  createdAt: number;
  promise: Promise<RecordJobResult>;
  result?: RecordJobResult;
}

const twilioAudioCache = new Map<string, { buf: Buffer; expiresAt: number }>();
const recordJobs = new Map<string, RecordJob>();

const GREETINGS: Record<VoiceLang, Record<VoiceRole, string>> = {
  uz: {
    restaurant:
      "Assalomu alaykum! Qaysi taomdan nechta porsiya qoldi? Signaldan keyin gapiring.",
    student:
      "Assalomu alaykum! Qancha budjetga qanday issiq ovqat kerak? Signaldan keyin gapiring.",
    courier:
      "Salom kuryer! Yangi yetkazib berish tayyor, qabul qilasizmi? Signaldan keyin gapiring.",
    safety_check:
      "Assalomu alaykum! Buyurtmangiz bilan hammasi joyidami? Signaldan keyin gapiring.",
  },
  en: {
    restaurant:
      "Welcome to Student Food AI! What surplus food is left tonight? Speak after the beep.",
    student:
      "Hi! What budget and meal are you looking for near campus? Speak after the beep.",
    courier:
      "Hey Campus Runner! Ready for a dorm delivery on your way? Speak after the beep.",
    safety_check:
      "Hi, Student Food AI safety check. Is your delivery okay? Speak after the beep.",
  },
};

const THINKING_PROMPTS: Record<VoiceLang, string> = {
  uz: "Bir soniya, tekshirayapman.",
  en: "One moment, checking for you.",
};

const REPROMPTS: Record<VoiceLang, string> = {
  uz: "Eshitilmadi, qaytadan ayting.",
  en: "Sorry, please say that again.",
};

const GOODBYES: Record<VoiceLang, string> = {
  uz: "Rahmat, xayr!",
  en: "Thank you, goodbye!",
};

const SPEECH_HINTS: Record<VoiceLang, string> = {
  uz: "palov, osh, somsa, lagmon, pishiriq, halol, issiq, ovqat, porsiya, dollar, buyurtma, band qil, qabul, rahmat, xayr",
  en: "plov, samsa, lagman, bakery, halal, hot, portions, budget, order, book, accept, goodbye",
};

const GOODBYE_REGEX = /\b(xayr|rahmat xayr|tugadi|bye|goodbye|hang up|stop call)\b/i;

function detectSpokenLang(transcript: string, fallback: VoiceLang): VoiceLang {
  if (
    /\b(assalom|salom|ovqat|palov|osh|somsa|lag['‘’]?mon|pishiriq|halol|issiq|qancha|qanday|porsiya|buyurtma|band|rahmat|xayr|bor|yo['‘’]?q|kerak|kuryer|yotoqxona|o['‘’]?zbek)\b/i.test(
      transcript
    ) ||
    /[oO]['‘’]|[gG]['‘’]|ʻ/.test(transcript)
  ) {
    return "uz";
  }
  if (
    /\b(hello|hi|what|how|much|many|language|speak|portions|plov|samsa|budget|order|halal|hot|meal|food|thanks|bye)\b/i.test(
      transcript
    )
  ) {
    return "en";
  }
  return fallback;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function pruneRecordJobs(now: number): void {
  for (const [key, job] of recordJobs.entries()) {
    if (now - job.createdAt >= RECORD_JOB_TTL_MS) {
      recordJobs.delete(key);
    }
  }
  while (recordJobs.size >= RECORD_JOB_MAX) {
    const oldestKey = recordJobs.keys().next().value;
    if (!oldestKey) break;
    recordJobs.delete(oldestKey);
  }
}

async function fetchTwilioRecordingWav(recordingUrl: string): Promise<Buffer | null> {
  const trimmed = recordingUrl.trim();
  if (!trimmed.startsWith("https://api.twilio.com/")) {
    console.warn(`[Twilio Record] Blocked unexpected RecordingUrl host: ${trimmed}`);
    return null;
  }
  const wavUrl = `${trimmed.replace(/\.(mp3|wav)$/i, "")}.wav`;
  const authHeader = `Basic ${Buffer.from(
    `${config.twilio.accountSid}:${config.twilio.authToken}`
  ).toString("base64")}`;

  for (let attempt = 1; attempt <= 6; attempt += 1) {
    try {
      const resp = await fetch(wavUrl, {
        method: "GET",
        headers: { Authorization: authHeader },
      });
      if (resp.ok) {
        const arr = await resp.arrayBuffer();
        const buf = Buffer.from(arr);
        if (buf.length > 500) {
          console.log(`[Twilio Record] downloaded wav attempt=${attempt} bytes=${buf.length}`);
          return buf;
        }
      } else {
        console.warn(`[Twilio Record] attempt=${attempt} HTTP ${resp.status} for ${wavUrl}`);
      }
    } catch (err) {
      console.warn(
        `[Twilio Record] attempt=${attempt} fetch error: ${
          err instanceof Error ? err.message : String(err)
        }`
      );
    }
    if (attempt < 6) {
      await sleep(400);
    }
  }
  return null;
}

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

function buildFallbackSay(text: string, lang: VoiceLang): string {
  const safe = escapeXml(text);
  if (lang === "uz") {
    return `<Say language="tr-TR" voice="Polly.Filiz">${safe}</Say>`;
  }
  return `<Say language="en-US" voice="Polly.Joanna">${safe}</Say>`;
}

async function buildPromptTag(
  text: string,
  lang: VoiceLang,
  cacheKey?: string,
  ttlMs = AUDIO_DEFAULT_TTL_MS,
  timeoutMs = TTS_WEBHOOK_TIMEOUT_MS
): Promise<string> {
  if (cacheKey && getCachedAudio(cacheKey)) {
    const audioUrl = `${config.publicUrl}/twilio/audio/${cacheKey}.wav`;
    return `<Play>${escapeXml(audioUrl)}</Play>`;
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const tts = await Promise.race([
      synthesizeVoiceAudio(text, lang, timeoutMs),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), timeoutMs);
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

  return buildFallbackSay(text, lang);
}

function buildRecordUrl(opts: {
  role: VoiceRole;
  lang: VoiceLang;
  retry: number;
  prev?: string;
}): string {
  const base = `${config.publicUrl}/twilio/record-turn?role=${encodeURIComponent(
    opts.role
  )}&lang=${encodeURIComponent(opts.lang)}&retry=${encodeURIComponent(String(opts.retry))}`;
  return opts.prev ? `${base}&prev=${encodeURIComponent(opts.prev)}` : base;
}

function buildPollUrl(opts: {
  jobId: string;
  role: VoiceRole;
  lang: VoiceLang;
  retry: number;
  poll: number;
  prev?: string;
}): string {
  const base = `${config.publicUrl}/twilio/record-poll?job=${encodeURIComponent(
    opts.jobId
  )}&role=${encodeURIComponent(opts.role)}&lang=${encodeURIComponent(
    opts.lang
  )}&retry=${encodeURIComponent(String(opts.retry))}&poll=${encodeURIComponent(String(opts.poll))}`;
  return opts.prev ? `${base}&prev=${encodeURIComponent(opts.prev)}` : base;
}

function buildRecordTwiml(opts: {
  promptTag: string;
  role: VoiceRole;
  lang: VoiceLang;
  retry: number;
  prev?: string;
}): string {
  const actionUrl = buildRecordUrl({
    role: opts.role,
    lang: opts.lang,
    retry: opts.retry,
    prev: opts.prev,
  });
  const redirectUrl = buildRecordUrl({
    role: opts.role,
    lang: opts.lang,
    retry: opts.retry + 1,
    prev: opts.prev,
  });
  return `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  ${opts.promptTag}
  <Record action="${escapeXml(
    actionUrl
  )}" method="POST" timeout="3" maxLength="15" playBeep="true" trim="trim-silence" finishOnKey="#" />
  <Redirect method="POST">${escapeXml(redirectUrl)}</Redirect>
</Response>`;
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
   * - Default (?mode=record): Twilio <Record> + Gemini Native Audio STT (Uzbek/English/Russian!) + HD TTS WAV
   * - Fallback (?mode=gather): Programmable Voice <Gather input="speech"> + Gemini 3.8 TTS WAV
   * - Full Access (?mode=relay): Twilio <ConversationRelay> WebSocket streaming
   */
  router.post("/twilio/voice", twilioSignatureMiddleware, async (req, res) => {
    const role = parseRole(req.query.role);
    const lang = parseLang(req.query.lang, req.body?.To ?? req.body?.From);
    const mode = String(req.query.mode ?? "record");
    const greetingText = GREETINGS[lang][role];

    if (mode === "record") {
      const promptTag = await buildPromptTag(
        greetingText,
        lang,
        `greet-${lang}-${role}`,
        AUDIO_STATIC_TTL_MS
      );
      res
        .type("text/xml")
        .send(buildRecordTwiml({ promptTag, role, lang, retry: 0 }));
      return;
    }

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

    const wsToken = signVoiceWsToken(role, lang);
    const wsTarget = escapeXml(
      `${config.wsUrl}/ws?token=${encodeURIComponent(wsToken)}`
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
   * Twilio <Record> Handler -> Kicks off Async Gemini Native STT + Agent + TTS job
   * and immediately plays a short Thinking Bridge prompt so Twilio never times out.
   */
  router.post("/twilio/record-turn", twilioSignatureMiddleware, async (req, res) => {
    const role = parseRole(req.query.role);
    const lang = parseLang(req.query.lang, req.body?.To ?? req.body?.From);
    const previousInteractionId = req.query.prev ? String(req.query.prev) : undefined;
    const rawRetry = Number(req.query.retry ?? 0);
    const retry = Number.isFinite(rawRetry) ? Math.max(0, Math.floor(rawRetry)) : 0;
    const callerFrom = String(req.body.From ?? "Twilio Caller");
    const recordingUrl = String(req.body.RecordingUrl ?? "").trim();
    const recordingDuration = Number(req.body.RecordingDuration ?? 0);

    if (!recordingUrl || (Number.isFinite(recordingDuration) && recordingDuration <= 0)) {
      if (retry < 2) {
        const repromptTag = await buildPromptTag(
          REPROMPTS[lang],
          lang,
          `reprompt-${lang}`,
          AUDIO_STATIC_TTL_MS
        );
        res.type("text/xml").send(
          buildRecordTwiml({
            promptTag: repromptTag,
            role,
            lang,
            retry: retry + 1,
            prev: previousInteractionId,
          })
        );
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

    const jobId = crypto.randomBytes(6).toString("hex");
    pruneRecordJobs(Date.now());

    const job: RecordJob = {
      createdAt: Date.now(),
      promise: (async (): Promise<RecordJobResult> => {
        try {
          const wavBuf = await fetchTwilioRecordingWav(recordingUrl);
          if (!wavBuf) {
            return { empty: true, replyLang: lang };
          }
          const stt = await transcribeAudioBuffer(wavBuf, "audio/wav", lang);
          const speech = stt?.text.trim() ?? "";
          if (!speech) {
            return { empty: true, replyLang: lang };
          }

          const replyLang = detectSpokenLang(speech, lang);

          if (speech.length <= 36 && GOODBYE_REGEX.test(speech)) {
            const byeTag = await buildPromptTag(
              GOODBYES[replyLang],
              replyLang,
              `goodbye-${replyLang}`,
              AUDIO_STATIC_TTL_MS,
              9500
            );
            await saveVoiceLog({
              role,
              direction: "inbound",
              callerLabel: `${callerFrom} (Record/${replyLang.toUpperCase()})`,
              summary: "Caller ended call politely",
              transcript: [
                { speaker: "caller", text: speech },
                { speaker: "ai", text: GOODBYES[replyLang] },
              ],
            });
            broadcastState();
            return { hangup: true, promptTag: byeTag, replyLang };
          }

          const result = await runVoiceTurn({
            role,
            lang: replyLang,
            userPrompt: speech,
            previousInteractionId,
            allowMutations: !isPgConfigured(),
          });

          await saveVoiceLog({
            role,
            direction: "inbound",
            callerLabel: `${callerFrom} (Record/${replyLang.toUpperCase()})`,
            summary: result.toolUsed
              ? `Executed ${result.toolUsed}`
              : `Live voice turn (${stt?.model ?? "stt"}, ${replyLang})`,
            toolCallName: result.toolUsed,
            transcript: [
              { speaker: "caller", text: speech },
              ...(result.toolUsed
                ? [{ speaker: "tool" as const, text: `Called ${result.toolUsed}()` }]
                : []),
              { speaker: "ai", text: result.replyText },
            ],
          });
          broadcastState();

          const replyTag = await buildPromptTag(
            result.replyText,
            replyLang,
            undefined,
            AUDIO_DEFAULT_TTL_MS,
            9500
          );
          return {
            promptTag: replyTag,
            interactionId: result.interactionId,
            replyLang,
          };
        } catch (err) {
          console.error(
            `[Twilio Record] job=${jobId} failed:`,
            err instanceof Error ? err.message : String(err)
          );
          return { empty: true, replyLang: lang };
        }
      })(),
    };
    job.promise = job.promise.then((resData) => {
      job.result = resData;
      return resData;
    });
    recordJobs.set(jobId, job);

    const thinkingTag = getCachedAudio(`thinking-${lang}`)
      ? `<Play>${escapeXml(`${config.publicUrl}/twilio/audio/thinking-${lang}.wav`)}</Play>`
      : buildFallbackSay(THINKING_PROMPTS[lang], lang);
    const pollUrl = buildPollUrl({
      jobId,
      role,
      lang,
      retry,
      poll: 0,
      prev: previousInteractionId,
    });
    res.type("text/xml").send(`<?xml version="1.0" encoding="UTF-8"?>
<Response>
  ${thinkingTag}
  <Redirect method="POST">${escapeXml(pollUrl)}</Redirect>
</Response>`);
  });

  /**
   * Poll handler for async <Record> processing job
   */
  router.post("/twilio/record-poll", twilioSignatureMiddleware, async (req, res) => {
    const jobId = String(req.query.job ?? "");
    const role = parseRole(req.query.role);
    const lang = parseLang(req.query.lang, req.body?.To ?? req.body?.From);
    const previousInteractionId = req.query.prev ? String(req.query.prev) : undefined;
    const rawRetry = Number(req.query.retry ?? 0);
    const retry = Number.isFinite(rawRetry) ? Math.max(0, Math.floor(rawRetry)) : 0;
    const rawPoll = Number(req.query.poll ?? 0);
    const poll = Number.isFinite(rawPoll) ? Math.max(0, Math.floor(rawPoll)) : 0;

    const job = recordJobs.get(jobId);
    if (!job) {
      const repromptTag = await buildPromptTag(
        REPROMPTS[lang],
        lang,
        `reprompt-${lang}`,
        AUDIO_STATIC_TTL_MS
      );
      res.type("text/xml").send(
        buildRecordTwiml({
          promptTag: repromptTag,
          role,
          lang,
          retry: retry + 1,
          prev: previousInteractionId,
        })
      );
      return;
    }

    if (!job.result) {
      await Promise.race([job.promise, sleep(9000)]);
    }

    if (!job.result) {
      if (poll < 2) {
        const nextPollUrl = buildPollUrl({
          jobId,
          role,
          lang,
          retry,
          poll: poll + 1,
          prev: previousInteractionId,
        });
        res.type("text/xml").send(`<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Pause length="2"/>
  <Redirect method="POST">${escapeXml(nextPollUrl)}</Redirect>
</Response>`);
        return;
      }
      const repromptTag = await buildPromptTag(
        REPROMPTS[lang],
        lang,
        `reprompt-${lang}`,
        AUDIO_STATIC_TTL_MS
      );
      res.type("text/xml").send(
        buildRecordTwiml({
          promptTag: repromptTag,
          role,
          lang,
          retry: retry + 1,
          prev: previousInteractionId,
        })
      );
      return;
    }

    const done = job.result;
    recordJobs.delete(jobId);

    if (done.hangup && done.promptTag) {
      res.type("text/xml").send(`<?xml version="1.0" encoding="UTF-8"?>
<Response>
  ${done.promptTag}
  <Hangup/>
</Response>`);
      return;
    }

    if (done.empty || !done.promptTag) {
      if (retry < 2) {
        const repromptTag = await buildPromptTag(
          REPROMPTS[done.replyLang],
          done.replyLang,
          `reprompt-${done.replyLang}`,
          AUDIO_STATIC_TTL_MS
        );
        res.type("text/xml").send(
          buildRecordTwiml({
            promptTag: repromptTag,
            role,
            lang: done.replyLang,
            retry: retry + 1,
            prev: previousInteractionId,
          })
        );
        return;
      }

      const byeTag = await buildPromptTag(
        GOODBYES[done.replyLang],
        done.replyLang,
        `goodbye-${done.replyLang}`,
        AUDIO_STATIC_TTL_MS
      );
      res.type("text/xml").send(`<?xml version="1.0" encoding="UTF-8"?>
<Response>
  ${byeTag}
  <Hangup/>
</Response>`);
      return;
    }

    res.type("text/xml").send(
      buildRecordTwiml({
        promptTag: done.promptTag,
        role,
        lang: done.replyLang,
        retry: 0,
        prev: done.interactionId,
      })
    );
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
      await saveVoiceLog({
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
      allowMutations: !isPgConfigured(),
    });

    await saveVoiceLog({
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
   * Outbound Voice Call Trigger (Admin-only to prevent PSTN pumping fraud)
   */
  router.post("/twilio/outbound", requireAdminAuth, async (req, res) => {
    const to = String(req.body.to ?? "").trim();
    const role = parseRole(req.body.role);
    const lang = parseLang(req.body.lang, to);
    const mode = String(req.body.mode ?? "record");
    if (!to || !E164_PHONE_REGEX.test(to)) {
      res.status(400).json({ error: "Destination phone number 'to' must be valid E.164 format (e.g. +998901234567)" });
      return;
    }

    // Pre-warm only the greeting clip to avoid burning Gemini Free-Tier TTS RPM while ringing
    void buildPromptTag(
      GREETINGS[lang][role],
      lang,
      `greet-${lang}-${role}`,
      AUDIO_STATIC_TTL_MS,
      TTS_PREWARM_TIMEOUT_MS
    );

    if (!config.twilio.isConfigured) {
      const simulated = await saveVoiceLog({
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
      await saveVoiceLog({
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
   * SMS Delivery PIN & Pickup QR Sender (Admin-only to prevent SMS pumping fraud)
   */
  router.post("/twilio/sms", requireAdminAuth, async (req, res) => {
    const to = String(req.body.to ?? "").trim();
    const body = String(req.body.body ?? "").trim();
    if (!to || !E164_PHONE_REGEX.test(to)) {
      res.status(400).json({ error: "Destination phone number 'to' must be valid E.164 format (e.g. +998901234567)" });
      return;
    }
    if (!body || body.length > MAX_SMS_BODY_LEN) {
      res.status(400).json({ error: `'body' is required and must be at most ${MAX_SMS_BODY_LEN} characters` });
      return;
    }
    try {
      const out = await sendDemoSms(to, body);
      console.log(`[Twilio] sms ${out.simulated ? "simulated" : "sent"} to=${to} sid=${out.messageSid ?? "none"}`);
      await saveVoiceLog({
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
