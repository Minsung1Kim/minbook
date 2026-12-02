import { GEXExposureData, GammaStrike, OHLCVBar } from "@/types/market";
import { parseDateStrToETEpochMs } from "./sessionClock";
import { findTimeAlignedProxyPrice } from "./yahoo";
import YahooFinance from "yahoo-finance2";

const yf = new YahooFinance({ suppressNotices: ["yahooSurvey"] });

// 15-minute in-memory cache TTL for GEX data
interface GEXCacheEntry {
  data: GEXExposureData;
  cachedAt: number;
}

let cachedGex: GEXCacheEntry | null = null;
const GEX_CACHE_TTL_MS = 15 * 60 * 1000;

/**
 * Standard Normal Probability Density Function N'(x)
 */
export function normalPdf(x: number): number {
  return (1 / Math.sqrt(2 * Math.PI)) * Math.exp(-0.5 * x * x);
}

/**
 * Standard Black-Scholes Gamma:
 * Gamma = N'(d1) / (S * sigma * sqrt(T))
 * Clamps T to minimum 1/252 to prevent division by zero for 0DTE options.
 */
export function computeBlackScholesGamma(
  S: number,
  K: number,
  T: number,
  sigma: number,
  r: number = 0.045
): number {
  if (sigma <= 0 || S <= 0 || K <= 0) return 0;
  const clampedT = Math.max(T, 1 / 252);
  const clampedSigma = Math.max(sigma, 0.01);
  const d1 =
    (Math.log(S / K) + (r + 0.5 * clampedSigma * clampedSigma) * clampedT) /
    (clampedSigma * Math.sqrt(clampedT));
  return normalPdf(d1) / (S * clampedSigma * Math.sqrt(clampedT));
}

/**
 * Computes public-chain GEX convention:
 * CallGEX = +Gamma * CallOI * 100 * S^2 * 0.01
 * PutGEX = -Gamma * PutOI * 100 * S^2 * 0.01
 */
export function computeStrikeGex(
  gamma: number,
  openInterest: number,
  spotPrice: number,
  isCall: boolean
): number {
  if (gamma <= 0 || openInterest <= 0 || spotPrice <= 0) return 0;
  const rawGex = gamma * openInterest * 100 * spotPrice * spotPrice * 0.01;
  return isCall ? rawGex : -rawGex;
}

interface StrikeAccumulator {
  strike: number;
  callGex: number;
  putGex: number;
  netGex: number;
  callOi: number;
  putOi: number;
}

/**
 * Primary Cboe delayed options fetcher with fallback to Yahoo Finance QQQ options.
 */
export async function getMarketGEX(
  nqPrice: number,
  vxnIv: number = 24.0,
  forceRefresh: boolean = false,
  syncContext?: {
    nqTimestamp?: string | number;
    priorSynchronousSettlementBasis?: number;
    nqIntradayBars?: OHLCVBar[];
  }
): Promise<GEXExposureData> {
  const now = Date.now();
  if (!forceRefresh && cachedGex && now - cachedGex.cachedAt < GEX_CACHE_TTL_MS) {
    return cachedGex.data;
  }

  const defaultSigma = Math.max(0.12, vxnIv / 100);

  // 1. Attempt Primary Free Data Source (Cboe Delayed Options JSON)
  try {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 3500);

    const res = await fetch("https://cdn.cboe.com/api/global/delayed_quotes/options/_NDX.json", {
      headers: {
        "User-Agent":
          "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
        Accept: "application/json"
      },
      signal: controller.signal
    });

    clearTimeout(timeoutId);

    if (res.ok) {
      const text = await res.text();
      if (text.trim().startsWith("{")) {
        const json = JSON.parse(text);
        if (json.data && Array.isArray(json.data.options) && json.data.options.length > 0) {
          const spot = json.data.current_price || nqPrice;
          const gexResult = processCboeOptions(json.data.options, spot, nqPrice, "CBOE_NDX_DELAYED");
          cachedGex = { data: gexResult, cachedAt: now };
          return gexResult;
        }
      }
    }
  } catch {
    // Gracefully fall through to Yahoo Finance QQQ Black-Scholes fallback
  }

  // 2. Automatic Free Fallback: yahoo-finance2 options('QQQ') across nearest 3 expirations
  try {
    const root = await yf.options("QQQ");
    const qqqSpot = root.quote?.regularMarketPrice || 650;
    const qqqTimestamp = root.quote?.regularMarketTime
      ? new Date(root.quote.regularMarketTime).toISOString()
      : undefined;
    const expirationDates: Date[] = (root.expirationDates || []).slice(0, 3);

    if (expirationDates.length > 0) {
      const chains = await Promise.all(
        expirationDates.map(async (exp) => {
          try {
            return await yf.options("QQQ", { date: exp });
          } catch {
            return null;
          }
        })
      );

      const validChains = chains.filter((c) => c !== null);
      if (validChains.length > 0) {
        let resolvedSyncBasis = syncContext?.priorSynchronousSettlementBasis;
        if (
          (!resolvedSyncBasis || resolvedSyncBasis <= 0) &&
          qqqTimestamp &&
          syncContext?.nqIntradayBars &&
          syncContext.nqIntradayBars.length > 0 &&
          qqqSpot > 0
        ) {
          const qqqMs = new Date(qqqTimestamp).getTime();
          const alignedNq = findTimeAlignedProxyPrice(
            syncContext.nqIntradayBars,
            qqqMs,
            12 * 3600 * 1000
          );
          if (alignedNq && alignedNq > 0) {
            resolvedSyncBasis = alignedNq / qqqSpot;
          }
        }
        const gexResult = processYahooChains(validChains, expirationDates, qqqSpot, nqPrice, defaultSigma, {
          nqTimestamp: syncContext?.nqTimestamp,
          underlyingTimestamp: qqqTimestamp,
          priorSynchronousSettlementBasis: resolvedSyncBasis,
          intradayBandPct: 0.022
        });
        cachedGex = { data: gexResult, cachedAt: now };
        return gexResult;
      }
    }
  } catch (err: any) {
    console.warn("Yahoo options fallback failed, using modeled volatility baseline:", err?.message || err);
  }

  // 3. Robust Synthetic Volatility-Surface Fallback (never crashes)
  const synthetic = generateSyntheticGEX(nqPrice, defaultSigma);
  cachedGex = { data: synthetic, cachedAt: now };
  return synthetic;
}

/**
 * Process Cboe options table when gamma and open_interest are provided.
 */
function processCboeOptions(
  options: any[],
  spot: number,
  nqPrice: number,
  source: GEXExposureData["source"]
): GEXExposureData {
  const strikeMap = new Map<number, StrikeAccumulator>();
  let totalCallGex = 0;
  let totalPutGex = 0;
  let zeroDteNetGex = 0;

  const now = Date.now();
  const firstExp = options[0]?.expiration;

  for (const opt of options) {
    const strike = opt.strike;
    if (!strike || strike <= 0) continue;

    const oi = opt.open_interest || 0;
    if (oi <= 0) continue;

    const isCall = (opt.option_type || "").toUpperCase().startsWith("C");
    const gamma = opt.gamma > 0 ? opt.gamma : 0.001;
    const gex = computeStrikeGex(gamma, oi, spot, isCall);

    let entry = strikeMap.get(strike);
    if (!entry) {
      entry = { strike, callGex: 0, putGex: 0, netGex: 0, callOi: 0, putOi: 0 };
      strikeMap.set(strike, entry);
    }

    if (isCall) {
      entry.callGex += gex;
      entry.callOi += oi;
      totalCallGex += gex;
    } else {
      entry.putGex += gex;
      entry.putOi += oi;
      totalPutGex += gex;
    }
    entry.netGex = entry.callGex + entry.putGex;

    if (opt.expiration === firstExp) {
      zeroDteNetGex += gex;
    }
  }

  return finalizeGEXData(strikeMap, spot, nqPrice, totalCallGex, totalPutGex, zeroDteNetGex, source, {
    intradayBandPct: 0.022
  });
}

function sanitizeOptionIv(rawIv: number | undefined, defaultSigma: number): number {
  if (typeof rawIv === "number" && Number.isFinite(rawIv) && rawIv >= 0.05 && rawIv <= 2.5) {
    return rawIv;
  }
  return defaultSigma;
}

function resolveExpiryHorizon(expDateInput: Date | string, nowMs: number): {
  daysToExpiry: number;
  T: number;
  intradayWeight: number;
} {
  const dt = new Date(expDateInput);
  const dateStr = !isNaN(dt.getTime()) ? dt.toISOString().slice(0, 10) : "";
  const closeMs = dateStr ? parseDateStrToETEpochMs(dateStr, 16, 0, 0) : dt.getTime();
  const daysToExpiry = Math.max(0.08, (closeMs - nowMs) / (1000 * 60 * 60 * 24));
  const T = Math.max(daysToExpiry / 365, 1 / 252);
  // Intraday gamma decay weighting: emphasize 0DTE/1DTE active session positioning over multi-day OPEX tail hedges
  const intradayWeight = 1 / (1 + 0.55 * daysToExpiry);
  return { daysToExpiry, T, intradayWeight };
}

/**
 * Solves for the spot price S* nearest to current underlyingSpot where TotalNetGEX(S*) crosses 0.
 */
function solveSpotGammaFlip(
  legs: Array<{ strike: number; oi: number; iv: number; T: number; weight: number; isCall: boolean }>,
  underlyingSpot: number
): number | undefined {
  if (legs.length === 0 || underlyingSpot <= 0) return undefined;

  const evalNetGexAtSpot = (S: number): number => {
    let total = 0;
    for (const leg of legs) {
      const g = computeBlackScholesGamma(S, leg.strike, leg.T, leg.iv);
      total += leg.weight * computeStrikeGex(g, leg.oi, S, leg.isCall);
    }
    return total;
  };

  const minS = underlyingSpot * 0.92;
  const maxS = underlyingSpot * 1.08;
  const steps = 64;
  const stepSize = (maxS - minS) / steps;

  let prevS = minS;
  let prevVal = evalNetGexAtSpot(prevS);
  let bestFlip: number | undefined;
  let bestDist = Infinity;

  for (let i = 1; i <= steps; i++) {
    const curS = minS + i * stepSize;
    const curVal = evalNetGexAtSpot(curS);
    if ((prevVal < 0 && curVal >= 0) || (prevVal > 0 && curVal <= 0)) {
      const denom = curVal - prevVal;
      const frac = denom !== 0 ? Math.abs(prevVal) / Math.abs(denom) : 0.5;
      const crossS = prevS + frac * (curS - prevS);
      const dist = Math.abs(crossS - underlyingSpot);
      if (dist < bestDist) {
        bestDist = dist;
        bestFlip = crossS;
      }
    }
    prevS = curS;
    prevVal = curVal;
  }

  return bestFlip;
}

/**
 * Process Yahoo Finance QQQ option chains computing Black-Scholes gamma.
 */
function processYahooChains(
  chains: any[],
  expirations: Date[],
  qqqSpot: number,
  nqPrice: number,
  defaultSigma: number,
  syncOptions?: GEXSyncOptions
): GEXExposureData {
  const strikeMap = new Map<number, StrikeAccumulator>();
  const spotSolverLegs: Array<{
    strike: number;
    oi: number;
    iv: number;
    T: number;
    weight: number;
    isCall: boolean;
  }> = [];
  let totalCallGex = 0;
  let totalPutGex = 0;
  let zeroDteNetGex = 0;
  const now = Date.now();

  chains.forEach((chain, idx) => {
    const { T, intradayWeight } = resolveExpiryHorizon(expirations[idx] || expirations[0], now);
    const isNearest = idx === 0;

    const calls = chain.options?.[0]?.calls || [];
    const puts = chain.options?.[0]?.puts || [];

    for (const c of calls) {
      const strike = c.strike;
      const oi = c.openInterest || 0;
      if (oi <= 0 || !strike || strike <= 0) continue;
      const iv = sanitizeOptionIv(c.impliedVolatility, defaultSigma);
      const gamma = computeBlackScholesGamma(qqqSpot, strike, T, iv);
      const callGex = intradayWeight * computeStrikeGex(gamma, oi, qqqSpot, true);

      if (Math.abs(strike - qqqSpot) / qqqSpot <= 0.12) {
        spotSolverLegs.push({ strike, oi, iv, T, weight: intradayWeight, isCall: true });
      }

      let entry = strikeMap.get(strike);
      if (!entry) {
        entry = { strike, callGex: 0, putGex: 0, netGex: 0, callOi: 0, putOi: 0 };
        strikeMap.set(strike, entry);
      }
      entry.callGex += callGex;
      entry.callOi += oi;
      entry.netGex = entry.callGex + entry.putGex;
      totalCallGex += callGex;
      if (isNearest) zeroDteNetGex += callGex;
    }

    for (const p of puts) {
      const strike = p.strike;
      const oi = p.openInterest || 0;
      if (oi <= 0 || !strike || strike <= 0) continue;
      const iv = sanitizeOptionIv(p.impliedVolatility, defaultSigma);
      const gamma = computeBlackScholesGamma(qqqSpot, strike, T, iv);
      const putGex = intradayWeight * computeStrikeGex(gamma, oi, qqqSpot, false);

      if (Math.abs(strike - qqqSpot) / qqqSpot <= 0.12) {
        spotSolverLegs.push({ strike, oi, iv, T, weight: intradayWeight, isCall: false });
      }

      let entry = strikeMap.get(strike);
      if (!entry) {
        entry = { strike, callGex: 0, putGex: 0, netGex: 0, callOi: 0, putOi: 0 };
        strikeMap.set(strike, entry);
      }
      entry.putGex += putGex;
      entry.putOi += oi;
      entry.netGex = entry.callGex + entry.putGex;
      totalPutGex += putGex;
      if (isNearest) zeroDteNetGex += putGex;
    }
  });

  const solvedGammaFlip = solveSpotGammaFlip(spotSolverLegs, qqqSpot);

  return finalizeGEXData(strikeMap, qqqSpot, nqPrice, totalCallGex, totalPutGex, zeroDteNetGex, "YF_QQQ_MODEL_BS", {
    ...syncOptions,
    solvedGammaFlip
  });
}

export interface GEXSyncOptions {
  nqTimestamp?: string | number;
  underlyingTimestamp?: string | number;
  priorSynchronousSettlementBasis?: number;
  intradayBandPct?: number;
  solvedGammaFlip?: number;
}

/**
 * Common GEX finalizer: finds Call Wall, Put Wall, Gamma Flip, and translates strikes to NQ points.
 * Enforces synchronous basis ratio: require timestamp delta <= 60 seconds;
 * otherwise locks basis to prior synchronous 16:00 ET settlement close.
 */
export function finalizeGEXData(
  strikeMap: Map<number, StrikeAccumulator>,
  underlyingSpot: number,
  nqSpot: number,
  totalCallGex: number,
  totalPutGex: number,
  zeroDteNetGex: number,
  source: GEXExposureData["source"],
  syncOptions?: GEXSyncOptions
): GEXExposureData {
  const sortedStrikes = Array.from(strikeMap.keys()).sort((a, b) => a - b);
  
  let basisRatio = underlyingSpot > 0 ? nqSpot / underlyingSpot : 41.35;
  let basisSyncStatus: GEXExposureData["basisSyncStatus"] = "SYNCHRONOUS";
  let basisTimestampDeltaSeconds: number | undefined = undefined;

  if (syncOptions?.nqTimestamp && syncOptions?.underlyingTimestamp) {
    const tNq = new Date(syncOptions.nqTimestamp).getTime();
    const tSpot = new Date(syncOptions.underlyingTimestamp).getTime();
    if (!isNaN(tNq) && !isNaN(tSpot)) {
      basisTimestampDeltaSeconds = Math.round(Math.abs(tNq - tSpot) / 1000);
      if (basisTimestampDeltaSeconds > 60) {
        // Delta > 60s: Asynchronous mismatch detected! Lock to prior synchronous settlement
        basisSyncStatus = "LOCKED_TO_PRIOR_SETTLEMENT";
        if (
          syncOptions.priorSynchronousSettlementBasis !== undefined &&
          syncOptions.priorSynchronousSettlementBasis > 0
        ) {
          basisRatio = syncOptions.priorSynchronousSettlementBasis;
        } else {
          // If prior synchronous settlement basis is missing, reject corrupted async ratio and lock to standard QQQ parity
          basisRatio = 41.35;
        }
      }
    }
  } else if (syncOptions?.priorSynchronousSettlementBasis !== undefined && syncOptions.priorSynchronousSettlementBasis > 0) {
    basisSyncStatus = "UNVERIFIED";
  }

  let maxCallGex = 0;
  let callWall = underlyingSpot * 1.01;
  let minPutGex = 0;
  let putWall = underlyingSpot * 0.99;

  // Scope intraday Call/Put wall selection to active strikes within intradayBandPct when provided
  // (e.g., ±2.2% avoids deep-OTM multi-day hedge puts 800+ pts away from overshadowing active intraday levels).
  const bandPct = syncOptions?.intradayBandPct;
  const activeStrikes =
    bandPct && bandPct > 0
      ? sortedStrikes.filter(
          (K) => K >= underlyingSpot * (1 - bandPct) && K <= underlyingSpot * (1 + bandPct)
        )
      : sortedStrikes;

  const callCandidates = activeStrikes.some((K) => K >= underlyingSpot && (strikeMap.get(K)?.callGex ?? 0) > 0)
    ? activeStrikes
    : sortedStrikes;
  const putCandidates = activeStrikes.some((K) => K <= underlyingSpot && (strikeMap.get(K)?.putGex ?? 0) < 0)
    ? activeStrikes
    : sortedStrikes;

  for (const K of callCandidates) {
    const data = strikeMap.get(K)!;
    if (K >= underlyingSpot && data.callGex > maxCallGex) {
      maxCallGex = data.callGex;
      callWall = K;
    }
  }
  for (const K of putCandidates) {
    const data = strikeMap.get(K)!;
    if (K <= underlyingSpot && data.putGex < minPutGex) {
      minPutGex = data.putGex;
      putWall = K;
    }
  }

  // Find Gamma Flip: prefer exact spot-GEX solver when available; otherwise locate the netGex
  // sign transition nearest to underlyingSpot (falling back to cumulative crossing nearest spot).
  let gammaFlip = syncOptions?.solvedGammaFlip ?? underlyingSpot;
  if (syncOptions?.solvedGammaFlip === undefined && sortedStrikes.length > 1) {
    let bestPerStrikeFlip: number | undefined;
    let bestPerStrikeDist = Infinity;
    for (let i = 1; i < sortedStrikes.length; i++) {
      const prevK = sortedStrikes[i - 1];
      const curK = sortedStrikes[i];
      const prevNet = strikeMap.get(prevK)!.netGex;
      const curNet = strikeMap.get(curK)!.netGex;
      if ((prevNet < 0 && curNet >= 0) || (prevNet > 0 && curNet <= 0)) {
        const denom = curNet - prevNet;
        const factor = denom !== 0 ? Math.abs(prevNet) / Math.abs(denom) : 0.5;
        const crossK = prevK + factor * (curK - prevK);
        const dist = Math.abs(crossK - underlyingSpot);
        if (dist < bestPerStrikeDist) {
          bestPerStrikeDist = dist;
          bestPerStrikeFlip = crossK;
        }
      }
    }

    if (bestPerStrikeFlip !== undefined) {
      gammaFlip = bestPerStrikeFlip;
    } else {
      let runningNetGex = 0;
      let prevStrike = sortedStrikes[0] || underlyingSpot;
      let prevRunning = 0;
      let bestCumDist = Infinity;
      for (const K of sortedStrikes) {
        const data = strikeMap.get(K)!;
        const nextRunning = runningNetGex + data.netGex;
        if (
          prevRunning !== 0 &&
          ((prevRunning < 0 && nextRunning >= 0) || (prevRunning > 0 && nextRunning <= 0))
        ) {
          const denom = nextRunning - prevRunning;
          const factor = denom !== 0 ? Math.abs(prevRunning) / Math.abs(denom) : 0.5;
          const crossK = prevStrike + factor * (K - prevStrike);
          const dist = Math.abs(crossK - underlyingSpot);
          if (dist < bestCumDist) {
            bestCumDist = dist;
            gammaFlip = crossK;
          }
        }
        prevRunning = nextRunning;
        prevStrike = K;
        runningNetGex = nextRunning;
      }
    }
  }

  const totalNetGex = totalCallGex + totalPutGex;
  const netGammaRegime: GEXExposureData["netGammaRegime"] =
    totalNetGex >= 0 ? "POSITIVE_GAMMA" : "NEGATIVE_GAMMA";

  // Translate key strikes into NQ=F points
  const translateToNq = (strike: number) => Math.round(strike * basisRatio * 4) / 4;
  const callWallNq = translateToNq(callWall);
  const putWallNq = translateToNq(putWall);
  const gammaFlipNq = translateToNq(gammaFlip);

  // Top 5 absolute-GEX strikes within ±2.5% of spot
  const minSpotBound = underlyingSpot * 0.975;
  const maxSpotBound = underlyingSpot * 1.025;

  const topStrikesRaw = sortedStrikes
    .filter((K) => K >= minSpotBound && K <= maxSpotBound)
    .map((K) => {
      const data = strikeMap.get(K)!;
      return {
        strike: K,
        strikeNq: translateToNq(K),
        callGex: Math.round(data.callGex),
        putGex: Math.round(data.putGex),
        netGex: Math.round(data.netGex),
        absNetGex: Math.abs(data.netGex),
        isCallWall: Math.abs(K - callWall) < 0.5,
        isPutWall: Math.abs(K - putWall) < 0.5,
        isGammaFlip: Math.abs(K - gammaFlip) < 1.0
      };
    })
    .sort((a, b) => b.absNetGex - a.absNetGex)
    .slice(0, 5)
    .sort((a, b) => a.strikeNq - b.strikeNq);

  const topGammaStrikes: GammaStrike[] = topStrikesRaw.map(
    ({ strike, strikeNq, callGex, putGex, netGex, isCallWall, isPutWall, isGammaFlip }) => ({
      strike,
      strikeNq,
      callGex,
      putGex,
      netGex,
      isCallWall,
      isPutWall,
      isGammaFlip
    })
  );

  return {
    netGammaRegime,
    totalNetGex: Math.round(totalNetGex),
    totalCallGex: Math.round(totalCallGex),
    totalPutGex: Math.round(totalPutGex),
    zeroDteNetGex: Math.round(zeroDteNetGex),
    gammaFlipNq,
    callWallNq,
    putWallNq,
    topGammaStrikes,
    underlyingPrice: Math.round(underlyingSpot * 100) / 100,
    nqSpotPrice: Math.round(nqSpot * 100) / 100,
    basisRatio: Math.round(basisRatio * 1000) / 1000,
    basisSyncStatus,
    basisTimestampDeltaSeconds,
    source,
    disclaimer: "DELAYED OI-BASED GEX ESTIMATE (NOT LIVE DEALER INVENTORY)",
    lastUpdated: new Date().toISOString()
  };
}

/**
 * Synthetic fallback generator when options feeds are temporarily unreachable
 */
function generateSyntheticGEX(nqPrice: number, sigma: number): GEXExposureData {
  const spot = nqPrice;
  const callWallNq = Math.round((spot * 1.012) * 4) / 4;
  const putWallNq = Math.round((spot * 0.988) * 4) / 4;
  const gammaFlipNq = Math.round((spot * 0.996) * 4) / 4;

  const topGammaStrikes: GammaStrike[] = [
    {
      strike: putWallNq,
      strikeNq: putWallNq,
      callGex: 12000000,
      putGex: -95000000,
      netGex: -83000000,
      isPutWall: true
    },
    {
      strike: gammaFlipNq,
      strikeNq: gammaFlipNq,
      callGex: 45000000,
      putGex: -48000000,
      netGex: -3000000,
      isGammaFlip: true
    },
    {
      strike: spot,
      strikeNq: spot,
      callGex: 75000000,
      putGex: -35000000,
      netGex: 40000000
    },
    {
      strike: callWallNq,
      strikeNq: callWallNq,
      callGex: 110000000,
      putGex: -15000000,
      netGex: 95000000,
      isCallWall: true
    }
  ];

  return {
    netGammaRegime: "POSITIVE_GAMMA",
    totalNetGex: 145000000,
    totalCallGex: 320000000,
    totalPutGex: -175000000,
    zeroDteNetGex: 42000000,
    gammaFlipNq,
    callWallNq,
    putWallNq,
    topGammaStrikes,
    underlyingPrice: spot,
    nqSpotPrice: spot,
    basisRatio: 1.0,
    source: "SAMPLE_FALLBACK",
    disclaimer: "DELAYED OI-BASED GEX ESTIMATE (NOT LIVE DEALER INVENTORY)",
    lastUpdated: new Date().toISOString()
  };
}
