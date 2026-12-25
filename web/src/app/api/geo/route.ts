import { NextRequest, NextResponse } from "next/server";

export const dynamic = "force-dynamic";

const DEFAULT_UZS_RATE = 12900;

export async function GET(request: NextRequest) {
  const queryCountry = request.nextUrl.searchParams.get("country")?.trim().toUpperCase() ?? "";
  const headerCountry = (
    request.headers.get("x-vercel-ip-country") ??
    request.headers.get("cf-ipcountry") ??
    ""
  )
    .trim()
    .toUpperCase();

  const rawCountry = /^[A-Z]{2}$/.test(queryCountry)
    ? queryCountry
    : /^[A-Z]{2}$/.test(headerCountry)
    ? headerCountry
    : "";

  const isUz = rawCountry === "UZ";

  return NextResponse.json(
    {
      country: rawCountry || "UNKNOWN",
      currency: isUz ? "UZS" : "USD",
      defaultLang: isUz ? "uz" : "en",
      uzsRate: DEFAULT_UZS_RATE,
      source: queryCountry
        ? "query_override"
        : headerCountry
        ? "edge_geo"
        : "fallback",
    },
    {
      headers: {
        "Cache-Control": "no-store, max-age=0",
      },
    }
  );
}
