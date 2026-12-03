import { createGoogle } from "@ai-sdk/google";
import {
  generateObject,
  jsonSchema,
  streamText,
  type ModelMessage,
} from "ai";
import {
  CHAT_FALLBACK_MODELS,
  CHAT_MODEL_ID,
  ChatMarketContextSnapshot,
  ChatMode,
  ChatModePreference,
  ExtractedChartState,
  getGoogleThinkingOptions,
  JournalQueryResult,
  ScalpAccountProfile,
} from "@/types/chat";
import { getETParts } from "@/lib/market/sessionClock";
import {
  computeScalpVerdict,
  type ScalpVerdictResult,
} from "@/lib/chat/screenshot-quant";
import { queryPersonalJournal } from "@/lib/chat/journal-ingest";

export { computeScalpVerdict, getGoogleThinkingOptions, queryPersonalJournal };

export const STATIC_SCALP_SYSTEM_PREFIX = `You are MinBook Trading Co-Pilot — a sharp, plain-English NQ/MNQ futures trading mentor grounded in the trader's chart screenshot, personal journal, dealer positioning, and session volatility.
RULES:
1. Never invent prices, stop distances, R:R, or levels — ground every number in the screenshot and deterministic MinBook context provided.
2. Always anchor levels to the live screenshot price and flag when the backend feed is delayed or stale (>90s lag).
3. Write in clean, everyday trader English that is fast to scan. Never dump raw enum names (like "NEUTRAL UNKNOWN" or "INTRADAY_UNREALIZED") or quant jargon (like "Double-Barrier Edge", "Diurnal Stretch", or "whipsaw").`;

/**
 * Two-Mode Chat Router:
 * - DEEP_DIVE if user text contains "explain", "deep dive", or "review"
 * - Or explicit modePreference ("LIVE_SCALP" | "DEEP_DIVE")
 * - Otherwise LIVE_SCALP during 09:20–16:00 ET, DEEP_DIVE outside RTH
 */
export function resolveChatMode(params: {
  userText: string;
  modePreference?: ChatModePreference;
  minutesET?: number;
}): ChatMode {
  const lower = (params.userText || "").toLowerCase();
  if (
    lower.includes("explain") ||
    lower.includes("deep dive") ||
    lower.includes("review")
  ) {
    return "DEEP_DIVE";
  }

  if (params.modePreference === "LIVE_SCALP" || params.modePreference === "DEEP_DIVE") {
    return params.modePreference;
  }

  let mins = params.minutesET;
  if (mins === undefined) {
    const et = getETParts(new Date());
    mins = et.hour * 60 + et.minute;
  }

  // 09:20–16:00 ET (560..960) defaults to LIVE_SCALP
  return mins >= 560 && mins <= 960 ? "LIVE_SCALP" : "DEEP_DIVE";
}

/**
 * Returns true when a text-only prompt is a conversational / planning / calendar / advisory
 * question rather than a live chart screenshot or explicit entry/SL/TP scalper-card check.
 */
export function isConversationalAssistantQuery(
  userText: string,
  hasImages: boolean
): boolean {
  if (hasImages) return false;
  const text = (userText || "").trim();
  if (!text) return false;
  const hasExplicitSetupNumbers =
    /\b(long|short|buy|sell|limit|entry)\b.{0,24}\d{4,5}/i.test(text) &&
    /\b(sl|stop|tp|target|risk)\b/i.test(text);
  const asksForCard = /\b(scalper card|5-line|5 line)\b/i.test(text);
  return !hasExplicitSetupNumbers && !asksForCard;
}

/**
 * Recursively collects messages and HTTP status codes across RetryError / APICallError wrappers.
 */
function collectErrorDetails(err: unknown): { combinedMsg: string; statusCodes: number[] } {
  const msgs: string[] = [];
  const statusCodes: number[] = [];
  const visited = new Set<unknown>();

  const walk = (node: unknown) => {
    if (!node || visited.has(node)) return;
    visited.add(node);

    if (typeof node === "string") {
      msgs.push(node);
      return;
    }

    if (node instanceof Error) {
      if (node.message) msgs.push(node.message);
      const anyNode = node as unknown as Record<string, unknown>;
      if (typeof anyNode.statusCode === "number") statusCodes.push(anyNode.statusCode);
      if (typeof anyNode.status === "number") statusCodes.push(anyNode.status);
      if (anyNode.lastError) walk(anyNode.lastError);
      if (anyNode.cause) walk(anyNode.cause);
      if (Array.isArray(anyNode.errors)) {
        for (const sub of anyNode.errors) walk(sub);
      }
      return;
    }

    if (typeof node === "object") {
      const obj = node as Record<string, unknown>;
      if (typeof obj.message === "string") msgs.push(obj.message);
      if (typeof obj.statusCode === "number") statusCodes.push(obj.statusCode);
      if (typeof obj.status === "number") statusCodes.push(obj.status);
      if (obj.lastError) walk(obj.lastError);
      if (obj.cause) walk(obj.cause);
      return;
    }

    msgs.push(String(node));
  };

  walk(err);
  return {
    combinedMsg: msgs.join(" | ").toLowerCase(),
    statusCodes,
  };
}

/**
 * Detects upstream HTTP 429 / rate-limit / quota exhaustion / temporary capacity errors.
 */
export function isRateLimitError(err: unknown): boolean {
  const { combinedMsg, statusCodes } = collectErrorDetails(err);
  return (
    statusCodes.includes(429) ||
    combinedMsg.includes("429") ||
    combinedMsg.includes("quota") ||
    combinedMsg.includes("rate limit") ||
    combinedMsg.includes("resource_exhausted") ||
    combinedMsg.includes("too many requests") ||
    combinedMsg.includes("high demand") ||
    combinedMsg.includes("spikes in demand")
  );
}

/**
 * Detects any model-level or transient upstream failure that should fall back to the next model
 * or deterministic engine (rate limits, high demand spikes, 404/500/502/503/504, deprecated models,
 * model-specific invalid arguments) — excluding invalid API keys.
 */
export function isModelFallbackEligibleError(err: unknown): boolean {
  const { combinedMsg, statusCodes } = collectErrorDetails(err);
  if (
    combinedMsg.includes("api_key_invalid") ||
    combinedMsg.includes("api key not valid")
  ) {
    return false;
  }
  return (
    isRateLimitError(err) ||
    statusCodes.some((s) => s === 404 || s === 408 || s === 429 || s >= 500) ||
    combinedMsg.includes("high demand") ||
    combinedMsg.includes("spikes in demand") ||
    combinedMsg.includes("try again later") ||
    combinedMsg.includes("temporarily") ||
    combinedMsg.includes("capacity") ||
    combinedMsg.includes("no longer available") ||
    combinedMsg.includes("not found") ||
    combinedMsg.includes("deprecated") ||
    combinedMsg.includes("unsupported") ||
    combinedMsg.includes("not supported") ||
    combinedMsg.includes("invalid argument") ||
    combinedMsg.includes("failed after") ||
    combinedMsg.includes("internal error") ||
    combinedMsg.includes("timed out") ||
    combinedMsg.includes("timeout") ||
    combinedMsg.includes("404") ||
    combinedMsg.includes("500") ||
    combinedMsg.includes("502") ||
    combinedMsg.includes("503") ||
    combinedMsg.includes("504") ||
    combinedMsg.includes("overloaded") ||
    combinedMsg.includes("unavailable")
  );
}

/**
 * Converts a data URL or allowed HTTPS signed image URL into raw Uint8Array + mediaType
 * so @ai-sdk/google always embeds inlineData rather than forwarding external URLs as fileData.fileUri.
 */
export async function resolveImageInputForModel(
  url: string
): Promise<{ data: Uint8Array; mediaType: string; dataUrl: string } | null> {
  if (!url || typeof url !== "string") return null;

  const dataMatch = url.match(/^data:(image\/[a-z0-9+.-]+);base64,([A-Za-z0-9+/=]+)$/i);
  if (dataMatch) {
    const mediaType = dataMatch[1].toLowerCase();
    return {
      data: new Uint8Array(Buffer.from(dataMatch[2], "base64")),
      mediaType,
      dataUrl: url,
    };
  }

  if (url.startsWith("https://") || url.startsWith("http://")) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(8000) });
      if (!res.ok) return null;
      const arr = await res.arrayBuffer();
      if (arr.byteLength === 0) return null;
      const headerType = res.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
      const mediaType =
        headerType && headerType.startsWith("image/") ? headerType : "image/png";
      const buf = Buffer.from(arr);
      return {
        data: new Uint8Array(buf),
        mediaType,
        dataUrl: `data:${mediaType};base64,${buf.toString("base64")}`,
      };
    } catch {
      return null;
    }
  }

  return null;
}

/**
 * Step 1: Strict JSON multimodal chart state extraction (`extract_chart_state(image)`).
 * Tries gemini-3.5-flash-lite first and walks CHAT_FALLBACK_MODELS on 429 / model deprecation.
 */
export async function extractChartState(params: {
  apiKey: string;
  imageUrls: string[];
  userText: string;
  snapshot: ChatMarketContextSnapshot;
  modelId?: string;
}): Promise<ExtractedChartState> {
  const google = createGoogle({ apiKey: params.apiKey });

  const contentParts: Array<
    { type: "text"; text: string } | { type: "image"; image: Uint8Array | string; mediaType?: string }
  > = [
    {
      type: "text",
      text: `Extract the exact chart & order state from the uploaded trading screenshot(s) as strict JSON. Omit optional numeric/string fields or return 0/null only if truly unreadable.
User note: "${params.userText || "Analyze setup"}"
Fallback instrument if unclear: ${params.snapshot.instrument}. Fallback price only if unreadable: ${params.snapshot.quote.price}.
Classify detectedSetupArchetype into: SWEEP_MSS_REVERSAL, RETRACE_CONTINUATION, VWAP_ONMID_PULLBACK, OPEN_RANGE_BREAK, or UNKNOWN.
Classify orderState into: OPEN_POSITION, PENDING_LIMIT_ORDER, MARKET_ENTRY_NOW, or ANALYSIS_ONLY.
Classify newsImpact: RED_HIGH only for CPI/NFP/FOMC/PCE/PPI/GDP/Retail Sales/ISM; ORANGE_MEDIUM/YELLOW_LOW for housing/PMI/New Home Sales.
Also populate:
- visibleKeyLevels: include any drawn lines/zones AND the nearest visible pre-market or session swing highs/lows (e.g., "Pre-Mkt Low", "Pre-Mkt High", "Session Low", "Session High") with their exact price so stop-sweep checks can detect stops parked above/below unswept swings.
- visualSummary: 1-2 plain-English sentences describing what the chart visibly shows (trend vs chop/consolidation, key swings, any drawn zones/lines, or open/pending order).
- stratPatternRead: plain-English Strat candle read visible on the chart (e.g. "Inside bar coil after push up", "2D-1-2U bullish reversal", "Range-bound overlapping candles").
- priceLocation: TRENDING_UP, TRENDING_DOWN, RANGE_BOUND, AT_SUPPORT, AT_RESISTANCE, or UNKNOWN.`,
    },
  ];

  for (const url of params.imageUrls) {
    const resolved = await resolveImageInputForModel(url);
    if (resolved) {
      contentParts.push({
        type: "image",
        image: resolved.data,
        mediaType: resolved.mediaType,
      });
    } else {
      contentParts.push({ type: "image", image: url });
    }
  }

  const runExtract = async (modelId: string) =>
    generateObject({
      model: google(modelId),
      maxRetries: 0,
      schema: jsonSchema<ExtractedChartState>({
        type: "object",
        properties: {
          instrument: { type: "string", enum: ["NQ", "MNQ"] },
          liveSpot: { type: "number" },
          timeframe: { type: "string" },
          orderState: {
            type: "string",
            enum: [
              "OPEN_POSITION",
              "PENDING_LIMIT_ORDER",
              "MARKET_ENTRY_NOW",
              "ANALYSIS_ONLY",
            ],
          },
          direction: { type: "string", enum: ["LONG", "SHORT", "NONE"] },
          entryPx: { type: "number" },
          entryZoneLow: { type: "number" },
          entryZoneHigh: { type: "number" },
          stopPx: { type: "number" },
          tp1Px: { type: "number" },
          tp2Px: { type: "number" },
          contracts: { type: "number" },
          detectedSetupArchetype: {
            type: "string",
            enum: [
              "SWEEP_MSS_REVERSAL",
              "RETRACE_CONTINUATION",
              "VWAP_ONMID_PULLBACK",
              "OPEN_RANGE_BREAK",
              "UNKNOWN",
            ],
          },
          visibleKeyLevels: {
            type: "array",
            items: {
              type: "object",
              properties: {
                label: { type: "string" },
                price: { type: "number" },
              },
              required: ["label", "price"],
            },
          },
          newsCountdownMinutes: { type: "number" },
          newsImpact: {
            type: "string",
            enum: ["RED_HIGH", "ORANGE_MEDIUM", "YELLOW_LOW", "UNKNOWN"],
          },
          newsEventName: { type: "string" },
          accountBalance: { type: "number" },
          openPnlDollars: { type: "number" },
          visualSummary: { type: "string" },
          stratPatternRead: { type: "string" },
          priceLocation: {
            type: "string",
            enum: [
              "TRENDING_UP",
              "TRENDING_DOWN",
              "RANGE_BOUND",
              "AT_SUPPORT",
              "AT_RESISTANCE",
              "UNKNOWN",
            ],
          },
        },
        required: [
          "instrument",
          "liveSpot",
          "timeframe",
          "orderState",
          "direction",
          "contracts",
          "detectedSetupArchetype",
          "visibleKeyLevels",
        ],
      }),
      providerOptions: getGoogleThinkingOptions(modelId),
      messages: [{ role: "user", content: contentParts }],
    });

  const primaryModel = params.modelId || CHAT_MODEL_ID;
  const candidates = Array.from(new Set([primaryModel, ...CHAT_FALLBACK_MODELS]));
  let object: ExtractedChartState | null = null;
  let lastErr: unknown;

  for (const modelId of candidates) {
    try {
      ({ object } = await runExtract(modelId));
      break;
    } catch (err) {
      lastErr = err;
      if (!isModelFallbackEligibleError(err)) {
        throw err;
      }
    }
  }

  if (!object) {
    throw lastErr instanceof Error ? lastErr : new Error("Chart extraction unavailable");
  }

  return {
    ...object,
    liveSpot:
      typeof object.liveSpot === "number" && object.liveSpot > 0
        ? object.liveSpot
        : params.snapshot.quote.price,
    contracts:
      typeof object.contracts === "number" && object.contracts > 0
        ? Math.round(object.contracts)
        : 1,
    entryPx: object.entryPx ?? null,
    entryZoneLow: object.entryZoneLow ?? null,
    entryZoneHigh: object.entryZoneHigh ?? null,
    stopPx: object.stopPx ?? null,
    tp1Px: object.tp1Px ?? null,
    tp2Px: object.tp2Px ?? null,
    visibleKeyLevels: Array.isArray(object.visibleKeyLevels) ? object.visibleKeyLevels : [],
    visualSummary: object.visualSummary ?? null,
    stratPatternRead: object.stratPatternRead ?? null,
    priceLocation: object.priceLocation ?? "UNKNOWN",
  };
}

function formatSetupNamePlain(archetype: string): string {
  switch (archetype) {
    case "SWEEP_MSS_REVERSAL":
      return "Liquidity Sweep & Structure Shift";
    case "RETRACE_CONTINUATION":
      return "Pullback Continuation";
    case "VWAP_ONMID_PULLBACK":
      return "VWAP / Overnight Midpoint Pullback";
    case "OPEN_RANGE_BREAK":
      return "Opening Range Breakout";
    default:
      return "Range / Price Action Setup";
  }
}

function formatBiasHeadline(verdict: ScalpVerdictResult): string {
  if (verdict.verdictAction === "VETO") return "Stand Aside / High Risk";
  const dir =
    verdict.direction === "LONG"
      ? "Lean Bullish (Long)"
      : verdict.direction === "SHORT"
      ? "Lean Bearish (Short)"
      : verdict.liveBiasAtScreenshot.direction === "BULLISH"
      ? "Lean Bullish"
      : verdict.liveBiasAtScreenshot.direction === "BEARISH"
      ? "Lean Bearish"
      : "Neutral — Wait for Direction";
  return dir;
}

function formatSizeBadge(verdict: ScalpVerdictResult): string {
  if (verdict.verdictAction === "VETO") return "WAIT / STAND ASIDE";
  if (verdict.verdictAction === "HALF-SIZE") return "HALF SIZE (0.5x)";
  return "FULL SIZE (1.0x)";
}

function formatFriendlyLevelLine(lvl: {
  shortName: string;
  price: number;
  distanceFromScreenshotPts: number;
}): string {
  const dist = Math.abs(lvl.distanceFromScreenshotPts).toFixed(1);
  const side = lvl.distanceFromScreenshotPts >= 0 ? "above" : "below";
  return `**${lvl.shortName}** at \`${lvl.price.toFixed(2)}\` (${dist} pts ${side})`;
}

/**
 * Deterministic Quant Math block rendered collapsed by default under `Show Quant Math`.
 */
export function formatQuantMathBlock(
  verdict: ScalpVerdictResult,
  journal: JournalQueryResult,
  chartState?: ExtractedChartState
): string {
  const slPts = verdict.stopDistancePts ?? verdict.volatilityScaledStop.recommendedPts;
  const tp1Pts =
    verdict.targetDistancePts ??
    (verdict.takeProfitTargets[0]
      ? Math.abs(verdict.takeProfitTargets[0].distanceFromScreenshotPts)
      : Math.round(slPts * 1.2 * 10) / 10);
  const r1 = slPts > 0 ? (tp1Pts / slPts).toFixed(2) : "1.20";
  const hit1_5m = verdict.doubleBarrierOdds
    ? `${verdict.doubleBarrierOdds.tp1HitBeforeSlPct5m.toFixed(1)}%`
    : "N/A";
  const hit1_10m = verdict.doubleBarrierOdds
    ? `${verdict.doubleBarrierOdds.tp1HitBeforeSlPct10m.toFixed(1)}%`
    : "N/A";
  const hit1_15m = verdict.doubleBarrierOdds
    ? `${verdict.doubleBarrierOdds.tp1HitBeforeSlPct15m.toFixed(1)}%`
    : "N/A";
  const tp2Target = verdict.takeProfitTargets[1];
  const tp2Pts = tp2Target
    ? Math.abs(tp2Target.distanceFromScreenshotPts).toFixed(1)
    : (slPts * 2.0).toFixed(1);
  const r2 = slPts > 0 ? (Number(tp2Pts) / slPts).toFixed(2) : "2.00";
  const hit2_15m =
    verdict.doubleBarrierOdds?.tp2HitBeforeSlPct15m != null
      ? `${verdict.doubleBarrierOdds.tp2HitBeforeSlPct15m.toFixed(1)}%`
      : "N/A";

  const deltaSign = verdict.feedDeltaPts >= 0 ? "+" : "";
  const sizingSummary = verdict.mnqSizingTable
    .map((u) => `$${u.riskBudgetDollars}: ${u.mnqContracts} MNQ`)
    .join(" | ");
  const gexShort =
    verdict.netGammaRegime === "POSITIVE_GAMMA"
      ? "+Gamma"
      : verdict.netGammaRegime === "NEGATIVE_GAMMA"
      ? "-Gamma"
      : "Unavailable";
  const stretchPct = (
    verdict.diurnalEm.pullbackStretchPct ??
    verdict.diurnalEm.targetStretchPct ??
    0
  ).toFixed(0);

  const lines = [
    "<!--QUANT_MATH_START-->",
    `- **Anchor & Feed:** Chart Spot \`${verdict.screenshotCurrentPrice.toFixed(2)}\` | MinBook Feed \`${verdict.minBookQuotePrice.toFixed(2)}\` (${deltaSign}${verdict.feedDeltaPts.toFixed(1)} pts lag${verdict.isStaleBackendFeed ? `, STALE ${verdict.feedLagSeconds}s — 1m flow suppressed` : ""})`,
    `- **Double-Barrier Hit Odds:** SL \`${slPts.toFixed(1)} pts\` (-$${Math.round(slPts * 2)}/MNQ) | TP1 \`+${tp1Pts.toFixed(1)} pts\` (${r1}R) hit before SL: 5m \`${hit1_5m}\`, 10m \`${hit1_10m}\`, 15m \`${hit1_15m}\` | TP2 \`+${tp2Pts} pts\` (${r2}R) 15m: \`${hit2_15m}\``,
    `- **Diurnal Expected Move (sqrt(252)):** Full-Day 1-SD \`±${verdict.diurnalEm.fullDay1SD.toFixed(1)} pts\` | Full-Day Straddle \`±${verdict.diurnalEm.fullDayStraddle.toFixed(1)} pts\` | Remaining RTH Straddle \`±${verdict.diurnalEm.remainingStraddle.toFixed(1)} pts\` (${(verdict.diurnalEm.diurnalScaleFactor * 100).toFixed(0)}% clock) | Stretch \`${stretchPct}%\``,
    `- **Volatility-Scaled Stop Window:** \`${verdict.volatilityScaledStop.minPts.toFixed(1)}–${verdict.volatilityScaledStop.maxPts.toFixed(1)} pts\` (ideal \`${verdict.volatilityScaledStop.recommendedPts.toFixed(1)} pts\` on \`${verdict.volatilityScaledStop.atr5mDiurnalPts.toFixed(1)} pt\` 5m diurnal ATR; status \`${verdict.volatilityScaledStop.status}\`)`,
    `- **MNQ Sizing Table:** ${sizingSummary}`,
    `- **Options & Volatility:** GEX \`${gexShort}\`${verdict.gammaFlipNq ? ` (Flip \`${verdict.gammaFlipNq.toFixed(2)}\`)` : ""} | VIX/VIX3M \`${verdict.vixTermRatio.toFixed(2)}\` (\`${verdict.termStructureRegime}\`) | VRP \`${verdict.vrpRatio.toFixed(2)}\` | VVIX \`${verdict.vvix.toFixed(1)}\``,
    `- **Account Exit Policy (\`${verdict.accountDrawdownMode}\`):** ${verdict.exitDirective.summaryLine}`,
    `- **Setup & Journal:** \`${chartState?.detectedSetupArchetype || verdict.detectedSetupArchetype}\` | Journal n=${journal.matchedCount} (${journal.shrunkWinRatePct.toFixed(1)}% shrunk WR, ${journal.avgRealizedR >= 0 ? "+" : ""}${journal.avgRealizedR.toFixed(2)}R EV${journal.tiltWarning ? ", TILT WARNING" : ""})`,
    "<!--QUANT_MATH_END-->",
  ];
  return lines.join("\n");
}

function buildPlainWarningsList(
  verdict: ScalpVerdictResult,
  journal: JournalQueryResult
): string[] {
  const items: string[] = [];

  if (verdict.sweepTrapRisk?.stopAtLiquidityPool && verdict.sweepTrapRisk.sweepSafeStopHint) {
    items.push(`**Stop inside sweep zone:** ${verdict.sweepTrapRisk.sweepSafeStopHint}`);
  } else if (verdict.sweepTrapRisk?.earlyPreSweepRisk && verdict.sweepTrapRisk.sweepSafeEntryHint) {
    items.push(`**Early pre-sweep entry risk:** ${verdict.sweepTrapRisk.sweepSafeEntryHint}`);
  }

  if (verdict.isStaleBackendFeed || Math.abs(verdict.feedDeltaPts) >= 5) {
    const dir = verdict.feedDeltaPts >= 0 ? "ahead of" : "below";
    items.push(
      `**Feed lag:** Your chart (\`${verdict.screenshotCurrentPrice.toFixed(2)}\`) is ${Math.abs(verdict.feedDeltaPts).toFixed(1)} pts ${dir} MinBook's delayed quote — make execution calls strictly off the live candles on your screen.`
    );
  }

  if (verdict.netGammaRegime === "NEGATIVE_GAMMA" || verdict.vixTermRatio > 1.0 || verdict.isNegativeVrp) {
    const drivers: string[] = [];
    if (verdict.netGammaRegime === "NEGATIVE_GAMMA") drivers.push("Negative Gamma positioning");
    if (verdict.vixTermRatio > 1.0) drivers.push("inverted VIX term structure");
    if (verdict.isNegativeVrp) drivers.push("elevated realized volatility");
    items.push(
      `**Fast two-way swings:** ${drivers.join(" + ")} means breakouts can accelerate quickly OR snap back hard and sweep stops on both sides. Don't chase extended candles mid-move.`
    );
  }

  if (verdict.blockingMagnet) {
    items.push(
      `**Nearby level in the way:** **${verdict.blockingMagnet.shortName}** at \`${verdict.blockingMagnet.price.toFixed(2)}\` sits only \`${Math.abs(verdict.blockingMagnet.distanceFromScreenshotPts).toFixed(1)} pts\` ahead — expect price to react or stall there, so consider taking partials before it.`
    );
  }

  if (verdict.volatilityScaledStop.status === "TOO_TIGHT" && verdict.stopDistancePts !== null) {
    items.push(
      `**Stop too tight:** Your \`${verdict.stopDistancePts.toFixed(1)} pt\` stop is smaller than normal 5-minute noise right now (\`${verdict.volatilityScaledStop.minPts.toFixed(1)}–${verdict.volatilityScaledStop.maxPts.toFixed(1)} pts\`), which risks getting tagged out before the real move.`
    );
  }

  if (verdict.nextRedNewsLabel && verdict.nextRedNewsLabel !== "None imminent") {
    items.push(
      `**Scheduled news:** ${verdict.nextRedNewsLabel} — spreads can widen and candles can spike violently right around the print.`
    );
  }

  if (verdict.sessionWindow === "NY_OPEN_0930_1000") {
    items.push(
      `**NY Open sweep window (09:30–09:42 ET):** Price frequently flushes through pre-market/overnight highs or lows during the first 10–12 minutes before reversing toward the real target.`
    );
  }

  if (journal.tiltWarning && journal.tiltReason) {
    items.push(`**Tilt check:** ${journal.tiltReason} Keep size light and wait for an A+ trigger.`);
  }

  if (items.length === 0) {
    items.push(
      `**Avoid mid-range entries:** Normal 5m noise is ~\`${verdict.volatilityScaledStop.recommendedPts.toFixed(0)} pts\` — wait for price to test a clear level rather than entering in the middle of the range.`
    );
  }

  return items;
}

/**
 * Formats a concise, unnumbered plain-English summary (no 1-5 numbered template).
 */
export function formatScalperCard5Lines(
  verdict: ScalpVerdictResult,
  journal: JournalQueryResult,
  chartState?: ExtractedChartState
): string {
  const spotDisplay = verdict.screenshotCurrentPrice.toFixed(2);
  const slPts = verdict.stopDistancePts ?? verdict.volatilityScaledStop.recommendedPts;
  const mnqRisk = Math.round(slPts * 2);
  const above1 = verdict.nearestLevelsAbove[0];
  const below1 = verdict.nearestLevelsBelow[0];

  const expectText =
    above1 && below1
      ? `Watch ${formatFriendlyLevelLine(above1)} on the upside vs ${formatFriendlyLevelLine(below1)} on the downside.`
      : above1
      ? `Next upside target/magnet: ${formatFriendlyLevelLine(above1)}.`
      : below1
      ? `Next downside floor/target: ${formatFriendlyLevelLine(below1)}.`
      : "Wait for a clean break out of the current consolidation.";

  const chartRead =
    chartState?.visualSummary ||
    `${formatSetupNamePlain(verdict.detectedSetupArchetype)}${chartState?.stratPatternRead ? ` (${chartState.stratPatternRead})` : ""} around \`${spotDisplay}\`.`;

  const warnings = buildPlainWarningsList(verdict, journal);
  const topWarning = warnings[0]?.replace(/\*\*([^:]+):\*\*\s*/, "$1: ") || "Wait for confirmation at a key level.";

  return [
    `**Verdict:** \`${formatSizeBadge(verdict)}\` · ${formatBiasHeadline(verdict)} @ \`${spotDisplay}\`${verdict.isStaleBackendFeed ? " *(anchored to your chart; backend feed delayed)*" : ""}`,
    `- **Chart Read:** ${chartRead}`,
    `- **What to Expect:** ${expectText}`,
    `- **Gameplan & Risk:** Risk ~\`${slPts.toFixed(1)} pts\` (-$${mnqRisk}/MNQ) | ${verdict.tradeManagement.tpRationale}`,
    `- **Be Careful For:** ${topWarning}`,
  ].join("\n");
}

/**
 * Deterministic plain-English Chart Breakdown + collapsed Show Quant Math fallback.
 */
export function buildChartBreakdownDeterministic(
  verdict: ScalpVerdictResult,
  journal: JournalQueryResult,
  chartState?: ExtractedChartState
): string {
  const spotDisplay = verdict.screenshotCurrentPrice.toFixed(2);
  const slPts = verdict.stopDistancePts ?? verdict.volatilityScaledStop.recommendedPts;
  const mnqRisk = Math.round(slPts * 2);
  const nqRisk = Math.round(slPts * 20);

  const aboveLevels = verdict.nearestLevelsAbove.slice(0, 2);
  const belowLevels = verdict.nearestLevelsBelow.slice(0, 2);

  const chartReadBullets: string[] = [];
  if (chartState?.visualSummary) {
    chartReadBullets.push(`- ${chartState.visualSummary}`);
  } else {
    chartReadBullets.push(
      `- Price on your chart is trading near \`${spotDisplay}\` (${verdict.liveBiasAtScreenshot.reason}).`
    );
  }
  if (chartState?.stratPatternRead) {
    chartReadBullets.push(`- **Price Action / Strat Read:** ${chartState.stratPatternRead}`);
  }
  if (verdict.setupState === "PENDING_LIMIT_ORDER" && verdict.entryPrice !== null) {
    chartReadBullets.push(
      `- **Pending Limit Order:** Waiting for a fill near \`${verdict.entryPrice.toFixed(2)}\` (${verdict.pullbackNeededToFillPts?.toFixed(1) ?? "?"} pts away from current price).`
    );
  } else if (verdict.setupState === "OPEN_POSITION" && verdict.entryPrice !== null) {
    chartReadBullets.push(
      `- **Open ${verdict.direction} Position:** Entered near \`${verdict.entryPrice.toFixed(2)}\` with stop ${verdict.stopLossPrice ? `at \`${verdict.stopLossPrice.toFixed(2)}\`` : "unmarked"}.`
    );
  }

  const expectBullets: string[] = [];
  if (aboveLevels.length > 0) {
    expectBullets.push(
      `- **If Buyers Take Control (Upside):** Watch for a hold/break higher toward ${aboveLevels.map(formatFriendlyLevelLine).join(" and then ")}.`
    );
  } else {
    expectBullets.push(
      `- **If Buyers Take Control (Upside):** Look for higher lows above \`${spotDisplay}\` targeting \`+${(slPts * 1.5).toFixed(0)} pts\`.`
    );
  }
  if (belowLevels.length > 0) {
    expectBullets.push(
      `- **If Sellers Push Lower (Downside):** Watch ${belowLevels.map(formatFriendlyLevelLine).join(" and ")} as the key bounce or breakdown zones.`
    );
  } else {
    expectBullets.push(
      `- **If Sellers Push Lower (Downside):** A break below nearby support opens a drop of ~\`${(slPts * 1.5).toFixed(0)} pts\`.`
    );
  }
  expectBullets.push(
    `- **Most Likely Path:** ${
      verdict.liveBiasAtScreenshot.direction === "NEUTRAL"
        ? "Choppy back-and-forth rotation between nearby support and resistance until one side cleanly breaks and holds."
        : verdict.netGammaRegime === "POSITIVE_GAMMA"
        ? "Controlled moves with mean-reversion bounces at key levels rather than runaway trending."
        : "Sharp directional bursts once a key level gives way, with quick pullbacks that test conviction."
    }`
  );

  const gameplanBullets: string[] = [
    `- **Entry & Patience:** ${
      verdict.sweepTrapRisk?.sweepSafeEntryHint
        ? verdict.sweepTrapRisk.sweepSafeEntryHint
        : verdict.setupState === "PENDING_LIMIT_ORDER"
        ? `Let your limit come to you — don't chase at market (\`${spotDisplay}\`).`
        : verdict.liveBiasAtScreenshot.direction === "NEUTRAL"
        ? "Stay patient and avoid trading the middle of the range. Wait for a sweep & reclaim of support/resistance or a clear 15m/5m break."
        : `Look for a pullback into ${
            verdict.retraceZones[0]
              ? formatFriendlyLevelLine(verdict.retraceZones[0])
              : "nearest support/VWAP"
          } rather than chasing.`
    }`,
    `- **Stop / Invalidation:** ${
      verdict.sweepTrapRisk?.sweepSafeStopHint
        ? verdict.sweepTrapRisk.sweepSafeStopHint
        : `Give the trade ~\`${slPts.toFixed(1)} pts\` of room (\`-$${mnqRisk}\` per MNQ / \`-$${nqRisk}\` per NQ), which matches current 5-minute volatility (\`${verdict.volatilityScaledStop.minPts.toFixed(0)}–${verdict.volatilityScaledStop.maxPts.toFixed(0)} pts\` normal swing).`
    }`,
    `- **Targets & Management:** ${verdict.tradeManagement.tpRationale} ${verdict.tradeManagement.breakevenCondition}`,
  ];

  const warningsBullets = buildPlainWarningsList(verdict, journal).map((w) => `- ${w}`);

  const tldrAction =
    verdict.verdictAction === "VETO"
      ? "Stand aside right now and let volatility/news settle before risking capital."
      : verdict.liveBiasAtScreenshot.direction === "NEUTRAL"
      ? `Wait for price to break out of the box or sweep ${belowLevels[0] ? `\`${belowLevels[0].price.toFixed(2)}\`` : "support"} / ${aboveLevels[0] ? `\`${aboveLevels[0].price.toFixed(2)}\`` : "resistance"} before entering (use half size if conditions stay choppy).`
      : `Stick to ${verdict.verdictAction === "HALF-SIZE" ? "half size (0.5x)" : "normal size"}, respect your \`${slPts.toFixed(1)} pt\` stop, and take partials at the first nearby magnet.`;

  const sections = [
    `**Verdict:** \`${formatSizeBadge(verdict)}\` · **${formatBiasHeadline(verdict)}** at \`${spotDisplay}\``,
    "",
    "## What Your Chart Shows",
    ...chartReadBullets,
    "",
    "## What to Expect",
    ...expectBullets,
    "",
    "## Gameplan",
    ...gameplanBullets,
    "",
    "## What to Be Careful For",
    ...warningsBullets,
    "",
    "## TL;DR",
    `- **Bias:** ${formatBiasHeadline(verdict)} (\`${formatSizeBadge(verdict)}\`)`,
    `- **Key Levels:** ${aboveLevels[0] ? `Above \`${aboveLevels[0].price.toFixed(2)}\` (${aboveLevels[0].shortName})` : "No close overhead magnet"} · ${belowLevels[0] ? `Below \`${belowLevels[0].price.toFixed(2)}\` (${belowLevels[0].shortName})` : "No close floor below"}`,
    `- **Action Right Now:** ${tldrAction}`,
    "",
    formatQuantMathBlock(verdict, journal, chartState),
  ];

  return sections.join("\n");
}

/**
 * Deterministic renderer for unit tests and rate-limit fallback.
 * Always renders clean plain-English sections + collapsed Show Quant Math (no 1-5 numbered card).
 */
export function renderScalperCardDeterministic(
  verdict: ScalpVerdictResult,
  journal: JournalQueryResult,
  _mode: ChatMode,
  chartState?: ExtractedChartState
): { text: string; maxOutputTokens: number; lineCount: number } {
  const breakdown = buildChartBreakdownDeterministic(verdict, journal, chartState);
  return {
    text: breakdown,
    maxOutputTokens: 1600,
    lineCount: breakdown.split("\n").length,
  };
}

/**
 * Step 4: Streams a natural, direct plain-English response grounded in the chart screenshot,
 * the user's specific question, and MinBook's deterministic quant metrics.
 */
export function renderScalperCardStream(params: {
  apiKey: string;
  mode: ChatMode;
  verdict: ScalpVerdictResult;
  journal: JournalQueryResult;
  systemPrompt: string;
  messages: ModelMessage[];
  chartState?: ExtractedChartState;
  modelId?: string;
}) {
  const google = createGoogle({ apiKey: params.apiKey });
  const modelToUse = params.modelId || CHAT_MODEL_ID;
  const slPts = params.verdict.stopDistancePts ?? params.verdict.volatilityScaledStop.recommendedPts;
  const aboveStr =
    params.verdict.nearestLevelsAbove
      .slice(0, 3)
      .map((l) => `${l.shortName} ${l.price.toFixed(2)} (+${l.distanceFromScreenshotPts.toFixed(1)} pts)`)
      .join(", ") || "None nearby";
  const belowStr =
    params.verdict.nearestLevelsBelow
      .slice(0, 3)
      .map((l) => `${l.shortName} ${l.price.toFixed(2)} (${l.distanceFromScreenshotPts.toFixed(1)} pts)`)
      .join(", ") || "None nearby";
  const warningsStr = buildPlainWarningsList(params.verdict, params.journal).join("\n");

  const groundingBlock = `## GROUNDED CHART & MARKET DATA (ANCHORED TO LIVE SCREENSHOT PRICE ${params.verdict.screenshotCurrentPrice.toFixed(2)})
- **Verdict & Size:** ${formatSizeBadge(params.verdict)} | ${formatBiasHeadline(params.verdict)}
- **Setup / State:** ${params.verdict.setupState} | ${formatSetupNamePlain(params.verdict.detectedSetupArchetype)}
- **Visual Chart Notes:** ${params.chartState?.visualSummary || "Read directly from the attached screenshot."}
- **Strat Read:** ${params.chartState?.stratPatternRead || "Analyze candles directly from the screenshot."}
- **Backend Feed Status:** MinBook quote ${params.verdict.minBookQuotePrice.toFixed(2)} (delta ${params.verdict.feedDeltaPts >= 0 ? "+" : ""}${params.verdict.feedDeltaPts.toFixed(1)} pts, ${params.verdict.isStaleBackendFeed ? `STALE ${params.verdict.feedLagSeconds}s — 1m flow suppressed` : params.verdict.quoteStaleness})
- **Nearest Levels Above Spot:** ${aboveStr}
- **Nearest Levels Below Spot:** ${belowStr}
- **Blocking Magnet Ahead:** ${params.verdict.blockingMagnet ? `${params.verdict.blockingMagnet.shortName} at ${params.verdict.blockingMagnet.price.toFixed(2)} (${Math.abs(params.verdict.blockingMagnet.distanceFromScreenshotPts).toFixed(1)} pts away)` : "None"}
- **Pre-Sweep & Stop Trap Check:** ${params.verdict.sweepTrapRisk?.stopAtLiquidityPool || params.verdict.sweepTrapRisk?.earlyPreSweepRisk ? `${params.verdict.sweepTrapRisk.sweepSafeEntryHint || ""} ${params.verdict.sweepTrapRisk.sweepSafeStopHint || ""}`.trim() : "Clear — stop is not parked inside an unswept liquidity pool."}
- **Stop & Dollar Risk:** Recommended stop room ~${slPts.toFixed(1)} pts (~$${Math.round(slPts * 2)}/MNQ, ~$${Math.round(slPts * 20)}/NQ) | Normal 5m noise window: ${params.verdict.volatilityScaledStop.minPts.toFixed(1)}–${params.verdict.volatilityScaledStop.maxPts.toFixed(1)} pts (${params.verdict.volatilityScaledStop.status})
- **Management & Exit (${params.verdict.accountDrawdownMode}):** ${params.verdict.tradeManagement.tpRationale} | Break-even: ${params.verdict.tradeManagement.breakevenCondition}
- **Next Red News:** ${params.verdict.nextRedNewsLabel}
- **Key Risks / Warnings:**
${warningsStr}
- **Journal Precedents:** ${params.journal.matchedCount > 0 ? `${params.journal.matchedCount} matched trades (${params.journal.shrunkWinRatePct.toFixed(1)}% WR, ${params.journal.avgRealizedR >= 0 ? "+" : ""}${params.journal.avgRealizedR.toFixed(2)}R EV): ${JSON.stringify(params.journal.relevantTrades)}` : "No matching logged trades yet (DO NOT output 'n=0' or 'Past Note: No note logged')."}${params.journal.tiltWarning && params.journal.tiltReason ? `\n- **Tilt Alert:** ${params.journal.tiltReason}` : ""}`;

  const breakdownInstructions = `${STATIC_SCALP_SYSTEM_PREFIX}

${params.systemPrompt}

${groundingBlock}

You are talking directly to the trader. Look at their uploaded chart screenshot AND read their message carefully.

HOW TO RESPOND:
1. **Answer their exact question directly and naturally first.** For example, if they ask *"do I wait for a stop hunt or retrace?"*, *"should I short here?"*, or *"hold or take profit?"*, start immediately with a clear, direct answer grounded in their chart, the session timing, and key levels — don't ignore their question or force them to read boilerplate first.
2. **Never output a numbered 1-2-3-4-5 summary card.** Write like a sharp, calm trading partner in normal, readable plain English.
3. After answering their question (or if they asked generally for a plan/breakdown of the chart), concisely cover the practical things they need so they know what to expect and what to watch out for:
   - **What to Expect:** The realistic upside & downside paths with exact price levels in backticks (e.g., \`27,200.50\`).
   - **Gameplan & Risk:** Where to be patient/enter, realistic stop room (\`pts\` and \`$/MNQ\` / \`$/NQ\`), and how to manage targets/partials/break-even.
   - **What to Be Careful For:** Plain-English risks right now (fast two-way moves, nearby blocking levels, upcoming open/news timing, tight stops, or feed lag).
   - End with a crisp **\`## TL;DR\`** (2 short bullets + **\`Action Right Now:\`**).
4. **Style rules:**
   - Keep it scannable and concise (~150–260 words unless they ask for more detail).
   - Put backticks around prices, point distances, and key status tags so numbers pop visually.
   - NEVER use quant jargon ("Double-Barrier Edge", "Diurnal Stretch", "whipsaw", "NEUTRAL UNKNOWN", "INTRADAY_UNREALIZED", or "n=0 • Past Note: No note logged").
   - Do NOT include a Quant Math table or HTML comments — the UI appends a collapsed "Show Quant Math" drawer automatically below your reply.`;

  return streamText({
    model: google(modelToUse),
    maxRetries: 0,
    instructions: breakdownInstructions,
    messages: params.messages,
    maxOutputTokens: 1400,
    providerOptions: getGoogleThinkingOptions(modelToUse),
  });
}

/**
 * Pure TypeScript deterministic responder used automatically whenever Gemini hits 429 / quota
 * so text-only planning, holiday, regime, level, and journal queries NEVER fail with a dead error.
 */
export function buildDeterministicAssistantReply(params: {
  userText: string;
  snapshot: ChatMarketContextSnapshot;
  journal?: JournalQueryResult;
}): string {
  const { userText, snapshot, journal } = params;
  const lower = (userText || "").toLowerCase();
  const schedule = snapshot.session.upcomingSchedule || [];
  const holidaysOrHalfDays = schedule.filter(
    (d) => d.status === "HOLIDAY" || d.status === "HALF_DAY"
  );
  const events = snapshot.upcomingEvents || [];
  const vol = snapshot.volatilityAndMacro;

  const asksAboutSchedule =
    /\b(thurs|thursday|fri|friday|mon|tues|wed|week|tomorrow|holiday|thanksgiving|worth trading|should i trade|news|calendar)\b/i.test(
      lower
    );

  const lines: string[] = [];

  if (asksAboutSchedule && holidaysOrHalfDays.length > 0) {
    const summaryParts = holidaysOrHalfDays.map(
      (d) => `- **${d.weekday} (${d.date}) [${d.status}]:** ${d.note}`
    );
    lines.push(
      `## Schedule & Holiday Check (${snapshot.session.currentETDateTime || snapshot.session.targetTradeDate})`
    );
    lines.push(...summaryParts);
    if (events.length > 0) {
      lines.push("");
      lines.push("## Upcoming US Releases");
      for (const ev of events.slice(0, 5)) {
        lines.push(
          `- **${ev.date} ${ev.timeET}** [\`${ev.folderColor}\`]: ${ev.event}${ev.forecast ? ` (fcst \`${ev.forecast}\`)` : ""}`
        );
      }
    }
  } else {
    lines.push(
      `**Quick Read:** **${snapshot.instrument}** at \`${snapshot.quote.price.toFixed(2)}\` · \`${snapshot.quote.source}\` \`${snapshot.quote.stalenessBadge}\``
    );
  }

  lines.push("");
  lines.push("## What to Expect & Volatility");
  const termNote =
    vol.termRatio > 1.0
      ? `Near-term volatility is elevated (VIX/VIX3M at \`${vol.termRatio.toFixed(2)}\`), so expect sharper two-way swings and stop sweeps around key levels.`
      : `Volatility term structure is normal (VIX/VIX3M at \`${vol.termRatio.toFixed(2)}\`, ${vol.termStructureRegime}).`;
  lines.push(`- ${termNote}`);
  if (snapshot.gex.available) {
    const gexPlain =
      snapshot.gex.netGammaRegime === "NEGATIVE_GAMMA"
        ? "Negative Gamma (moves tend to accelerate once levels break)"
        : snapshot.gex.netGammaRegime === "POSITIVE_GAMMA"
        ? "Positive Gamma (moves tend to bounce and mean-revert between levels)"
        : snapshot.gex.netGammaRegime;
    lines.push(
      `- **Options Positioning:** ${gexPlain} · Pivot \`${snapshot.gex.gammaFlipNq}\` · Resistance \`${snapshot.gex.callWallNq}\` · Support \`${snapshot.gex.putWallNq}\`.`
    );
  }

  const topAbove = snapshot.keyLevels
    .filter((l) => l.distancePoints > 0)
    .sort((a, b) => a.distancePoints - b.distancePoints)
    .slice(0, 3);
  const topBelow = snapshot.keyLevels
    .filter((l) => l.distancePoints <= 0)
    .sort((a, b) => b.distancePoints - a.distancePoints)
    .slice(0, 3);

  lines.push("");
  lines.push("## Key Levels to Watch");
  if (topAbove.length > 0) {
    lines.push(
      `- **Above Spot:** ${topAbove.map((l) => `${l.shortName} \`${l.price.toFixed(2)}\` (+\`${l.distancePoints.toFixed(1)}\`)`).join(" · ")}`
    );
  }
  if (topBelow.length > 0) {
    lines.push(
      `- **Below Spot:** ${topBelow.map((l) => `${l.shortName} \`${l.price.toFixed(2)}\` (\`${l.distancePoints.toFixed(1)}\`)`).join(" · ")}`
    );
  }

  if (journal && journal.overallTotalTrades > 0) {
    lines.push("");
    lines.push("## Your Journal Check");
    lines.push(
      `- ${journal.overallTotalTrades} logged trades (\`${journal.overallWinRatePct.toFixed(1)}%\` overall WR)${journal.tiltWarning ? ` — **Careful:** ${journal.tiltReason}` : "."}`
    );
  }

  lines.push("");
  lines.push("## TL;DR");
  if (asksAboutSchedule && holidaysOrHalfDays.length > 0) {
    lines.push(
      `- **Action Right Now:** Skip full-holiday sessions, treat half-days as thin-liquidity / chop-prone (0.5x size only on an A+ \`09:34–09:48 ET\` sweep & reclaim), and wait for volatility to cool before sizing up.`
    );
  } else {
    lines.push(
      `- **Action Right Now:** ${snapshot.regime.riskMultiplier === 0 ? "Stand aside / protect capital while volatility is stressed." : snapshot.regime.singleTradeDirective}`
    );
  }

  lines.push("");
  lines.push(
    `_Served deterministically by MinBook Quant Engine (Gemini free-tier quota limit active)._`
  );

  return lines.join("\n");
}

/**
 * Convenience helper to run Steps 2 + 3 synchronously for text-only or fallback scenarios.
 */
export async function runDeterministicScalpAnalysis(params: {
  chartState: ExtractedChartState;
  snapshot: ChatMarketContextSnapshot;
  accountProfile: ScalpAccountProfile;
  userId: string;
}): Promise<{ verdict: ScalpVerdictResult; journal: JournalQueryResult }> {
  const verdict = computeScalpVerdict(
    params.chartState,
    params.snapshot,
    params.accountProfile
  );
  const journal = await queryPersonalJournal({
    setupArchetype: verdict.detectedSetupArchetype,
    gexRegime: verdict.netGammaRegime,
    playbookArchetype: params.snapshot.regime.archetype,
    sessionWindow: verdict.sessionWindow,
    sessionStreak: params.accountProfile.sessionStreak,
    userId: params.userId,
  });
  return { verdict, journal };
}
