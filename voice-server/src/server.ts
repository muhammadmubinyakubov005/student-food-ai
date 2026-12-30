import "dotenv/config";
import { config } from "./config.js";
import { assertProductionDatabaseConfigured, closeDbPool } from "./db/pool.js";
import { createApp } from "./app.js";
import { createGracefulShutdown, TelegramOutboxWorker } from "./notifications/telegramOutbox.js";

assertProductionDatabaseConfigured();

const { server } = createApp();
const telegramWorker = new TelegramOutboxWorker();

server.listen(config.port, () => {
  console.log(`Student Food AI Voice Server running on http://localhost:${config.port}`);
  console.log(`Twilio ConversationRelay TwiML webhook: POST ${config.publicUrl}/twilio/voice`);
  console.log(`WebSocket URL: ${config.wsUrl}/ws`);
  if (telegramWorker.start()) {
    console.log("Telegram Outbox Worker started (outbound-only).");
  }
});

const shutdown = createGracefulShutdown({
  stopWorker: () => telegramWorker.stop(),
  closeServer: () => new Promise<void>((resolve) => server.close(() => resolve())),
  closeDb: () => closeDbPool(),
  exitFn: (code) => process.exit(code),
});

process.on("SIGTERM", () => {
  void shutdown("SIGTERM");
});
process.on("SIGINT", () => {
  void shutdown("SIGINT");
});
