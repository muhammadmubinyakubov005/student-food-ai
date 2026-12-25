import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "Student Food AI — Talabalar uchun aqlli oziq-ovqat ekotizimi",
  description:
    "Tasdiqlangan talabalar uchun arzon kechki taomlar, kuryerlik imkoniyati va Voice AI buyurtma tizimi.",
  other: {
    google: "notranslate",
  },
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="uz" translate="no" className="notranslate">
      <body className="min-h-screen bg-slate-950 text-slate-100 antialiased">
        {children}
      </body>
    </html>
  );
}
