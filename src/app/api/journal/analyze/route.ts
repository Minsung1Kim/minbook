import { NextRequest, NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { resolveServerGeminiApiKey } from "@/lib/chat/key-store";
import {
  getJournalTradeImageBase64,
  saveJournalTradeAiMetrics,
} from "@/lib/journal/store";
import { normalizeExtractedJournalMetrics } from "@/lib/journal/aiExtractor";
import type { DetectedChartBox } from "@/lib/journal/chartBoxDetector";
import { detectRrBoxFromPngBase64 } from "@/lib/journal/pngBoxDetector";

export const dynamic = "force-dynamic";
export const maxDuration = 45;

function parseDataUrl(dataUrl: unknown): { mimeType: string; base64Data: string } | null {
  if (typeof dataUrl !== "string" || !dataUrl) return null;
  const matches = dataUrl.match(/^data:([A-Za-z-+\/]+);base64,(.+)$/);
  if (!matches || matches.length !== 3) return null;
  return { mimeType: matches[1], base64Data: matches[2] };
}

function buildGeminiChartPrompt(
  geometry: Partial<DetectedChartBox> | null,
  hasAnnotatedImage: boolean
): string {
  const geomLines: string[] = [];
  if (geometry?.direction) {
    geomLines.push(
      `- PIXEL-MEASURED BOX DIRECTION: ${geometry.direction} (${geometry.direction === "LONG" ? "GREEN box is ABOVE RED box" : "GREEN box is BELOW RED box"}).`
    );
  }
  if (typeof geometry?.pixelRR === "number" && geometry.pixelRR > 0) {
    geomLines.push(
      `- PIXEL-MEASURED HEIGHT RATIO (TP / SL): ${geometry.pixelRR.toFixed(2)} : 1 (${geometry.greenHeightPx ?? "?"}px green vs ${geometry.redHeightPx ?? "?"}px red). Your calculated (tpPts / stopPts) MUST be very close to ${geometry.pixelRR.toFixed(2)}!`
    );
  }
  if (hasAnnotatedImage) {
    geomLines.push(
      `- IMAGE 1 IS A CROPPED RULER-ANNOTATED CHART. Trace the three color-coded horizontal ruler lines straight across to the RIGHT price axis ticks and labels:`,
      `  1. EMERALD GREEN horizontal line labeled "TP" -> read targetPrice right at that exact level on the right price axis.`,
      `  2. BRIGHT YELLOW horizontal line labeled "ENTRY" -> read entryPrice right at that exact seam level on the right price axis! CRITICAL: There may be several colored pills stacked on the right axis (such as blue FVG/support pills inside the red box or indicator labels). DO NOT pick a nearby blue pill just because it is bright — follow ONLY the BRIGHT YELLOW "ENTRY" line horizontally to the right scale and pick/interpolate the exact price where that yellow line touches the price scale.`,
      `  3. ROSE RED horizontal line labeled "SL" -> read stopPrice right at that exact level on the right price axis.`,
      `  4. CYAN vertical line labeled "TIME" -> read entryTimeET right where that vertical line hits the bottom time axis.`,
      `- IMAGE 2 (if attached) is the original full screenshot so you can verify numbers or overlays.`
    );
  }

  return `Inspect this NQ/MNQ futures trading chart screenshot carefully. Focus primarily on the TradingView / Hyperprop green-and-red Risk-Reward / Position box overlay drawn over the candlesticks, the right price axis, and the bottom time axis.

${geomLines.length > 0 ? `PRE-MEASURED CHART GEOMETRY & RULER GUIDES:\n${geomLines.join("\n")}\n` : ""}CRITICAL RULES:
- Order fills, execution arrows, entry markers, or dollar P&L overlays are NOT required. A green-and-red shaded R:R rectangle overlay on the candles is completely sufficient.
- Ignore unrelated indicator lines, FVG rectangles, blue axis pills inside the middle of the red/green zones, or live/current candle price badges unless they actually sit right on the exact green/red boundary line!
- Verify math before returning JSON: (abs(targetPrice - entryPrice) / abs(entryPrice - stopPrice)) MUST match the visual green-vs-red box proportions${typeof geometry?.pixelRR === "number" ? ` (~${geometry.pixelRR.toFixed(2)})` : ""}.

Return ONLY valid JSON with these exact keys:
- entryTimeET: string or null — candle timestamp at the left edge of the green/red position box (formatted like "09:30 ET" or "09:41 ET" using the bottom time axis).
- direction: "LONG" | "SHORT" | "UNKNOWN" — "LONG" if GREEN zone is ABOVE RED zone; "SHORT" if GREEN zone is BELOW RED zone.
- entryPrice: number or null — exact price level where the green zone and red zone meet (center seam / YELLOW line).
- stopPrice: number or null — outer edge price of the RED stop-loss zone (ROSE RED line).
- stopPts: number or null — abs(entryPrice - stopPrice) in index points.
- targetPrice: number or null — outer edge price of the GREEN take-profit zone (EMERALD GREEN line).
- tpPts: number or null — abs(targetPrice - entryPrice) in index points.
- rrRatio: number or null — Risk/Reward multiple of the green/red overlay (tpPts / stopPts).
- pnlDollars: number or null — ONLY if an explicit dollar P&L or Open P&L number with +/- or $ is printed (never confuse candle prices, contracts, or indicator counts like "1" / "16" with dollar P&L).
- overlayColor: "GREEN" | "RED" | "UNKNOWN" — GREEN if realized profit or green R:R box, RED if realized loss.
- rawText: string — concise summary of the exact axis labels/ticks you aligned to for TP, ENTRY, and SL.
- summary: string — 1 short plain-English sentence (e.g., "Long at 09:30 ET from 27,246.25 with 63.75 pt SL (27,182.50), 192.25 pt TP (27,438.50), 1:3.02 R:R.").
- confidence: "HIGH" | "MEDIUM" | "LOW".`;
}

async function callGeminiVision(params: {
  apiKey: string;
  mimeType: string;
  base64Data: string;
  annotatedMimeType?: string | null;
  annotatedBase64Data?: string | null;
  geometry: Partial<DetectedChartBox> | null;
}): Promise<Record<string, unknown> | null> {
  const hasAnnotated = Boolean(params.annotatedBase64Data && params.annotatedMimeType);
  const promptText = buildGeminiChartPrompt(params.geometry, hasAnnotated);

  const parts: Array<Record<string, unknown>> = [{ text: promptText }];
  if (hasAnnotated) {
    parts.push({
      inline_data: {
        mime_type: params.annotatedMimeType,
        data: params.annotatedBase64Data,
      },
    });
  }
  parts.push({
    inline_data: {
      mime_type: params.mimeType,
      data: params.base64Data,
    },
  });

  const attempts: Array<{ model: string; generationConfig: Record<string, unknown> }> = [
    {
      model: "gemini-2.5-flash",
      generationConfig: {
        temperature: 0.1,
        responseMimeType: "application/json",
        mediaResolution: "MEDIA_RESOLUTION_HIGH",
        thinkingConfig: { thinkingBudget: 2048 },
      },
    },
    {
      model: "gemini-2.5-flash",
      generationConfig: {
        temperature: 0.1,
        responseMimeType: "application/json",
      },
    },
    {
      model: "gemini-2.0-flash",
      generationConfig: {
        temperature: 0.1,
        responseMimeType: "application/json",
      },
    },
  ];

  for (const attempt of attempts) {
    const res = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${attempt.model}:generateContent?key=${encodeURIComponent(params.apiKey)}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          contents: [{ parts }],
          generationConfig: attempt.generationConfig,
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
    const {
      imageBase64,
      annotatedImageBase64,
      geometryHint,
      tradeId,
      updatePnl = false,
    } = body || {};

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

    const parsedOriginal = parseDataUrl(resolvedDataUrl);
    if (!parsedOriginal) {
      return NextResponse.json(
        { success: false, error: "Invalid base64 image payload" },
        { status: 400 }
      );
    }

    const parsedAnnotated = parseDataUrl(annotatedImageBase64);

    let effectiveGeometry: Partial<DetectedChartBox> | null =
      geometryHint && typeof geometryHint === "object"
        ? (geometryHint as Partial<DetectedChartBox>)
        : null;

    if (!effectiveGeometry && parsedOriginal.mimeType.toLowerCase().includes("png")) {
      effectiveGeometry = detectRrBoxFromPngBase64(parsedOriginal.base64Data);
    }

    const rawParsed = await callGeminiVision({
      apiKey: geminiKey,
      mimeType: parsedOriginal.mimeType,
      base64Data: parsedOriginal.base64Data,
      annotatedMimeType: parsedAnnotated?.mimeType ?? null,
      annotatedBase64Data: parsedAnnotated?.base64Data ?? null,
      geometry: effectiveGeometry,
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

    const aiMetrics = normalizeExtractedJournalMetrics(rawParsed, effectiveGeometry);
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
