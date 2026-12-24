import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "Student Food AI — Voice-Powered Campus Surplus Marketplace",
  description:
    "Closed-loop student ecosystem powered by Twilio ConversationRelay & Gemini Helium. Rescue fresh evening meals, earn as a Campus Runner, and reduce food waste.",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body className="min-h-screen bg-slate-950 text-slate-100 antialiased">
        {children}
      </body>
    </html>
  );
}
