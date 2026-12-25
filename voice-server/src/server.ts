import "dotenv/config";
import { config } from "./config.js";
import { createApp } from "./app.js";

const { server } = createApp();

server.listen(config.port, () => {
  console.log(`Student Food AI Voice Server running on http://localhost:${config.port}`);
  console.log(`Twilio ConversationRelay TwiML webhook: POST ${config.publicUrl}/twilio/voice`);
  console.log(`WebSocket URL: ${config.wsUrl}/ws`);
});
