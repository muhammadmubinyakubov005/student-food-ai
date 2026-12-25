import "dotenv/config";
import http from "node:http";
import express from "express";
import cors from "cors";
import { WebSocketServer, WebSocket } from "ws";
import { config } from "./config.js";
import { store } from "./store.js";
import { runVoiceTurn, VoiceRole } from "./geminiTools.js";
import { createApiRouter } from "./routes/api.js";
import { createTwilioRouter } from "./routes/twilio.js";
import { createPaymentsRouter } from "./routes/payments.js";
import { createRateLimiter, securityHeaders } from "./middleware/security.js";

const app = express();
app.set("trust proxy", 1);
app.use(securityHeaders);
app.use(cors());
app.use(express.json({ limit: "4mb" }));
app.use(express.urlencoded({ extended: true }));
app.use("/api", createRateLimiter({ windowMs: 60_000, max: 120, keyPrefix: "api" }));
app.use(
  ["/twilio/outbound", "/twilio/sms"],
  createRateLimiter({ windowMs: 60_000, max: 20, keyPrefix: "twilio-out" })
);

const server = http.createServer(app);
const wss = new WebSocketServer({ noServer: true });
const dashboardClients = new Set<WebSocket>();

function broadcastState(): void {
  const payload = JSON.stringify({ type: "state_update", data: store.getSnapshot() });
  for (const client of dashboardClients) {
    if (client.readyState === WebSocket.OPEN) {
      client.send(payload);
    }
  }
}

app.use(createApiRouter(broadcastState));
app.use(createPaymentsRouter(broadcastState));
app.use(createTwilioRouter(broadcastState));

server.on("upgrade", (request, socket, head) => {
  const url = new URL(request.url ?? "/", `http://localhost:${config.port}`);
  if (url.pathname === "/ws" || url.pathname === "/ws/dashboard") {
    wss.handleUpgrade(request, socket, head, (ws) => {
      wss.emit("connection", ws, request);
    });
  } else {
    socket.destroy();
  }
});

wss.on("connection", (ws, request) => {
  const url = new URL(request.url ?? "/", `http://localhost:${config.port}`);

  if (url.pathname === "/ws/dashboard") {
    dashboardClients.add(ws);
    ws.send(JSON.stringify({ type: "state_update", data: store.getSnapshot() }));
    ws.on("close", () => dashboardClients.delete(ws));
    return;
  }

  const role = (url.searchParams.get("role") as VoiceRole) || "restaurant";
  let lastInteractionId: string | undefined;
  let callerLabel = "Twilio Caller";
  const transcript: Array<{ speaker: "caller" | "ai" | "tool"; text: string }> = [];

  ws.on("message", async (raw) => {
    try {
      const msg = JSON.parse(raw.toString()) as {
        type: string;
        from?: string;
        voicePrompt?: string;
      };

      if (msg.type === "setup") {
        callerLabel = msg.from ?? callerLabel;
        console.log(`[ConversationRelay] Setup role=${role} from=${callerLabel}`);
        return;
      }

      if (msg.type === "prompt" && msg.voicePrompt) {
        transcript.push({ speaker: "caller", text: msg.voicePrompt });
        const result = await runVoiceTurn({
          role,
          userPrompt: msg.voicePrompt,
          previousInteractionId: lastInteractionId,
        });
        lastInteractionId = result.interactionId;
        if (result.toolUsed) {
          transcript.push({ speaker: "tool", text: `Called ${result.toolUsed}()` });
        }
        transcript.push({ speaker: "ai", text: result.replyText });

        ws.send(JSON.stringify({ type: "text", token: result.replyText, last: true }));
        broadcastState();
      }
    } catch (err) {
      console.error("[WS Error]", err);
    }
  });

  ws.on("close", () => {
    if (transcript.length > 0) {
      store.addVoiceLog({
        role,
        direction: "inbound",
        callerLabel,
        summary: `Live Twilio call (${transcript.length} turns)`,
        transcript,
      });
      broadcastState();
    }
  });
});

server.listen(config.port, () => {
  console.log(`Student Food AI Voice Server running on http://localhost:${config.port}`);
  console.log(`Twilio ConversationRelay TwiML webhook: POST ${config.publicUrl}/twilio/voice`);
  console.log(`WebSocket URL: ${config.wsUrl}/ws`);
});
