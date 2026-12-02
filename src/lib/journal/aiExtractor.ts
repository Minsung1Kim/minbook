import { JournalAiMetrics } from "@/types/app";
import type { DetectedChartBox } from "./chartBoxDetector";

function toFiniteNumber(val: unknown): number | null {
  if (typeof val === "number" && Number.isFinite(val)) return val;
  if (typeof val === "string") {
    const cleaned = val.replace(/[$,\s]/g, "").trim();
    if (!cleaned) return null;
    const parsed = Number(cleaned);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function snapQuarter(n: number): number {
  return Math.round(n * 4) / 4;
}

/**
 * Normalizes Gemini Vision chart extraction output into clean, consistent trade metrics:
 * - Entry: [time]
 * - Direction: BULLISH (LONG) / BEARISH (SHORT)
 * - SL: [pts and price]
 * - TP: [pts and price]
 *
 * When pixel-level TradingView/Hyperprop green+red R:R box geometry is provided,
 * enforces the detected direction and reconciles misread internal pills (such as FVG lines)
 * against the true pixel proportion between outer TP and SL bounds.
 */
export function normalizeExtractedJournalMetrics(
  raw: Record<string, unknown> | null | undefined,
  geometryHint?: Partial<DetectedChartBox> | null
): JournalAiMetrics {
  const obj = raw || {};
  const rawDir = String(obj.direction || obj.bias || "").toUpperCase();

  let direction: JournalAiMetrics["direction"] = "UNKNOWN";
  let biasLabel = "UNKNOWN";
  if (geometryHint?.direction === "LONG" || rawDir.includes("LONG") || rawDir.includes("BULL")) {
    direction = "LONG";
    biasLabel = "BULLISH (LONG)";
  } else if (
    geometryHint?.direction === "SHORT" ||
    rawDir.includes("SHORT") ||
    rawDir.includes("BEAR")
  ) {
    direction = "SHORT";
    biasLabel = "BEARISH (SHORT)";
  }
  if (geometryHint?.direction === "LONG") {
    direction = "LONG";
    biasLabel = "BULLISH (LONG)";
  } else if (geometryHint?.direction === "SHORT") {
    direction = "SHORT";
    biasLabel = "BEARISH (SHORT)";
  }

  let entryPrice = toFiniteNumber(obj.entryPrice);
  let stopPrice = toFiniteNumber(obj.stopPrice);
  let targetPrice = toFiniteNumber(obj.targetPrice);

  if (entryPrice !== null && entryPrice <= 0) entryPrice = null;
  if (stopPrice !== null && stopPrice <= 0) stopPrice = null;
  if (targetPrice !== null && targetPrice <= 0) targetPrice = null;

  // Infer LONG vs SHORT from SL / TP relative to Entry if direction wasn't explicit
  if (direction === "UNKNOWN" && entryPrice !== null) {
    if (
      (targetPrice !== null && targetPrice > entryPrice) ||
      (stopPrice !== null && stopPrice < entryPrice)
    ) {
      direction = "LONG";
      biasLabel = "BULLISH (LONG)";
    } else if (
      (targetPrice !== null && targetPrice < entryPrice) ||
      (stopPrice !== null && stopPrice > entryPrice)
    ) {
      direction = "SHORT";
      biasLabel = "BEARISH (SHORT)";
    }
  }

  // Enforce outer-bound monotonicity for explicit LONG / SHORT boxes
  if (stopPrice !== null && targetPrice !== null) {
    if (direction === "LONG" && targetPrice < stopPrice) {
      const tmp = targetPrice;
      targetPrice = stopPrice;
      stopPrice = tmp;
    } else if (direction === "SHORT" && stopPrice < targetPrice) {
      const tmp = targetPrice;
      targetPrice = stopPrice;
      stopPrice = tmp;
    }
  }

  let stopPts = toFiniteNumber(obj.stopPts);
  let tpPts = toFiniteNumber(obj.tpPts);

  if (entryPrice !== null && stopPrice !== null) {
    stopPts = round2(Math.abs(entryPrice - stopPrice));
  } else if (stopPts !== null) {
    stopPts = round2(Math.abs(stopPts));
  }

  if (entryPrice !== null && targetPrice !== null) {
    tpPts = round2(Math.abs(targetPrice - entryPrice));
  } else if (tpPts !== null) {
    tpPts = round2(Math.abs(tpPts));
  }

  // Pixel-geometry reconciliation guard: if Gemini latched onto an internal FVG/support line
  // while outer TP/SL bounds are clean, snap entryPrice to the exact pixel seam ratio.
  let geometryReconciled = false;
  const pixelRR =
    geometryHint && typeof geometryHint.pixelRR === "number" && geometryHint.pixelRR > 0.1
      ? geometryHint.pixelRR
      : null;

  if (
    pixelRR !== null &&
    (direction === "LONG" || direction === "SHORT") &&
    targetPrice !== null &&
    stopPrice !== null
  ) {
    const span = Math.abs(targetPrice - stopPrice);
    if (span > 5) {
      const lo = Math.min(stopPrice, targetPrice);
      const hi = Math.max(stopPrice, targetPrice);
      const outsideBounds = entryPrice === null || entryPrice <= lo || entryPrice >= hi;
      const geminiRatio =
        stopPts !== null && stopPts > 0 && tpPts !== null && tpPts > 0 ? tpPts / stopPts : null;
      const ratioMismatch =
        geminiRatio === null || Math.abs(geminiRatio - pixelRR) / pixelRR > 0.2;

      if (outsideBounds || ratioMismatch) {
        const redFrac = 1 / (1 + pixelRR);
        const computedStopPts = snapQuarter(span * redFrac);
        if (computedStopPts > 0 && computedStopPts < span) {
          entryPrice =
            direction === "LONG"
              ? round2(stopPrice + computedStopPts)
              : round2(stopPrice - computedStopPts);
          stopPts = round2(Math.abs(entryPrice - stopPrice));
          tpPts = round2(Math.abs(targetPrice - entryPrice));
          geometryReconciled = true;
        }
      }
    }
  }

  let rrRatio: number | null = null;
  if (stopPts !== null && stopPts > 0 && tpPts !== null && tpPts > 0) {
    rrRatio = round2(tpPts / stopPts);
  } else {
    const rawRR = toFiniteNumber(obj.rrRatio ?? obj.riskReward ?? obj.riskRewardRatio);
    if (rawRR !== null && rawRR > 0 && rawRR < 100) {
      rrRatio = round2(rawRR);
    }
  }

  const pnlDollarsRaw = toFiniteNumber(obj.pnlDollars);
  const pnlDollars = pnlDollarsRaw !== null ? round2(pnlDollarsRaw) : null;

  const rawOverlay = String(obj.overlayColor || "").toUpperCase();
  const overlayColor: JournalAiMetrics["overlayColor"] =
    rawOverlay === "GREEN" || rawOverlay === "RED"
      ? rawOverlay
      : pnlDollars !== null
      ? pnlDollars >= 0
        ? "GREEN"
        : "RED"
      : "UNKNOWN";

  const rawConf = String(obj.confidence || "").toUpperCase();
  const confidence: JournalAiMetrics["confidence"] =
    rawConf === "HIGH" || rawConf === "MEDIUM" || rawConf === "LOW" ? rawConf : "MEDIUM";

  const entryTimeET = String(obj.entryTimeET || obj.entryTime || "")
    .trim()
    .slice(0, 32);

  let summary = obj.summary ? String(obj.summary).slice(0, 220) : undefined;
  if (geometryReconciled && entryPrice !== null && stopPts !== null && tpPts !== null && rrRatio !== null) {
    const dirWord = direction === "LONG" ? "Long" : "Short";
    const timePart = entryTimeET ? ` at ${entryTimeET}` : "";
    summary = `${dirWord}${timePart} from ${entryPrice.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} with ${stopPts} pt SL (${stopPrice?.toFixed(2)}), ${tpPts} pt TP (${targetPrice?.toFixed(2)}), 1:${rrRatio} R:R.`;
  }

  return {
    entryTimeET: entryTimeET || undefined,
    direction,
    biasLabel,
    entryPrice: entryPrice !== null ? round2(entryPrice) : null,
    stopPrice: stopPrice !== null ? round2(stopPrice) : null,
    stopPts,
    targetPrice: targetPrice !== null ? round2(targetPrice) : null,
    tpPts,
    rrRatio,
    pnlDollars,
    overlayColor,
    confidence,
    rawText: obj.rawText ? String(obj.rawText).slice(0, 120) : undefined,
    summary,
    analyzedAt: new Date().toISOString(),
    extractorVersion: 2,
  };
}
