import {
  OHLCVBar,
  KeyLevel,
  SessionMetrics,
  LTFTradeCard,
  ReachabilityTarget,
  HTFDemotedLevel,
  PropProfile,
  EconomicEvent,
  Layer1RiskGates,
  Layer2DirectionalScore
} from "@/types/market";
import { computeDetailedRiskPlan } from "../risk/sizing";
import { checkTier1NewsBlackout } from "../market/economicCalendar";
import { getBarETParts } from "../market/levels";
import { getCMESessionInfo, getETParts } from "../market/sessionClock";

/**
 * Standard Normal Cumulative Distribution Function (Rational approximation, error < 1.5e-7)
 */
export function normalCdf(x: number): number {
  if (x < -8) return 0;
  if (x > 8) return 1;
  const a1 = 0.254829592;
  const a2 = -0.284496736;
  const a3 = 1.421413741;
  const a4 = -1.453152027;
  const a5 = 1.061405429;
  const p = 0.3275911;

  const sign = x < 0 ? -1 : 1;
  const absX = Math.abs(x) / Math.sqrt(2);
  const t = 1.0 / (1.0 + p * absX);
  const y = 1.0 - (((((a5 * t + a4) * t) + a3) * t + a2) * t + a1) * t * Math.exp(-absX * absX);
  return 0.5 * (1.0 + sign * y);
}

/**
 * Computes Brownian motion first-passage touch probability (legacy single-barrier reference):
 * P(max_{0<=s<=t} W_s >= d) = 2 * (1 - Phi(d / (sigma_15m * sqrt(t / 15))))
 * Parameter: sigma_15m_post = 0.50 * ATR_Open_15m
 */
export function computeBrownianTouchProbability(
  distancePts: number,
  horizonMinutes: 5 | 10 | 15,
  atrOpen15m: number
): number {
  if (distancePts <= 0) return 1.0;
  const safeAtr = Math.max(10, atrOpen15m);
  const sigma15m = 0.5 * safeAtr;
  const sigmaT = sigma15m * Math.sqrt(horizonMinutes / 15);
  if (sigmaT <= 0) return 0;

  const z = distancePts / sigmaT;
  const cdf = normalCdf(z);
  const touchProb = Math.min(1.0, Math.max(0.0, 2 * (1 - cdf)));
  return Math.round(touchProb * 1000) / 1000;
}

export interface DoubleBarrierParams {
  tpPts: number;
  slPts: number;
  horizonMinutes: number;
  atrOpen15m: number;
  driftPtsPerMin?: number;
}

/**
 * Computes stop-constrained absorbing double-barrier hit probability:
 * P(hit +TP before hitting -SL within horizonMinutes).
 * Uses a fast 1D spatial lattice Markov solver with sub-step barrier absorption
 * over [-SL, +TP] and regime-calibrated drift (0 on CAUTION regimes).
 */
export function computeDoubleBarrierHitProbability(params: DoubleBarrierParams): number {
  const { tpPts, slPts, horizonMinutes, atrOpen15m, driftPtsPerMin = 0 } = params;
  if (tpPts <= 0) return 1.0;
  if (slPts <= 0 || horizonMinutes <= 0) return 0.0;

  const safeAtr = Math.max(10, atrOpen15m);
  const sigma1m = (0.5 * safeAtr) / Math.sqrt(15);
  if (sigma1m <= 0) return 0.0;

  const subSteps = 4; // 15-second sub-steps for accurate barrier absorption
  const nSteps = Math.max(1, Math.round(horizonMinutes * subSteps));
  const dt = horizonMinutes / nSteps;
  const sig = sigma1m * Math.sqrt(dt);
  const mu = driftPtsPerMin * dt;

  const M = 44; // interior spatial grid points between -SL and +TP
  const span = tpPts + slPts;
  const dx = span / (M + 1);

  let p = new Float64Array(M);
  const startIdxFloat = slPts / dx - 1;
  const j0 = Math.max(0, Math.min(M - 1, Math.floor(startIdxFloat)));
  const j1 = Math.max(0, Math.min(M - 1, j0 + 1));
  const w1 = Math.max(0, Math.min(1, startIdxFloat - j0));
  p[j0] += 1 - w1;
  if (j1 !== j0) p[j1] += w1;

  const trans: Float64Array[] = new Array(M);
  const hitRow = new Float64Array(M);

  for (let j = 0; j < M; j++) {
    const xj = -slPts + (j + 1) * dx;
    hitRow[j] = 1 - normalCdf((tpPts - xj - mu) / sig);
    const row = new Float64Array(M);
    for (let k = 0; k < M; k++) {
      const lo = -slPts + (k + 0.5) * dx;
      const hi = -slPts + (k + 1.5) * dx;
      const cHi =
        k === M - 1 ? normalCdf((tpPts - xj - mu) / sig) : normalCdf((hi - xj - mu) / sig);
      const cLo =
        k === 0 ? normalCdf((-slPts - xj - mu) / sig) : normalCdf((lo - xj - mu) / sig);
      row[k] = Math.max(0, cHi - cLo);
    }
    trans[j] = row;
  }

  let hitTP = 0;
  for (let s = 0; s < nSteps; s++) {
    const next = new Float64Array(M);
    for (let j = 0; j < M; j++) {
      const pj = p[j];
      if (pj < 1e-12) continue;
      hitTP += pj * hitRow[j];
      const row = trans[j];
      for (let k = 0; k < M; k++) {
        next[k] += pj * row[k];
      }
    }
    p = next;
  }

  const clamped = Math.min(1.0, Math.max(0.0, hitTP));
  return Math.round(clamped * 10000) / 10000;
}

export interface VolatilityScaledStopRange {
  minPts: number;
  maxPts: number;
  recommendedPts: number;
  atr5mDiurnalPts: number;
}

/**
 * Spot- and diurnal-ATR-scaled stop sanity range:
 * clip(0.35 * atr5mDiurnal, 0.0004 * spot, 0.0012 * spot)
 */
export function computeVolatilityScaledStopRange(
  spot: number,
  atr5mDiurnal: number
): VolatilityScaledStopRange {
  const safeSpot = spot > 100 ? spot : 25000;
  const safeAtr5m = atr5mDiurnal > 1 ? atr5mDiurnal : 30;
  const minPts = Math.round(0.0004 * safeSpot * 10) / 10;
  const maxPts = Math.round(0.0012 * safeSpot * 10) / 10;
  const rawIdeal = Math.round(0.35 * safeAtr5m * 10) / 10;
  const recommendedPts = Math.max(minPts, Math.min(maxPts, rawIdeal));
  return {
    minPts,
    maxPts,
    recommendedPts,
    atr5mDiurnalPts: Math.round(safeAtr5m * 10) / 10,
  };
}

export interface EvaluateLTFExecutionParams {
  m1Bars: OHLCVBar[];
  currentPrice: number;
  atrOpen15m: number;
  metrics: SessionMetrics;
  layer1?: Layer1RiskGates;
  layer2?: Layer2DirectionalScore;
  keyLevels?: KeyLevel[];
  propProfile?: PropProfile;
  events?: EconomicEvent[];
  forcedTimeET?: { hour: number; minute: number }; // For deterministic backtests
}

/**
 * Computes rolling True Range ATR across 1-minute bars.
 */
export function computeRolling1mAtr(m1Bars: OHLCVBar[], period: number = 14): number {
  if (m1Bars.length === 0) return 4.0;
  const slice = m1Bars.slice(-(period + 1));
  if (slice.length === 1) {
    return Math.max(1.0, slice[0].high - slice[0].low);
  }
  const trs: number[] = [];
  for (let i = 1; i < slice.length; i++) {
    const prevClose = slice[i - 1].close;
    const b = slice[i];
    const tr = Math.max(b.high - b.low, Math.abs(b.high - prevClose), Math.abs(b.low - prevClose));
    if (Number.isFinite(tr) && tr > 0) trs.push(tr);
  }
  if (trs.length === 0) return 4.0;
  const avg = trs.reduce((s, v) => s + v, 0) / trs.length;
  return Math.round(Math.max(1.0, avg) * 100) / 100;
}

/**
 * Detects the most recent unmitigated 3-candle 1m Fair Value Gap (FVG) aligned with direction.
 */
export function detectLatest1mFvg(
  m1Bars: OHLCVBar[],
  direction: "LONG" | "SHORT"
): { low: number; high: number } | null {
  if (m1Bars.length < 4) return null;
  const recent = m1Bars.slice(-24);
  for (let i = recent.length - 1; i >= 2; i--) {
    const c1 = recent[i - 2];
    const c3 = recent[i];
    if (direction === "LONG" && c3.low > c1.high + 0.5) {
      const fvgLow = c1.high;
      const fvgHigh = c3.low;
      // Verify gap hasn't been completely filled by subsequent bars
      const after = recent.slice(i + 1);
      const mitigated = after.some((b) => b.low <= fvgLow);
      if (!mitigated) {
        return { low: Math.round(fvgLow * 100) / 100, high: Math.round(fvgHigh * 100) / 100 };
      }
    }
    if (direction === "SHORT" && c3.high < c1.low - 0.5) {
      const fvgLow = c3.high;
      const fvgHigh = c1.low;
      const after = recent.slice(i + 1);
      const mitigated = after.some((b) => b.high >= fvgHigh);
      if (!mitigated) {
        return { low: Math.round(fvgLow * 100) / 100, high: Math.round(fvgHigh * 100) / 100 };
      }
    }
  }
  return null;
}

/**
 * Evaluates all-day 1-minute intraday execution context outside the 09:30–10:00 ET opening bell window.
 */
function evaluateAllDay1mExecution(params: {
  m1Bars: OHLCVBar[];
  currentPrice: number;
  atrOpen15m: number;
  metrics: SessionMetrics;
  layer1?: Layer1RiskGates;
  layer2?: Layer2DirectionalScore;
  keyLevels: KeyLevel[];
  propProfile?: PropProfile;
  blackoutCheck: ReturnType<typeof checkTier1NewsBlackout>;
}): LTFTradeCard {
  const {
    m1Bars,
    currentPrice,
    atrOpen15m,
    metrics,
    layer1,
    layer2,
    keyLevels,
    propProfile,
    blackoutCheck
  } = params;

  const sessionInfo = getCMESessionInfo();
  const atr1m = computeRolling1mAtr(m1Bars, 14);
  const effectiveAtr15m = Math.max(12.0, Math.min(atrOpen15m * 1.15, Math.round(atr1m * Math.sqrt(15) * 10) / 10));
  const stopRange = computeVolatilityScaledStopRange(currentPrice, Math.max(10, atr1m * Math.sqrt(5)));
  const stopBuffer = Math.max(2.0, Math.round(0.35 * atr1m * 10) / 10);

  let direction: "LONG" | "SHORT" =
    layer2?.direction === "BULLISH"
      ? "LONG"
      : layer2?.direction === "BEARISH"
      ? "SHORT"
      : currentPrice >= metrics.sessionVwap
      ? "LONG"
      : "SHORT";

  // Rolling 35-bar 1m window for swing impulse & recent sweep detection
  const recent1m = m1Bars.slice(-35);
  const impulseSlice = recent1m.slice(0, Math.max(1, recent1m.length - 3));
  const last8Bars = recent1m.slice(-8);

  const swingHigh30 =
    impulseSlice.length > 0 ? Math.max(...impulseSlice.map((b) => b.high)) : currentPrice + atr1m * 3;
  const swingLow30 =
    impulseSlice.length > 0 ? Math.min(...impulseSlice.map((b) => b.low)) : currentPrice - atr1m * 3;

  // Active intraday liquidity pools to check for 1m Sweep + MSS Reversal
  const liquidityWatch: number[] = [
    metrics.onh,
    metrics.onl,
    metrics.sessionVwap,
    metrics.pdh,
    metrics.pdl,
    swingHigh30,
    swingLow30
  ];
  if (metrics.asiaHigh) liquidityWatch.push(metrics.asiaHigh);
  if (metrics.asiaLow) liquidityWatch.push(metrics.asiaLow);
  if (metrics.londonHigh) liquidityWatch.push(metrics.londonHigh);
  if (metrics.londonLow) liquidityWatch.push(metrics.londonLow);

  let isSweepMssReversal = false;
  let sweepLevel = 0;
  let sweepExtreme = 0;

  // Check Bullish 1m Sweep + MSS Reversal
  for (const lvl of liquidityWatch) {
    if (!lvl || !Number.isFinite(lvl) || Math.abs(lvl - currentPrice) > Math.max(45, effectiveAtr15m * 1.5)) {
      continue;
    }
    const sweptIdx = last8Bars.findIndex((b) => b.low < lvl - 0.5 && b.high >= lvl - atr1m * 2);
    if (sweptIdx >= 0 && sweptIdx < last8Bars.length - 1) {
      const sub = last8Bars.slice(sweptIdx);
      const lowest = Math.min(...sub.map((b) => b.low));
      const disp = sub.slice(1).find((b) => b.close > lvl && b.close > b.open);
      if (disp) {
        isSweepMssReversal = true;
        direction = "LONG";
        sweepLevel = lvl;
        sweepExtreme = lowest;
        break;
      }
    }
  }

  // Check Bearish 1m Sweep + MSS Reversal
  if (!isSweepMssReversal) {
    for (const lvl of liquidityWatch) {
      if (!lvl || !Number.isFinite(lvl) || Math.abs(lvl - currentPrice) > Math.max(45, effectiveAtr15m * 1.5)) {
        continue;
      }
      const sweptIdx = last8Bars.findIndex((b) => b.high > lvl + 0.5 && b.low <= lvl + atr1m * 2);
      if (sweptIdx >= 0 && sweptIdx < last8Bars.length - 1) {
        const sub = last8Bars.slice(sweptIdx);
        const highest = Math.max(...sub.map((b) => b.high));
        const disp = sub.slice(1).find((b) => b.close < lvl && b.close < b.open);
        if (disp) {
          isSweepMssReversal = true;
          direction = "SHORT";
          sweepLevel = lvl;
          sweepExtreme = highest;
          break;
        }
      }
    }
  }

  const fvgZone = detectLatest1mFvg(m1Bars, direction);
  const archetype: LTFTradeCard["archetype"] = isSweepMssReversal
    ? "SWEEP_MSS_REVERSAL"
    : "RETRACE_CONTINUATION";

  let entryZone = { low: currentPrice - 2, high: currentPrice + 2, mid: currentPrice };
  let stopLoss = 0;
  let stopPts = stopRange.recommendedPts;

  if (isSweepMssReversal) {
    if (direction === "LONG") {
      const lowB = fvgZone ? Math.min(sweepLevel - 1.5, fvgZone.low) : sweepLevel - 1.5;
      const highB = fvgZone ? Math.max(sweepLevel + 2.0, fvgZone.high) : sweepLevel + 2.0;
      entryZone = {
        low: Math.round(lowB * 100) / 100,
        high: Math.round(highB * 100) / 100,
        mid: Math.round(((lowB + highB) / 2) * 100) / 100
      };
      const rawDist = Math.abs(entryZone.mid - (sweepExtreme - stopBuffer));
      stopPts = Math.max(stopRange.minPts, Math.min(stopRange.maxPts, Math.round(rawDist * 10) / 10));
      stopLoss = Math.round((entryZone.mid - stopPts) * 100) / 100;
    } else {
      const lowB = fvgZone ? Math.min(sweepLevel - 2.0, fvgZone.low) : sweepLevel - 2.0;
      const highB = fvgZone ? Math.max(sweepLevel + 1.5, fvgZone.high) : sweepLevel + 1.5;
      entryZone = {
        low: Math.round(lowB * 100) / 100,
        high: Math.round(highB * 100) / 100,
        mid: Math.round(((lowB + highB) / 2) * 100) / 100
      };
      const rawDist = Math.abs(sweepExtreme + stopBuffer - entryZone.mid);
      stopPts = Math.max(stopRange.minPts, Math.min(stopRange.maxPts, Math.round(rawDist * 10) / 10));
      stopLoss = Math.round((entryZone.mid + stopPts) * 100) / 100;
    }
  } else {
    const legHigh = Math.max(...recent1m.map((b) => b.high));
    const legLow = Math.min(...recent1m.map((b) => b.low));
    const legRange = Math.max(6.0, legHigh - legLow);

    if (direction === "LONG") {
      const r40 = legHigh - 0.4 * legRange;
      const r50 = legHigh - 0.5 * legRange;
      const zoneLow = fvgZone && fvgZone.high < currentPrice + 4 ? fvgZone.low : Math.min(r40, r50);
      const zoneHigh = fvgZone && fvgZone.high < currentPrice + 4 ? fvgZone.high : Math.max(r40, r50);
      entryZone = {
        low: Math.round(zoneLow * 100) / 100,
        high: Math.round(zoneHigh * 100) / 100,
        mid: Math.round(((zoneLow + zoneHigh) / 2) * 100) / 100
      };
      const recentSwingLow = Math.min(...recent1m.slice(-6).map((b) => b.low));
      const rawDist = Math.abs(entryZone.mid - (Math.min(entryZone.low, recentSwingLow) - stopBuffer));
      stopPts = Math.max(stopRange.minPts, Math.min(stopRange.maxPts, Math.round(rawDist * 10) / 10));
      stopLoss = Math.round((entryZone.mid - stopPts) * 100) / 100;
    } else {
      const r40 = legLow + 0.4 * legRange;
      const r50 = legLow + 0.5 * legRange;
      const zoneLow = fvgZone && fvgZone.low > currentPrice - 4 ? fvgZone.low : Math.min(r40, r50);
      const zoneHigh = fvgZone && fvgZone.low > currentPrice - 4 ? fvgZone.high : Math.max(r40, r50);
      entryZone = {
        low: Math.round(zoneLow * 100) / 100,
        high: Math.round(zoneHigh * 100) / 100,
        mid: Math.round(((zoneLow + zoneHigh) / 2) * 100) / 100
      };
      const recentSwingHigh = Math.max(...recent1m.slice(-6).map((b) => b.high));
      const rawDist = Math.abs(Math.max(entryZone.high, recentSwingHigh) + stopBuffer - entryZone.mid);
      stopPts = Math.max(stopRange.minPts, Math.min(stopRange.maxPts, Math.round(rawDist * 10) / 10));
      stopLoss = Math.round((entryZone.mid + stopPts) * 100) / 100;
    }
  }

  const liveDistFromEntry = Math.abs(currentPrice - entryZone.mid);
  const chaseThreshold = Math.max(8.0, Math.min(18.0, atr1m * 2.5));
  const antiChaseWarning =
    !isSweepMssReversal &&
    (direction === "LONG" ? currentPrice > entryZone.high + 3.0 : currentPrice < entryZone.low - 3.0) &&
    liveDistFromEntry > chaseThreshold;
  const antiChaseMessage = antiChaseWarning
    ? `ANTI-CHASE GATE: Price (${currentPrice.toFixed(2)}) is ${liveDistFromEntry.toFixed(1)} pts away from 1m pullback zone [${entryZone.low.toFixed(1)}–${entryZone.high.toFixed(1)}]. Wait with a limit order.`
    : undefined;

  const entryRefPrice = entryZone.mid;
  const minTP1Dist = Math.max(6.0, Math.min(12.0, Math.round(stopPts * 0.9 * 10) / 10));
  const maxTP1Dist = Math.max(minTP1Dist + 4.0, Math.min(20.0, Math.round(stopPts * 1.4 * 10) / 10));
  const minTP2Dist = Math.max(maxTP1Dist + 2.0, Math.round(stopPts * 1.6 * 10) / 10);
  const maxTP2Dist = Math.max(minTP2Dist + 6.0, Math.min(40.0, Math.round(stopPts * 2.4 * 10) / 10));
  const htfDemoteDist = maxTP2Dist;

  const candidates: Array<{ name: string; price: number; distance: number }> = [];
  if (metrics.sessionVwap) candidates.push({ name: "Session VWAP", price: metrics.sessionVwap, distance: Math.abs(metrics.sessionVwap - entryRefPrice) });
  if (metrics.onMid) candidates.push({ name: "ON Mid", price: metrics.onMid, distance: Math.abs(metrics.onMid - entryRefPrice) });
  if (metrics.priorDayPoc) candidates.push({ name: "Prior POC", price: metrics.priorDayPoc, distance: Math.abs(metrics.priorDayPoc - entryRefPrice) });
  for (const kl of keyLevels) {
    if (!candidates.some((c) => Math.abs(c.price - kl.price) < 2.0)) {
      candidates.push({ name: kl.shortName || kl.name, price: kl.price, distance: Math.abs(kl.price - entryRefPrice) });
    }
  }
  const directionalCandidates = candidates.filter((c) =>
    direction === "LONG" ? c.price > entryRefPrice : c.price < entryRefPrice
  );

  const defaultTp1Dist = Math.max(minTP1Dist, Math.min(maxTP1Dist, Math.round(1.1 * stopPts * 10) / 10));
  const tp1Cand = directionalCandidates
    .filter((c) => c.distance >= minTP1Dist && c.distance <= maxTP1Dist)
    .sort((a, b) => Math.abs(a.distance - defaultTp1Dist) - Math.abs(b.distance - defaultTp1Dist))[0];
  const tp1Dist = tp1Cand ? tp1Cand.distance : defaultTp1Dist;
  const tp1Price = direction === "LONG" ? entryRefPrice + tp1Dist : entryRefPrice - tp1Dist;
  const tp1Rationale = tp1Cand
    ? `${tp1Cand.name} (+${tp1Dist.toFixed(1)} pts)`
    : `1m Scalp Target 1 (+${tp1Dist.toFixed(1)} pts)`;

  const defaultTp2Dist = Math.max(minTP2Dist, Math.min(maxTP2Dist, Math.round(1.8 * stopPts * 10) / 10));
  const tp2Cand = directionalCandidates
    .filter((c) => c.distance >= minTP2Dist && c.distance <= maxTP2Dist)
    .sort((a, b) => Math.abs(a.distance - defaultTp2Dist) - Math.abs(b.distance - defaultTp2Dist))[0];
  let tp2Dist = tp2Cand ? tp2Cand.distance : defaultTp2Dist;
  let tp2Price = direction === "LONG" ? entryRefPrice + tp2Dist : entryRefPrice - tp2Dist;
  let tp2Rationale = tp2Cand
    ? `${tp2Cand.name} (+${tp2Dist.toFixed(1)} pts)`
    : `1m Scalp Extension (+${tp2Dist.toFixed(1)} pts)`;

  if (propProfile?.drawdownMode === "INTRADAY_UNREALIZED") {
    const maxAllowedTp2Dist = Math.round(1.8 * stopPts * 10) / 10;
    if (tp2Dist > maxAllowedTp2Dist) {
      tp2Dist = maxAllowedTp2Dist;
      tp2Price = direction === "LONG" ? entryZone.mid + tp2Dist : entryZone.mid - tp2Dist;
      tp2Rationale = `Capped at 1.8R (${tp2Dist.toFixed(1)} pts) - Intraday Unrealized Mode`;
    }
  }

  const isCautionRegime =
    !layer2 ||
    layer2.verdict === "CAUTION / CHOP RISK" ||
    layer2.verdict === "STAND ASIDE / HIGH VOL" ||
    layer1?.sizeMultiplier === 0;
  const isAlignedDirection =
    !isCautionRegime &&
    ((direction === "LONG" && layer2?.direction === "BULLISH") ||
      (direction === "SHORT" && layer2?.direction === "BEARISH"));
  const sigma1m = Math.max(1.5, atr1m * 0.65);
  const driftPtsPerMin = isAlignedDirection ? Math.round(0.08 * sigma1m * 1000) / 1000 : 0;

  const tp1: ReachabilityTarget = {
    price: Math.round(tp1Price * 100) / 100,
    distancePts: Math.round(tp1Dist * 100) / 100,
    hitProb5m: computeDoubleBarrierHitProbability({ tpPts: tp1Dist, slPts: stopPts, horizonMinutes: 5, atrOpen15m: effectiveAtr15m, driftPtsPerMin }),
    hitProb10m: computeDoubleBarrierHitProbability({ tpPts: tp1Dist, slPts: stopPts, horizonMinutes: 10, atrOpen15m: effectiveAtr15m, driftPtsPerMin }),
    hitProb15m: computeDoubleBarrierHitProbability({ tpPts: tp1Dist, slPts: stopPts, horizonMinutes: 15, atrOpen15m: effectiveAtr15m, driftPtsPerMin }),
    rationale: tp1Rationale
  };

  const tp2: ReachabilityTarget = {
    price: Math.round(tp2Price * 100) / 100,
    distancePts: Math.round(tp2Dist * 100) / 100,
    hitProb5m: computeDoubleBarrierHitProbability({ tpPts: tp2Dist, slPts: stopPts, horizonMinutes: 5, atrOpen15m: effectiveAtr15m, driftPtsPerMin }),
    hitProb10m: computeDoubleBarrierHitProbability({ tpPts: tp2Dist, slPts: stopPts, horizonMinutes: 10, atrOpen15m: effectiveAtr15m, driftPtsPerMin }),
    hitProb15m: computeDoubleBarrierHitProbability({ tpPts: tp2Dist, slPts: stopPts, horizonMinutes: 15, atrOpen15m: effectiveAtr15m, driftPtsPerMin }),
    rationale: tp2Rationale
  };

  const htfDemotedLevels: HTFDemotedLevel[] = directionalCandidates
    .filter((c) => c.distance > htfDemoteDist)
    .slice(0, 4)
    .map((c) => {
      const prob10m = computeBrownianTouchProbability(c.distance, 10, effectiveAtr15m);
      return {
        name: c.name,
        price: Math.round(c.price * 100) / 100,
        distancePts: Math.round(c.distance * 100) / 100,
        hitProb10m: prob10m,
        badge: `Distant HTF Pivot (${c.distance.toFixed(0)} pts) — ${(prob10m * 100).toFixed(0)}% 10m Hit Prob`
      };
    })
    .sort((a, b) => a.distancePts - b.distancePts);

  let killSwitchPrice = entryZone.mid;
  let killSwitchMessage = `1m MSS Kill-Switch at ${killSwitchPrice.toFixed(2)}. If up >= 0.8R and an opposing 1m candle closes across entry, flatten immediately.`;
  if (propProfile?.drawdownMode === "INTRADAY_UNREALIZED") {
    killSwitchPrice =
      direction === "LONG"
        ? Math.round((entryZone.mid + 0.3 * stopPts) * 100) / 100
        : Math.round((entryZone.mid - 0.3 * stopPts) * 100) / 100;
    killSwitchMessage = `1m MSS Kill-Switch at ${killSwitchPrice.toFixed(2)}. Locks +0.3R in Intraday Unrealized trailing mode once trade advances.`;
  }

  const riskPlan = computeDetailedRiskPlan({
    entryPrice: entryZone.mid,
    stopPrice: stopLoss,
    targetPrice: tp1.price,
    instrument: "MNQ",
    propProfile
  });

  const marketPaused = !sessionInfo.isMarketOpen;
  const blockedByChopOrGate =
    marketPaused ||
    layer1?.allowTrading === false ||
    layer1?.sizeMultiplier === 0 ||
    (!isSweepMssReversal && layer2?.direction === "NEUTRAL");

  let status: LTFTradeCard["status"] = isSweepMssReversal
    ? "ARMED_SWEEP_REVERSAL"
    : antiChaseWarning || blockedByChopOrGate || riskPlan.suggestedContracts === 0
    ? "STAND_ASIDE"
    : "ARMED_RETRACE";

  return {
    status,
    archetype,
    direction,
    entryZone,
    stopLoss,
    stopPts,
    antiChaseWarning,
    antiChaseMessage:
      antiChaseMessage ??
      (marketPaused
        ? `CME ${sessionInfo.activeSessionLabel} — waiting for market open.`
        : blockedByChopOrGate
        ? "Signals are split/choppy — wait for a clean 1m Sweep + MSS reversal or directional alignment."
        : undefined),
    tp1,
    tp2,
    htfDemotedLevels,
    killSwitchPrice,
    killSwitchMessage,
    contracts: riskPlan.suggestedContracts,
    contractSplitDirective: riskPlan.contractSplitDirective,
    netRR: riskPlan.netRR,
    netTargetDollars: riskPlan.netTargetDollars,
    netRiskDollars: riskPlan.netRiskDollars,
    atr1mPts: atr1m,
    sessionLabel: sessionInfo.activeSessionLabel,
    executionMode: "ALL_DAY_INTRADAY",
    fvgZone,
    propProfile,
    phantomDrawdownWarning: riskPlan.phantomDrawdownWarning,
    consistencyCapWarning: riskPlan.consistencyCapWarning,
    newsBlackoutWarning: blackoutCheck.hasBlackoutAlarm ? blackoutCheck.alarmMessage : undefined
  };
}

/**
 * Evaluates real-time 1-minute execution context:
 * - 09:30–10:00 ET: Opening Bell protocol (09:30–09:33 observation lock + ORH_3m/ORL_3m retrace & sweep).
 * - All other sessions: Rolling session-aware 1m intraday setup engine (NY AM, Lunch, PM, London, Asia).
 */
export function evaluateLTFExecution(params: EvaluateLTFExecutionParams): LTFTradeCard {
  const {
    m1Bars,
    currentPrice,
    atrOpen15m,
    metrics,
    layer1,
    layer2,
    keyLevels = [],
    propProfile,
    events = [],
    forcedTimeET
  } = params;

  const safeAtrOpen15m = atrOpen15m > 0 ? atrOpen15m : (metrics.atrOpen15m || 30.0);

  // Resolve current ET time from forcedTimeET, latest 1m bar, or live ET clock
  let curHour: number;
  let curMinute: number;
  if (forcedTimeET) {
    curHour = forcedTimeET.hour;
    curMinute = forcedTimeET.minute;
  } else if (m1Bars.length > 0) {
    const lastBarET = getBarETParts(m1Bars[m1Bars.length - 1].timestamp);
    curHour = lastBarET.hour;
    curMinute = lastBarET.minute;
  } else {
    const nowET = getETParts(new Date());
    curHour = nowET.hour;
    curMinute = nowET.minute;
  }
  const curTotalMins = curHour * 60 + curMinute;

  // Check Tier 1 News Blackout
  const blackoutCheck = checkTier1NewsBlackout(
    events,
    new Date(),
    propProfile?.newsBlackoutMinutes ?? 2
  );

  // Route outside 09:30–10:00 ET to the all-day rolling 1m intraday setup engine
  const isOpeningBellWindow = curTotalMins >= 9 * 60 + 30 && curTotalMins <= 10 * 60;
  if (!isOpeningBellWindow) {
    return evaluateAllDay1mExecution({
      m1Bars,
      currentPrice,
      atrOpen15m: safeAtrOpen15m,
      metrics,
      layer1,
      layer2,
      keyLevels,
      propProfile,
      blackoutCheck
    });
  }

  // 1. Isolate 1m bars from 09:30–10:00 AM ET
  const rthBars = m1Bars.filter((b) => {
    const et = getBarETParts(b.timestamp);
    const mins = et.hour * 60 + et.minute;
    return mins >= 9 * 60 + 30 && mins <= 10 * 60;
  });

  // 2. Compute 09:30–09:33 ET 3-minute Opening Range (ORH_3m, ORL_3m)
  const bars930to933 = rthBars.filter((b) => {
    const et = getBarETParts(b.timestamp);
    const m = et.hour * 60 + et.minute;
    return m >= 9 * 60 + 30 && m <= 9 * 60 + 33;
  });

  let orh3m = metrics.onh;
  let orl3m = metrics.onl;
  let initialImpulseRange = safeAtrOpen15m;
  if (bars930to933.length > 0) {
    orh3m = Math.max(...bars930to933.map((b) => b.high));
    orl3m = Math.min(...bars930to933.map((b) => b.low));
    initialImpulseRange = Math.max(5, orh3m - orl3m);
  }

  // Default direction determination from Layer 2 / HTF impulse
  let direction: "LONG" | "SHORT" = "SHORT";
  if (layer2) {
    direction = layer2.direction === "BULLISH" ? "LONG" : "SHORT";
  } else if (metrics.htfImpulseDirection) {
    direction = metrics.htfImpulseDirection === "BULLISH" ? "LONG" : "SHORT";
  }

  // 3. Phase A: 09:30–09:33 ET Observation Lock
  if (curTotalMins <= 9 * 60 + 33) {
    const stopPts = 14.0; // Scalper baseline stop (14 pts)
    const stopLoss = direction === "LONG" ? currentPrice - 14.0 : currentPrice + 14.0;
    const dummySizing = computeDetailedRiskPlan({
      entryPrice: currentPrice,
      stopPrice: stopLoss,
      instrument: "MNQ",
      propProfile
    });

    return {
      status: "OBSERVATION_LOCK",
      archetype: "OBSERVATION_FREEZE",
      direction,
      entryZone: {
        low: orl3m,
        high: orh3m,
        mid: Math.round(((orh3m + orl3m) / 2) * 100) / 100
      },
      stopLoss,
      stopPts,
      antiChaseWarning: false,
      tp1: {
        price: direction === "LONG" ? currentPrice + 14.0 : currentPrice - 14.0,
        distancePts: 14.0,
        hitProb5m: 0.65,
        hitProb10m: 0.80,
        hitProb15m: 0.88,
        rationale: "Scalp Target 1 (14 pts)"
      },
      tp2: {
        price: direction === "LONG" ? currentPrice + 26.0 : currentPrice - 26.0,
        distancePts: 26.0,
        hitProb5m: 0.40,
        hitProb10m: 0.60,
        hitProb15m: 0.72,
        rationale: "Scalp Runner (26 pts)"
      },
      htfDemotedLevels: [],
      killSwitchPrice: currentPrice,
      killSwitchMessage: "HANDS OFF MOUSE (09:30–09:33 ET). Observe initial impulse, spread expansion, and track ORH_3m / ORL_3m.",
      contracts: dummySizing.suggestedContracts,
      contractSplitDirective: "OBSERVATION PHASE: No orders permitted during 09:30–09:33 ET opening noise.",
      netRR: dummySizing.netRR,
      netTargetDollars: dummySizing.netTargetDollars,
      netRiskDollars: dummySizing.netRiskDollars,
      orh3m,
      orl3m,
      initialImpulseRange,
      propProfile,
      newsBlackoutWarning: blackoutCheck.hasBlackoutAlarm ? blackoutCheck.alarmMessage : undefined
    };
  }

  // 4. Phase B: 09:34–09:50 ET Active Execution Window
  // Isolate bars strictly after 09:33 ET for LTF execution & sweep detection
  const post933Bars = rthBars.filter((b) => {
    const et = getBarETParts(b.timestamp);
    const m = et.hour * 60 + et.minute;
    return m > 9 * 60 + 33;
  });
  const atr1mPost933 =
    post933Bars.length > 0
      ? post933Bars.reduce((sum, b) => sum + (b.high - b.low), 0) / post933Bars.length
      : safeAtrOpen15m / 8;

  const stopBuffer = Math.max(3.0, Math.round(0.25 * atr1mPost933 * 10) / 10);

  // Detect Setup Archetypes:
  // a) Sweep + MSS Reversal Check in post-09:33 bars
  let isSweepMssReversal = false;
  let sweepLevel = 0;
  let sweepExtreme = 0;

  // Bullish Sweep + MSS Reversal: Sweeps ORL 3m (or ONL if not already broken) then displaces above
  const sweptLowBar = post933Bars.find((b) => b.low < orl3m || (orl3m >= metrics.onl && b.low < metrics.onl));
  if (sweptLowBar) {
    const sweepLvl = sweptLowBar.low < orl3m ? orl3m : metrics.onl;
    const sweepIdx = post933Bars.indexOf(sweptLowBar);
    const subsequentBars = post933Bars.slice(sweepIdx);
    const lowestLow = Math.min(...subsequentBars.map((b) => b.low));
    // Bullish displacement: closing back above the swept level
    const displacement = subsequentBars.find(
      (b) => b.close > sweepLvl && b.close > b.open
    );
    if (displacement) {
      isSweepMssReversal = true;
      direction = "LONG";
      sweepLevel = sweepLvl;
      sweepExtreme = lowestLow;
    }
  }

  // Bearish Sweep + MSS Reversal: Sweeps ORH 3m (or ONH if not already broken) then displaces below
  if (!isSweepMssReversal) {
    const sweptHighBar = post933Bars.find((b) => b.high > orh3m || (orh3m <= metrics.onh && b.high > metrics.onh));
    if (sweptHighBar) {
      const sweepLvl = sweptHighBar.high > orh3m ? orh3m : metrics.onh;
      const sweepIdx = post933Bars.indexOf(sweptHighBar);
      const subsequentBars = post933Bars.slice(sweepIdx);
      const highestHigh = Math.max(...subsequentBars.map((b) => b.high));
      // Bearish displacement: closing back below the swept level
      const displacement = subsequentBars.find(
        (b) => b.close < sweepLvl && b.close < b.open
      );
      if (displacement) {
        isSweepMssReversal = true;
        direction = "SHORT";
        sweepLevel = sweepLvl;
        sweepExtreme = highestHigh;
      }
    }
  }

  const stopRange = computeVolatilityScaledStopRange(currentPrice, safeAtrOpen15m * 0.577);
  const archetype: LTFTradeCard["archetype"] = isSweepMssReversal ? "SWEEP_MSS_REVERSAL" : "RETRACE_CONTINUATION";
  let entryZone = { low: 0, high: 0, mid: 0 };
  let stopLoss = 0;
  let stopPts = stopRange.recommendedPts;

  if (archetype === "SWEEP_MSS_REVERSAL") {
    if (direction === "SHORT") {
      entryZone = {
        low: Math.round((sweepLevel - 2.5) * 100) / 100,
        high: Math.round((sweepLevel + 1.5) * 100) / 100,
        mid: Math.round(sweepLevel * 100) / 100
      };
      const rawDist = Math.abs(sweepExtreme + stopBuffer - entryZone.mid);
      stopPts = Math.max(stopRange.minPts, Math.min(stopRange.maxPts, Math.round(rawDist * 10) / 10));
      stopLoss = Math.round((entryZone.mid + stopPts) * 100) / 100;
    } else {
      entryZone = {
        low: Math.round((sweepLevel - 1.5) * 100) / 100,
        high: Math.round((sweepLevel + 2.5) * 100) / 100,
        mid: Math.round(sweepLevel * 100) / 100
      };
      const rawDist = Math.abs(entryZone.mid - (sweepExtreme - stopBuffer));
      stopPts = Math.max(stopRange.minPts, Math.min(stopRange.maxPts, Math.round(rawDist * 10) / 10));
      stopLoss = Math.round((entryZone.mid - stopPts) * 100) / 100;
    }
  } else {
    // Retrace Continuation: 40%–50% impulse retrace zone
    const impulseHigh = Math.max(...bars930to933.map((b) => b.high));
    const impulseLow = Math.min(...bars930to933.map((b) => b.low));
    const impulseRange = Math.max(8.0, impulseHigh - impulseLow);

    if (direction === "SHORT") {
      const retrace40 = impulseLow + 0.40 * impulseRange;
      const retrace50 = impulseLow + 0.50 * impulseRange;
      entryZone = {
        low: Math.round(Math.min(retrace40, retrace50) * 100) / 100,
        high: Math.round(Math.max(retrace40, retrace50) * 100) / 100,
        mid: Math.round(((retrace40 + retrace50) / 2) * 100) / 100
      };

      // 1m structural micro-swing stop scaled to spot and diurnal 5m ATR
      const recentBars = post933Bars.slice(-3);
      const localHigh = recentBars.length > 0 ? Math.max(...recentBars.map((b) => b.high)) : entryZone.mid + 12;
      const rawDist = Math.abs(localHigh + stopBuffer - entryZone.mid);
      stopPts = Math.max(stopRange.minPts, Math.min(stopRange.maxPts, Math.round(rawDist * 10) / 10));
      stopLoss = Math.round((entryZone.mid + stopPts) * 100) / 100;
    } else {
      const retrace40 = impulseHigh - 0.40 * impulseRange;
      const retrace50 = impulseHigh - 0.50 * impulseRange;
      entryZone = {
        low: Math.round(Math.min(retrace40, retrace50) * 100) / 100,
        high: Math.round(Math.max(retrace40, retrace50) * 100) / 100,
        mid: Math.round(((retrace40 + retrace50) / 2) * 100) / 100
      };

      // 1m structural micro-swing stop scaled to spot and diurnal 5m ATR
      const recentBars = post933Bars.slice(-3);
      const localLow = recentBars.length > 0 ? Math.min(...recentBars.map((b) => b.low)) : entryZone.mid - 12;
      const rawDist = Math.abs(entryZone.mid - (localLow - stopBuffer));
      stopPts = Math.max(stopRange.minPts, Math.min(stopRange.maxPts, Math.round(rawDist * 10) / 10));
      stopLoss = Math.round((entryZone.mid - stopPts) * 100) / 100;
    }
  }

  // 5. Anti-Chase Gate (Flag when price runs away > 15-20 pts from limit entry)
  const liveDistFromEntry = Math.abs(currentPrice - entryZone.mid);
  const chaseThreshold = Math.max(12.0, Math.min(20.0, 0.25 * safeAtrOpen15m));
  const antiChaseWarning =
    archetype === "SWEEP_MSS_REVERSAL"
      ? false
      : (direction === "LONG" ? currentPrice > entryZone.high + 5.0 : currentPrice < entryZone.low - 5.0) &&
        liveDistFromEntry > chaseThreshold;
  const antiChaseMessage = antiChaseWarning
    ? `ANTI-CHASE GATE TRIGGERED: Live price (${currentPrice.toFixed(2)}) is ${liveDistFromEntry.toFixed(1)} pts away from entry zone mid (${entryZone.mid.toFixed(2)}). DO NOT chase market orders! Set limit order inside [${entryZone.low.toFixed(1)} – ${entryZone.high.toFixed(1)}].`
    : undefined;

  // 6. Reachability Target Engine (TP1 & TP2 & HTF Demotion)
  // CRITICAL: Anchor candidate distances to entryZone.mid (the limit execution benchmark), NOT fluctuating currentPrice
  const entryRefPrice = entryZone.mid;
  const minTP1Dist = Math.min(10.0, 0.25 * safeAtrOpen15m);
  const maxTP1Dist = Math.min(18.0, 0.45 * safeAtrOpen15m);
  const minTP2Dist = Math.min(20.0, 0.50 * safeAtrOpen15m);
  const maxTP2Dist = Math.min(35.0, 0.75 * safeAtrOpen15m);
  const htfDemoteDist = Math.min(35.0, 0.75 * safeAtrOpen15m);

  // Candidate levels
  const candidates: Array<{ name: string; price: number; distance: number }> = [];
  if (orh3m) candidates.push({ name: "ORH 3m", price: orh3m, distance: Math.abs(orh3m - entryRefPrice) });
  if (orl3m) candidates.push({ name: "ORL 3m", price: orl3m, distance: Math.abs(orl3m - entryRefPrice) });
  if (metrics.sessionVwap) candidates.push({ name: "Session VWAP", price: metrics.sessionVwap, distance: Math.abs(metrics.sessionVwap - entryRefPrice) });
  if (metrics.onMid) candidates.push({ name: "ON Mid", price: metrics.onMid, distance: Math.abs(metrics.onMid - entryRefPrice) });
  if (metrics.priorDayPoc) candidates.push({ name: "Prior POC", price: metrics.priorDayPoc, distance: Math.abs(metrics.priorDayPoc - entryRefPrice) });

  for (const kl of keyLevels) {
    if (!candidates.some((c) => Math.abs(c.price - kl.price) < 2.0)) {
      candidates.push({ name: kl.shortName || kl.name, price: kl.price, distance: Math.abs(kl.price - entryRefPrice) });
    }
  }

  // Filter in direction of trade
  const directionalCandidates = candidates.filter((c) => {
    return direction === "LONG" ? c.price > entryRefPrice : c.price < entryRefPrice;
  });

  // Select TP1 (Tight 1:1 Scalp inside [minTP1Dist, maxTP1Dist])
  const defaultTp1Dist = Math.max(minTP1Dist, Math.min(maxTP1Dist, Math.round(1.0 * stopPts * 10) / 10));
  const tp1Candidates = directionalCandidates.filter((c) => c.distance >= minTP1Dist && c.distance <= maxTP1Dist);
  let tp1Dist = defaultTp1Dist;
  let tp1Price = direction === "LONG" ? entryRefPrice + tp1Dist : entryRefPrice - tp1Dist;
  let tp1Rationale = `Quick 1:1 Scalp Target (+${tp1Dist.toFixed(1)} pts)`;

  if (tp1Candidates.length > 0) {
    tp1Candidates.sort((a, b) => Math.abs(a.distance - defaultTp1Dist) - Math.abs(b.distance - defaultTp1Dist));
    tp1Price = tp1Candidates[0].price;
    tp1Dist = tp1Candidates[0].distance;
    tp1Rationale = `${tp1Candidates[0].name} (+${tp1Dist.toFixed(1)} pts)`;
  }

  // Select TP2 (Scalp Extension / Runner inside [minTP2Dist, maxTP2Dist])
  const defaultTp2Dist = Math.max(minTP2Dist, Math.min(maxTP2Dist, Math.round(1.8 * stopPts * 10) / 10));
  const tp2Candidates = directionalCandidates.filter((c) => c.distance >= minTP2Dist && c.distance <= maxTP2Dist);
  let tp2Dist = defaultTp2Dist;
  let tp2Price = direction === "LONG" ? entryRefPrice + tp2Dist : entryRefPrice - tp2Dist;
  let tp2Rationale = `Scalp Runner Extension (+${tp2Dist.toFixed(1)} pts)`;

  if (tp2Candidates.length > 0) {
    tp2Candidates.sort((a, b) => Math.abs(a.distance - defaultTp2Dist) - Math.abs(b.distance - defaultTp2Dist));
    tp2Price = tp2Candidates[0].price;
    tp2Dist = tp2Candidates[0].distance;
    tp2Rationale = `${tp2Candidates[0].name} (+${tp2Dist.toFixed(1)} pts)`;
  }

  // Intraday Unrealized Drawdown Cap on TP2
  if (propProfile?.drawdownMode === "INTRADAY_UNREALIZED") {
    const maxAllowedTp2Dist = Math.round(1.8 * stopPts * 10) / 10;
    if (tp2Dist > maxAllowedTp2Dist) {
      tp2Dist = maxAllowedTp2Dist;
      tp2Price = direction === "LONG" ? entryZone.mid + tp2Dist : entryZone.mid - tp2Dist;
      tp2Rationale = `Capped at 1.8R (${tp2Dist.toFixed(1)} pts) - Intraday Unrealized Mode`;
    }
  }

  // Regime-calibrated drift: 0 on CAUTION/CHOP regimes, small positive drift on aligned directional regimes
  const isCautionRegime =
    !layer2 ||
    layer2.verdict === "CAUTION / CHOP RISK" ||
    layer2.verdict === "STAND ASIDE / HIGH VOL" ||
    layer1?.sizeMultiplier === 0;
  const isAlignedDirection =
    !isCautionRegime &&
    ((direction === "LONG" && layer2?.direction === "BULLISH") ||
      (direction === "SHORT" && layer2?.direction === "BEARISH"));
  const sigma1m = (0.5 * safeAtrOpen15m) / Math.sqrt(15);
  const driftPtsPerMin = isAlignedDirection ? Math.round(0.08 * sigma1m * 1000) / 1000 : 0;

  const tp1: ReachabilityTarget = {
    price: Math.round(tp1Price * 100) / 100,
    distancePts: Math.round(tp1Dist * 100) / 100,
    hitProb5m: computeDoubleBarrierHitProbability({
      tpPts: tp1Dist,
      slPts: stopPts,
      horizonMinutes: 5,
      atrOpen15m: safeAtrOpen15m,
      driftPtsPerMin,
    }),
    hitProb10m: computeDoubleBarrierHitProbability({
      tpPts: tp1Dist,
      slPts: stopPts,
      horizonMinutes: 10,
      atrOpen15m: safeAtrOpen15m,
      driftPtsPerMin,
    }),
    hitProb15m: computeDoubleBarrierHitProbability({
      tpPts: tp1Dist,
      slPts: stopPts,
      horizonMinutes: 15,
      atrOpen15m: safeAtrOpen15m,
      driftPtsPerMin,
    }),
    rationale: tp1Rationale
  };

  const tp2: ReachabilityTarget = {
    price: Math.round(tp2Price * 100) / 100,
    distancePts: Math.round(tp2Dist * 100) / 100,
    hitProb5m: computeDoubleBarrierHitProbability({
      tpPts: tp2Dist,
      slPts: stopPts,
      horizonMinutes: 5,
      atrOpen15m: safeAtrOpen15m,
      driftPtsPerMin,
    }),
    hitProb10m: computeDoubleBarrierHitProbability({
      tpPts: tp2Dist,
      slPts: stopPts,
      horizonMinutes: 10,
      atrOpen15m: safeAtrOpen15m,
      driftPtsPerMin,
    }),
    hitProb15m: computeDoubleBarrierHitProbability({
      tpPts: tp2Dist,
      slPts: stopPts,
      horizonMinutes: 15,
      atrOpen15m: safeAtrOpen15m,
      driftPtsPerMin,
    }),
    rationale: tp2Rationale
  };

  // HTF Demoted Levels (distance > 35 pts — Demoted so they never masquerade as scalp targets)
  const htfDemotedLevels: HTFDemotedLevel[] = directionalCandidates
    .filter((c) => c.distance > htfDemoteDist)
    .map((c) => {
      const prob10m = computeBrownianTouchProbability(c.distance, 10, safeAtrOpen15m);
      return {
        name: c.name,
        price: Math.round(c.price * 100) / 100,
        distancePts: Math.round(c.distance * 100) / 100,
        hitProb10m: prob10m,
        badge: `Distant HTF Pivot (> 35 pts) — Not a Scalp Target (${(prob10m * 100).toFixed(0)}% 10m Hit Prob)`
      };
    })
    .sort((a, b) => a.distancePts - b.distancePts);

  // 7. 1m MSS Exit / Kill-Switch Price
  let killSwitchPrice = entryZone.mid;
  let killSwitchMessage = `1m MSS Kill-Switch at ${killSwitchPrice.toFixed(2)}. If trade reaches >= 0.8R MFE and an opposing 1m candle closes back across entry, flatten immediately.`;

  if (propProfile?.drawdownMode === "INTRADAY_UNREALIZED") {
    // Under Intraday Unrealized Trailing mode, protect profit once reached:
    killSwitchPrice =
      direction === "LONG"
        ? Math.round((entryZone.mid + 0.3 * stopPts) * 100) / 100
        : Math.round((entryZone.mid - 0.3 * stopPts) * 100) / 100;
    killSwitchMessage = `1m MSS Kill-Switch at ${killSwitchPrice.toFixed(2)}. In Intraday Unrealized trailing mode, locks +0.3R profit to defend against phantom drawdown once trade advances.`;
  }

  // 8. Contract Sizing & Quantization
  const riskPlan = computeDetailedRiskPlan({
    entryPrice: entryZone.mid,
    stopPrice: stopLoss,
    targetPrice: tp1.price,
    instrument: "MNQ",
    propProfile
  });

  // If contracts quantize to 0, status transitions to STAND_ASIDE to prevent phantom execution
  let status: LTFTradeCard["status"] =
    archetype === "SWEEP_MSS_REVERSAL" ? "ARMED_SWEEP_REVERSAL" : antiChaseWarning ? "STAND_ASIDE" : "ARMED_RETRACE";
  if (riskPlan.suggestedContracts === 0) {
    status = "STAND_ASIDE";
  }

  return {
    status,
    archetype,
    direction,
    entryZone,
    stopLoss,
    stopPts,
    antiChaseWarning,
    antiChaseMessage,
    tp1,
    tp2,
    htfDemotedLevels,
    killSwitchPrice,
    killSwitchMessage,
    contracts: riskPlan.suggestedContracts,
    contractSplitDirective: riskPlan.contractSplitDirective,
    netRR: riskPlan.netRR,
    netTargetDollars: riskPlan.netTargetDollars,
    netRiskDollars: riskPlan.netRiskDollars,
    orh3m,
    orl3m,
    initialImpulseRange,
    propProfile,
    phantomDrawdownWarning: riskPlan.phantomDrawdownWarning,
    consistencyCapWarning: riskPlan.consistencyCapWarning,
    newsBlackoutWarning: blackoutCheck.hasBlackoutAlarm ? blackoutCheck.alarmMessage : undefined
  };
}
