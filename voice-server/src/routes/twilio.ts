import { Router } from "express";
import twilio from "twilio";
import { config } from "../config.js";
import { store } from "../store.js";
import { VoiceRole } from "../geminiTools.js";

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

export function createTwilioRouter(broadcastState: () => void): Router {
  const router = Router();

  router.post("/twilio/voice", (req, res) => {
    const rawRole = String(req.query.role ?? "restaurant");
    const role: VoiceRole = rawRole in GREETINGS ? (rawRole as VoiceRole) : "restaurant";

    const twiml = `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Connect>
    <ConversationRelay
      url="${config.wsUrl}/ws?role=${encodeURIComponent(role)}"
      welcomeGreeting="${GREETINGS[role]}"
      transcriptionProvider="deepgram"
      ttsProvider="elevenlabs"
    />
  </Connect>
</Response>`;

    res.type("text/xml").send(twiml);
  });

  router.post("/twilio/outbound", async (req, res) => {
    const to = String(req.body.to ?? "").trim();
    const role = (req.body.role as VoiceRole) ?? "courier";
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
        transcript: [
          { speaker: "ai", text: `Dialing ${to} with role=${role} via Twilio ConversationRelay...` },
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
        url: `${config.publicUrl}/twilio/voice?role=${encodeURIComponent(role)}`,
      });
      res.json({ simulated: false, callSid: call.sid });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : "Twilio outbound call failed" });
    }
  });

  return router;
}
