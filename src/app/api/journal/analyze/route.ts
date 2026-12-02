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

const GEMINI_CHART_PROMPT = `Inspect this NQ/MNQ futures trading screenshot carefully (look at the price axis on the right, time axis on the bottom, candlesticks, any TradingView Long/Short Risk-Reward green/red shaded position box, and any P&L dollar overlay/balance text).

Extract the setup metrics and return ONLY valid JSON with these exact keys:
- entryTimeET: string or null — exact entry candle timestamp if marked by a vertical crosshair or start of the green/red position box (e.g. "09:30 ET" or "09:32 ET"; check bottom axis label and timezone if shown).
- direction: "LONG" | "SHORT" | "UNKNOWN" — if green profit box is ABOVE the red stop box (bullish), use "LONG"; if green profit box is BELOW the red stop box (bearish), use "SHORT"; otherwise infer from visible Buy/Long vs Sell/Short position if clear.
- entryPrice: number or null — price where the green and red position zones meet (or horizontal entry line on the right price axis).
- stopPrice: number or null — outer price boundary of the red stop-loss zone (bottom of red box for LONG, top of red box for SHORT).
- stopPts: number or null — abs(entryPrice - stopPrice) in index points.
- targetPrice: number or null — outer price boundary of the green take-profit zone (top of green box for LONG, bottom of green box for SHORT).
- tpPts: number or null — abs(targetPrice - entryPrice) in index points.
- pnlDollars: number or null — ONLY if an explicit dollar P&L or Open P&L number with +/- or $ is clearly visible (otherwise null; NEVER confuse candle prices like 27422.00 or timeframe "1" / "1m" with dollar P&L).
- overlayColor: "GREEN" | "RED" | "UNKNOWN" — GREEN if explicitly net positive P&L or green win zone dominant, RED if negative P&L.
- rawText: string — concise raw quote of key price/P&L text read from the screenshot.
- summary: string — 1 short plain-English sentence summarizing the chart setup (e.g., "Long at 09:30 ET from 27,225 with SL 27,182.50 (-42.5 pts) and TP 27,438.50 (+213.5 pts).").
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
