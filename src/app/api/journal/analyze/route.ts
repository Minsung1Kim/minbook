import { NextRequest, NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { resolveServerGeminiApiKey } from "@/lib/chat/key-store";
import {
  getJournalTradeImageBase64,
  saveJournalTradeAiMetrics,
} from "@/lib/journal/store";
import { normalizeExtractedJournalMetrics } from "@/lib/journal/aiExtractor";

export const dynamic = "force-dynamic";
export const maxDuration = 45;

const GEMINI_CHART_PROMPT = `Inspect this NQ/MNQ futures trading chart screenshot carefully. Focus primarily on any TradingView / Hyperprop green-and-red Risk-Reward / P&L Position box overlay drawn directly over the candlesticks, the right price axis, and the bottom time axis.

IMPORTANT:
- Order fills, execution arrows, entry markers, or dollar P&L overlays are NOT required. A green-and-red shaded R:R rectangle overlay on the candles (even with no fills, no crosshair, and no dollar text) is completely sufficient.
- Project the 3 horizontal edges of the green/red shaded rectangle onto the right price axis (use highlighted price pills if visible, otherwise interpolate accurately from the right price scale ticks).
- Project the left edge of the green/red shaded rectangle straight down onto the bottom time axis to read the entry timestamp.

Return ONLY valid JSON with these exact keys:
- entryTimeET: string or null — candle timestamp at the left edge of the green/red position box (or crosshair if present), formatted like "09:30 ET" or "09:41 ET" using the chart's bottom axis.
- direction: "LONG" | "SHORT" | "UNKNOWN" — if the GREEN box is ABOVE the RED box, return "LONG"; if the GREEN box is BELOW the RED box, return "SHORT".
- entryPrice: number or null — exact price level where the green zone and red zone meet (center seam of the overlay).
- stopPrice: number or null — outer edge price of the RED stop-loss zone (bottom of red zone for LONG, top of red zone for SHORT).
- stopPts: number or null — abs(entryPrice - stopPrice) in index points.
- targetPrice: number or null — outer edge price of the GREEN take-profit zone (top of green zone for LONG, bottom of green zone for SHORT).
- tpPts: number or null — abs(targetPrice - entryPrice) in index points.
- rrRatio: number or null — Risk/Reward multiple of the green/red overlay (tpPts / stopPts, e.g. 2.5 or 4.12; also check if a "Risk/Reward Ratio" number is printed on the box).
- pnlDollars: number or null — ONLY if an explicit dollar P&L or Open P&L number with +/- or $ is printed (never confuse candle prices, contracts, or indicator counts like "1" / "16" with dollar P&L).
- overlayColor: "GREEN" | "RED" | "UNKNOWN" — GREEN if realized profit or green R:R box, RED if realized loss.
- rawText: string — concise summary of box bounds/text read from the screenshot.
- summary: string — 1 short plain-English sentence (e.g., "Long at 09:30 ET from 27,225 with 42.5 pt SL (27,182.50), 213.5 pt TP (27,438.50), 1:5.02 R:R.").
- confidence: "HIGH" | "MEDIUM" | "LOW".`;

async function callGeminiVision(params: {
  apiKey: string;
  mimeType: string;
  base64Data: string;
}): Promise<Record<string, unknown> | null> {
  const models = ["gemini-2.5-flash", "gemini-2.0-flash"];

  for (const model of models) {
    const res = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(params.apiKey)}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          contents: [
            {
              parts: [
                { text: GEMINI_CHART_PROMPT },
                {
                  inline_data: {
                    mime_type: params.mimeType,
                    data: params.base64Data,
                  },
                },
              ],
            },
          ],
          generationConfig: {
            temperature: 0.1,
            responseMimeType: "application/json",
          },
        }),
      }
    );

    if (!res.ok) continue;

    const json = await res.json();
    const textOut = json?.candidates?.[0]?.content?.parts?.[0]?.text;
    if (textOut) {
      try {
        return JSON.parse(textOut) as Record<string, unknown>;
      } catch {
        continue;
      }
    }
  }

  return null;
}

export async function POST(req: NextRequest) {
  const supabase = await createClient();
  let authUserId = "default";

  if (supabase) {
    const {
      data: { user },
    } = await supabase.auth.getUser();

    if (!user) {
      return NextResponse.json(
        { success: false, error: "Unauthorized: Please sign in to analyze trade screenshots" },
        { status: 401 }
      );
    }
    authUserId = user.id;
  }

  try {
    const body = await req.json();
    const { imageBase64, tradeId, updatePnl = false } = body || {};

    const geminiKey = await resolveServerGeminiApiKey(authUserId);
    if (!geminiKey) {
      return NextResponse.json({
        success: true,
        mode: "NO_API_KEY",
        aiMetrics: null,
        analysis: null,
        message: "Add a Gemini API key in /chat (top bar) to enable AI chart reading.",
      });
    }

    let resolvedDataUrl = typeof imageBase64 === "string" ? imageBase64 : "";
    if (!resolvedDataUrl && typeof tradeId === "string" && tradeId.trim()) {
      const loaded = await getJournalTradeImageBase64(tradeId.trim());
      if (!loaded || !loaded.imageBase64) {
        return NextResponse.json(
          { success: false, error: "Could not load screenshot for this journal entry." },
          { status: 404 }
        );
      }
      resolvedDataUrl = loaded.imageBase64;
    }

    if (!resolvedDataUrl) {
      return NextResponse.json(
        { success: false, error: "Missing imageBase64 or tradeId" },
        { status: 400 }
      );
    }

    const matches = resolvedDataUrl.match(/^data:([A-Za-z-+\/]+);base64,(.+)$/);
    if (!matches || matches.length !== 3) {
      return NextResponse.json(
        { success: false, error: "Invalid base64 image payload" },
        { status: 400 }
      );
    }

    const rawParsed = await callGeminiVision({
      apiKey: geminiKey,
      mimeType: matches[1],
      base64Data: matches[2],
    });

    if (!rawParsed) {
      return NextResponse.json({
        success: true,
        mode: "CLIENT_OCR_ONLY",
        aiMetrics: null,
        analysis: null,
        message: "Gemini Vision did not return a readable chart extraction.",
      });
    }

    const aiMetrics = normalizeExtractedJournalMetrics(rawParsed);
    let saved = false;
    if (typeof tradeId === "string" && tradeId.trim()) {
      saved = await saveJournalTradeAiMetrics({
        tradeId: tradeId.trim(),
        aiMetrics,
        updatePnl: Boolean(updatePnl),
      });
    }

    return NextResponse.json({
      success: true,
      mode: "GEMINI_VISION",
      saved,
      aiMetrics,
      analysis: aiMetrics,
    });
  } catch (err: any) {
    return NextResponse.json(
      { success: false, error: err?.message || "Failed to analyze screenshot" },
      { status: 500 }
    );
  }
}
