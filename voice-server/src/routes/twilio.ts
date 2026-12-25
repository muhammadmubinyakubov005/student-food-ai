import { Router } from "express";
import twilio from "twilio";
import { config } from "../config.js";
import { store } from "../store.js";
import { runVoiceTurn, VoiceRole } from "../geminiTools.js";
import { twilioSignatureMiddleware } from "../middleware/security.js";

const GREETINGS: Record<VoiceRole, string> = {
  restaurant:
    "Welcome to Student Food AI! Tell me what fresh surplus food is left tonight, how many portions, and when you close.",
  student:
    "Hi! I am your Student Food AI concierge. Tell me your budget and what kind of evening meal you want near campus.",
  courier:
    "Hey Campus Runner! We have a dorm delivery batch ready on your walk home. Would you like to hear the details?",
  safety_check:
    "Hi, this is the Student Food AI automated safety check. Is everything okay with your active campus delivery?",
};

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
  return s in GREETINGS ? (s as VoiceRole) : "restaurant";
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
   * Unified Voice Webhook:
   * - Default (Full Access / $25 Promo Code): Twilio <ConversationRelay> WebSocket streaming
   * - Limited Trial (?mode=gather): Programmable Voice <Gather input="speech"> (works at $0 today!)
   */
  router.post("/twilio/voice", twilioSignatureMiddleware, (req, res) => {
    const role = parseRole(req.query.role);
    const mode = String(req.query.mode ?? "relay");
    const greeting = escapeXml(GREETINGS[role]);

    if (mode === "gather") {
      const actionUrl = escapeXml(
        `${config.publicUrl}/twilio/gather-turn?role=${encodeURIComponent(role)}`
      );
      const gatherTwiml = `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Gather input="speech" speechTimeout="auto" action="${actionUrl}" method="POST">
    <Say voice="Polly.Joanna">${greeting}</Say>
  </Gather>
  <Say voice="Polly.Joanna">I did not hear anything. Thanks for calling Student Food AI. Goodbye!</Say>
</Response>`;
      res.type("text/xml").send(gatherTwiml);
      return;
    }

    const wsTarget = escapeXml(`${config.wsUrl}/ws?role=${encodeURIComponent(role)}`);
    const relayTwiml = `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Connect>
    <ConversationRelay
      url="${wsTarget}"
      welcomeGreeting="${greeting}"
      transcriptionProvider="deepgram"
      ttsProvider="elevenlabs"
    />
  </Connect>
</Response>`;
    res.type("text/xml").send(relayTwiml);
  });

  /**
   * Limited Trial Multi-Turn Speech Handler (Twilio <Gather input="speech"> -> Gemini Helium)
   */
  router.post("/twilio/gather-turn", twilioSignatureMiddleware, async (req, res) => {
    const role = parseRole(req.query.role);
    const previousInteractionId = req.query.prev ? String(req.query.prev) : undefined;
    const speech = String(req.body.SpeechResult ?? "").trim();
    const callerFrom = String(req.body.From ?? "Twilio Trial Caller");

    if (!speech) {
      res.type("text/xml").send(`<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Say voice="Polly.Joanna">I did not catch that. Thanks for calling Student Food AI. Goodbye!</Say>
</Response>`);
      return;
    }

    const result = await runVoiceTurn({
      role,
      userPrompt: speech,
      previousInteractionId,
    });

    store.addVoiceLog({
      role,
      direction: "inbound",
      callerLabel: `${callerFrom} (Gather)`,
      summary: result.toolUsed ? `Executed ${result.toolUsed}` : "Limited Trial speech turn",
      toolCallName: result.toolUsed,
      transcript: [
        { speaker: "caller", text: speech },
        ...(result.toolUsed ? [{ speaker: "tool" as const, text: `Called ${result.toolUsed}()` }] : []),
        { speaker: "ai", text: result.replyText },
      ],
    });
    broadcastState();

    const nextAction = escapeXml(
      `${config.publicUrl}/twilio/gather-turn?role=${encodeURIComponent(role)}${
        result.interactionId ? `&prev=${encodeURIComponent(result.interactionId)}` : ""
      }`
    );
    const replySafe = escapeXml(result.replyText);

    const twiml = `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Gather input="speech" speechTimeout="auto" action="${nextAction}" method="POST">
    <Say voice="Polly.Joanna">${replySafe}</Say>
  </Gather>
  <Say voice="Polly.Joanna">Thanks for calling Student Food AI. Goodbye!</Say>
</Response>`;
    res.type("text/xml").send(twiml);
  });

  /**
   * Outbound Voice Call Trigger (Courier Dispatch, 15-min Late Check, 30s Missing-PIN Check)
   */
  router.post("/twilio/outbound", async (req, res) => {
    const to = String(req.body.to ?? "").trim();
    const role = parseRole(req.body.role);
    const mode = String(req.body.mode ?? "gather");
    if (!to) {
      res.status(400).json({ error: "Destination phone number 'to' is required" });
      return;
    }

    if (!config.twilio.isConfigured) {
      const simulated = store.addVoiceLog({
        role,
        direction: "outbound",
        callerLabel: to,
        summary: "Simulated outbound Twilio call (configure TWILIO_* env vars for live PSTN)",
        transcript: [{ speaker: "ai", text: `Dialing ${to} with role=${role} (mode=${mode})...` }],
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
        url: `${config.publicUrl}/twilio/voice?role=${encodeURIComponent(role)}&mode=${encodeURIComponent(mode)}`,
      });
      console.log(`[Twilio] outbound initiated to=${to} role=${role} mode=${mode} sid=${call.sid}`);
      store.addVoiceLog({
        role,
        direction: "outbound",
        callerLabel: to,
        summary: `Outbound Twilio call queued (SID: ${call.sid})`,
        transcript: [
          {
            speaker: "tool",
            text: `client.calls.create(to=${to}, role=${role}, mode=${mode}) -> ${call.sid}`,
          },
        ],
      });
      broadcastState();
      res.json({ simulated: false, callSid: call.sid });
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Twilio outbound call failed";
      console.error(`[Twilio] outbound failed to=${to} role=${role}: ${msg}`);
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
