import { VoiceRole } from "./types";

const VOICE_SERVER_URL = (
  process.env.NEXT_PUBLIC_VOICE_SERVER_URL ?? "http://localhost:8080"
).replace(/\/$/, "");

export interface SimulateVoiceResponse {
  replyText: string;
  toolUsed?: string;
  usedFallback?: boolean;
}

export async function simulateVoiceTurn(
  role: VoiceRole,
  prompt: string
): Promise<SimulateVoiceResponse | null> {
  try {
    const resp = await fetch(`${VOICE_SERVER_URL}/api/voice/simulate`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ role, prompt }),
    });
    if (!resp.ok) return null;
    return (await resp.json()) as SimulateVoiceResponse;
  } catch {
    return null;
  }
}
