import http from "node:http";
import express from "express";
import cors from "cors";
import { WebSocketServer, WebSocket } from "ws";
import { assertProductionSecurityConfig, config, getCorsOrigins } from "./config.js";
import { store } from "./store.js";
import { assertProductionDatabaseConfigured, isPgConfigured } from "./db/pool.js";
import { pgRepo } from "./db/repository.js";
import { runVoiceTurn } from "./geminiTools.js";
import { createApiRouter, WsTicketRateLimitConfig } from "./routes/api.js";
import { createTwilioRouter } from "./routes/twilio.js";
import { createPaymentsRouter } from "./routes/payments.js";
import {
  AuthActor,
  consumeDashboardWsTicket,
  createRateLimiter,
  extractBearerToken,
  resolveActorFromToken,
  securityHeaders,
  setTokenVerifierForTest,
  TokenVerifier,
  verifyVoiceWsToken,
} from "./middleware/security.js";

export interface CreateAppOptions {
  tokenVerifier?: TokenVerifier;
  disableRateLimit?: boolean;
  trustProxy?: boolean | number | string;
  wsTicketRateLimit?: WsTicketRateLimitConfig;
}

export function createApp(options?: CreateAppOptions) {
  assertProductionDatabaseConfigured();
  assertProductionSecurityConfig();

  if (options?.tokenVerifier) {
    setTokenVerifierForTest(options.tokenVerifier);
  }

  const app = express();
  app.set("trust proxy", options?.trustProxy !== undefined ? options.trustProxy : 1);
  app.use(securityHeaders);
  app.use(
    cors({
      origin(origin, callback) {
        if (!origin) {
          callback(null, true);
          return;
        }
        const normalized = origin.trim().replace(/\/$/, "");
        if (getCorsOrigins().includes(normalized)) {
          callback(null, true);
          return;
        }
        callback(null, false);
      },
      credentials: true,
      methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
      allowedHeaders: [
        "Content-Type",
        "Authorization",
        "x-admin-api-key",
        "idempotency-key",
      ],
    })
  );
  app.use(express.json({ limit: "4mb" }));
  app.use(express.urlencoded({ extended: true }));

  if (!options?.disableRateLimit) {
    app.use("/api", createRateLimiter({ windowMs: 60_000, max: 120, keyPrefix: "api" }));
    app.use(
      ["/twilio/outbound", "/twilio/sms"],
      createRateLimiter({ windowMs: 60_000, max: 20, keyPrefix: "twilio-out" })
    );
  }

  const server = http.createServer(app);
  const wss = new WebSocketServer({ noServer: true });
  const dashboardClients = new Map<WebSocket, AuthActor>();

  function broadcastState(): void {
    for (const [client, actor] of dashboardClients.entries()) {
      if (client.readyState === WebSocket.OPEN) {
        if (isPgConfigured()) {
          void (async () => {
            let effectiveActor = actor;
            if (actor.authMode === "supabase_jwt" && actor.authUserId) {
              const fresh = await pgRepo.resolveActorByAuthUid(actor.authUserId);
              if (!fresh || !fresh.isActive || fresh.role !== actor.role) {
                dashboardClients.delete(client);
                if (client.readyState === WebSocket.OPEN) {
                  client.close(4003, "Session revoked: account inactive or role changed");
                }
                return;
              }
              effectiveActor = fresh;
            }
            const scoped = await pgRepo.getSnapshotForActor(effectiveActor);
            if (client.readyState === WebSocket.OPEN) {
              client.send(JSON.stringify({ type: "state_update", data: scoped }));
            }
          })().catch(() => {
            // Ignore transient snapshot errors during broadcast
          });
        } else {
          const scoped = store.getSnapshotForActor(actor);
          client.send(JSON.stringify({ type: "state_update", data: scoped }));
        }
      }
    }
  }

  app.use(
    createApiRouter(broadcastState, {
      disablePinRateLimit: options?.disableRateLimit,
      wsTicketRateLimit: options?.wsTicketRateLimit,
    })
  );
  app.use(createPaymentsRouter(broadcastState));
  app.use(createTwilioRouter(broadcastState));

  server.on("upgrade", (request, socket, head) => {
    const rawOrigin = request.headers.origin;
    if (rawOrigin) {
      const normalizedOrigin = String(rawOrigin).trim().replace(/\/$/, "");
      if (!getCorsOrigins().includes(normalizedOrigin)) {
        socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
        socket.destroy();
        return;
      }
    }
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
      // F-20-3: Strictly forbid raw JWT in URL query string (?token=...) to prevent proxy/access log leakage
      if (url.searchParams.has("token")) {
        ws.close(
          4001,
          "Unauthorized: raw JWT in query string is forbidden; use Authorization header or single-use WS ticket"
        );
        return;
      }

      const wsTicket = String(url.searchParams.get("ticket") ?? "").trim();
      const bearerHeader = extractBearerToken(request.headers.authorization);

      // F-22-2B: Reject ambiguous dual credentials (?ticket= and Authorization header together)
      if (wsTicket && bearerHeader) {
        ws.close(
          4001,
          "Unauthorized: provide either Authorization header or single-use WS ticket, not both"
        );
        return;
      }

      const resolveWsActor = async (): Promise<AuthActor | null> => {
        if (wsTicket) {
          return consumeDashboardWsTicket(wsTicket);
        }
        if (bearerHeader) {
          return resolveActorFromToken(bearerHeader);
        }
        return null;
      };

      void resolveWsActor()
        .then(async (actor) => {
          if (!actor || !actor.authenticated || !actor.isActive) {
            ws.close(4001, "Unauthorized: valid Authorization header or single-use WS ticket required");
            return;
          }
          dashboardClients.set(ws, actor);
          const snapshot = isPgConfigured()
            ? await pgRepo.getSnapshotForActor(actor)
            : store.getSnapshotForActor(actor);
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: "state_update", data: snapshot }));
          }
        })
        .catch(() => {
          if (ws.readyState === WebSocket.OPEN) {
            ws.close(4001, "Authentication failed for dashboard WebSocket");
          }
        });

      ws.on("close", () => dashboardClients.delete(ws));
      return;
    }

    // Voice WebSocket (/ws): strictly requires valid short-lived HMAC-SHA256 token
    const wsToken = String(url.searchParams.get("token") ?? "").trim();
    const verified = verifyVoiceWsToken(wsToken);
    if (!verified.valid || !verified.role) {
      ws.close(4003, verified.error ?? "Forbidden: valid signed voice token required");
      return;
    }

    const role = verified.role;
    const lang = verified.lang ?? "en";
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
          console.log(`[ConversationRelay] Setup role=${role} lang=${lang} from=${callerLabel}`);
          return;
        }

        if (msg.type === "prompt" && msg.voicePrompt) {
          transcript.push({ speaker: "caller", text: msg.voicePrompt });
          const result = await runVoiceTurn({
            role,
            lang,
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
        const entry = {
          role,
          direction: "inbound" as const,
          callerLabel,
          summary: `Live Twilio call (${transcript.length} turns)`,
          transcript,
        };
        if (isPgConfigured()) {
          void pgRepo
            .addVoiceLog(entry)
            .then(() => broadcastState())
            .catch(() => {
              // ignore transient voice log persistence errors on socket close
            });
        } else {
          store.addVoiceLog(entry);
          broadcastState();
        }
      }
    });
  });

  return { app, server, wss, broadcastState };
}
