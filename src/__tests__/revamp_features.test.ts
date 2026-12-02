import { describe, it, expect } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { parsePnlFromText } from "../lib/journal/pnlOverlayReader";
import { normalizeExtractedJournalMetrics } from "../lib/journal/aiExtractor";
import { detectRrBoxFromRgba } from "../lib/journal/chartBoxDetector";
import { computeJournalAnalyticsFromTrades } from "../lib/db";
import { buildPlainEnglishBrief } from "../lib/market/plainEnglishBrief";
import { evaluateBiasAndRegime } from "../lib/market/regime";
import { evaluateLayer2DirectionalScore } from "../lib/market/directionalScore";
import { generateTacticalPlaybook } from "../lib/market/playbook";
import { getCMESessionInfo } from "../lib/market/sessionClock";
import { getUpcomingSessionNews } from "../lib/market/economicCalendar";
import {
  SqliteCalibrationRepository,
  isLegacySyntheticSeedPrediction
} from "../lib/calibration/store";
import {
  computePredictionGrade,
  mapScorecardToFactorKeys
} from "../lib/calibration/grader";
import { computeCalibrationSummary } from "../lib/calibration/optimizer";
import { OpenBriefData, OHLCVBar } from "../types/market";
import { DailyPrediction } from "../types/calibration";

describe("Revamped MinBook Features & Audit Integrity", () => {
  describe("1. Screenshot Green/Red P&L Overlay Parser", () => {
    it("parses green profit overlay strings accurately", () => {
      const res1 = parsePnlFromText("+$420.00", "GREEN");
      expect(res1?.pnlDollars).toBe(420);
      expect(res1?.overlayColor).toBe("GREEN");
      expect(res1?.confidence).toBe("HIGH");

      const res2 = parsePnlFromText("Open P&L +$1,250.50 (+2.15%)", "GREEN");
      expect(res2?.pnlDollars).toBe(1250.5);
      expect(res2?.overlayColor).toBe("GREEN");
    });

    it("parses red loss overlay strings including parentheses and missing minus sign", () => {
      const res1 = parsePnlFromText("-$250.00", "RED");
      expect(res1?.pnlDollars).toBe(-250);
      expect(res1?.overlayColor).toBe("RED");

      const res2 = parsePnlFromText("($185.75)", "RED");
      expect(res2?.pnlDollars).toBe(-185.75);
      expect(res2?.overlayColor).toBe("RED");

      // If OCR drops the '-' on a confirmed RED overlay, colorHint enforces negative sign
      const res3 = parsePnlFromText("$310.00", "RED");
      expect(res3?.pnlDollars).toBe(-310);
      expect(res3?.overlayColor).toBe("RED");
    });

    it("ignores NQ index prices, percentages, and timestamps", () => {
      const noisy = "09:34:15 26276.75 +1.25% Realized: +$540.00";
      const res = parsePnlFromText(noisy, "GREEN");
      expect(res?.pnlDollars).toBe(540);
    });

    it("ignores bare chart integer noise and normalizes AI chart R:R box metrics", () => {
      expect(parsePnlFromText("1", "RED")).toBeNull();
      expect(parsePnlFromText("16", "RED")).toBeNull();

      const bullMetrics = normalizeExtractedJournalMetrics({
        entryTimeET: "09:30 ET",
        entryPrice: 27225,
        stopPrice: 27182.5,
        targetPrice: 27438.5,
      });
      expect(bullMetrics.direction).toBe("LONG");
      expect(bullMetrics.biasLabel).toBe("BULLISH (LONG)");
      expect(bullMetrics.entryTimeET).toBe("09:30 ET");
      expect(bullMetrics.stopPts).toBe(42.5);
      expect(bullMetrics.tpPts).toBe(213.5);
      expect(bullMetrics.rrRatio).toBe(5.02);

      const bearMetrics = normalizeExtractedJournalMetrics({
        entryTimeET: "09:41 ET",
        direction: "SHORT",
        entryPrice: 27500,
        stopPrice: 27532,
        targetPrice: 27420,
        pnlDollars: 380,
      });
      expect(bearMetrics.biasLabel).toBe("BEARISH (SHORT)");
      expect(bearMetrics.stopPts).toBe(32);
      expect(bearMetrics.tpPts).toBe(80);
      expect(bearMetrics.rrRatio).toBe(2.5);
      expect(bearMetrics.overlayColor).toBe("GREEN");

      // Compute average R:R strictly from green/red chart boxes (no order fills or $ P&L required)
      const analytics = computeJournalAnalyticsFromTrades([
        {
          id: "t1",
          userId: "u1",
          tradeDate: "2026-12-01",
          symbol: "MNQ",
          direction: "LONG",
          entryPrice: 27225,
          stopPrice: 27182.5,
          targetPrice: 27438.5,
          exitPrice: 0,
          stopPts: 42.5,
          tpPts: 213.5,
          contracts: 1,
          plannedRiskDollars: 0,
          plannedTargetDollars: 0,
          actualPnlDollars: 0,
          actualPnlR: 0,
          maeR: 0,
          mfeR: 0,
          stoppedOut: false,
          entryTimeET: "09:30 ET",
          exitTimeET: "",
          retraceLevelUsed: "",
          notes: "",
          aiMetrics: bullMetrics,
          createdAt: new Date().toISOString(),
        },
        {
          id: "t2",
          userId: "u1",
          tradeDate: "2026-12-02",
          symbol: "MNQ",
          direction: "SHORT",
          entryPrice: 27500,
          stopPrice: 27532,
          targetPrice: 27420,
          exitPrice: 0,
          stopPts: 32,
          tpPts: 80,
          contracts: 1,
          plannedRiskDollars: 0,
          plannedTargetDollars: 0,
          actualPnlDollars: 0,
          actualPnlR: 0,
          maeR: 0,
          mfeR: 0,
          stoppedOut: false,
          entryTimeET: "09:41 ET",
          exitTimeET: "",
          retraceLevelUsed: "",
          notes: "",
          aiMetrics: bearMetrics,
          createdAt: new Date().toISOString(),
        },
      ]);
      expect(analytics.avgRR).toBe(3.76);
      expect(analytics.avgRRSource).toBe("CHART_BOX");
      expect(analytics.rrSampleSize).toBe(2);
    });
  });

  describe("2. Plain-English Quant Bias, Bounce Areas & Target Areas", () => {
    const sampleBrief: OpenBriefData = {
      tradeDate: "2026-11-24",
      generatedAt: "2026-11-24T14:25:00.000Z",
      instrument: "NQ",
      underlyingAsset: "NQ=F",
      quote: {
        symbol: "NQ=F",
        displaySymbol: "NQ",
        price: 26300,
        change: 80,
        changePercent: 0.3,
        high: 26320,
        low: 26180,
        open: 26220,
        previousClose: 26220,
        volume: 100000,
        timestamp: "2026-11-24T14:25:00.000Z",
        source: "Yahoo Finance",
        status: "DELAYED",
        stalenessSeconds: 900
      },
      sessionMetrics: {
        pdh: 26420,
        pdl: 26100,
        pdc: 26220,
        pdMid: 26260,
        onh: 26350,
        onl: 26180,
        onMid: 26265,
        sessionVwap: 26270,
        globexVwap: 26270,
        priorDayRthVwap: 26240,
        rthSessionVwap: 26270,
        vwapCalculationMode: "VOLUME_WEIGHTED",
        htf50Retrace: 26250,
        htf618Retrace: 26210,
        htf705Retrace: 26175,
        htfImpulseDirection: "BULLISH",
        htfImpulseHigh: 26450,
        htfImpulseLow: 26050,
        expectedMove1SD: 220,
        expectedMoveStraddle: 175,
        upper1SD: 26440,
        lower1SD: 26000,
        upperStraddle: 26395,
        lowerStraddle: 26045,
        overnightRangeConsumedPercent: 48,
        atr14Daily: 250,
        atr15mIntraday: 28,
        atrOpen15m: 30,
        overnightRange: 170,
        overnightInventory: "BULLISH_IMBALANCE",
        inventoryPercent: 72,
        openingGap: 80,
        openingLocation: "INSIDE_UPPER_GLOBEX"
      },
      keyLevels: [
        {
          id: "lvl-vwap",
          name: "Session VWAP",
          shortName: "Session VWAP",
          price: 26270,
          role: "RETRACE ZONE",
          distancePoints: -30,
          distancePercent: -0.11,
          timeframe: "INTRADAY",
          note: "VWAP"
        },
        {
          id: "lvl-onmid",
          name: "Overnight Midpoint",
          shortName: "ON Mid",
          price: 26265,
          role: "RETRACE ZONE",
          distancePoints: -35,
          distancePercent: -0.13,
          timeframe: "GLOBEX",
          note: "ON Mid"
        },
        {
          id: "lvl-pdc",
          name: "Prior Day Close",
          shortName: "PDC",
          price: 26220,
          role: "EQUILIBRIUM",
          distancePoints: -80,
          distancePercent: -0.3,
          timeframe: "DAILY",
          note: "PDC"
        },
        {
          id: "lvl-onh",
          name: "Overnight High",
          shortName: "ONH",
          price: 26350,
          role: "TARGET",
          distancePoints: 50,
          distancePercent: 0.19,
          timeframe: "GLOBEX",
          note: "ONH"
        },
        {
          id: "lvl-pdh",
          name: "Prior Day High",
          shortName: "PDH",
          price: 26420,
          role: "TARGET",
          distancePoints: 120,
          distancePercent: 0.46,
          timeframe: "DAILY",
          note: "PDH"
        }
      ],
      bias: {
        verdict: "CONTINUATION FAVORED (BULLISH)",
        confidence: "HIGH",
        htfTrend: "BULLISH",
        chopRisk: "LOW",
        regimeRiskMultiplier: 1.0,
        summary: "Bullish",
        drivers: [],
        risks: [],
        idealRetraceZone: {
          startPrice: 26265,
          endPrice: 26275,
          description: "VWAP/ON Mid"
        }
      },
      tacticalPlan: {
        singleTradeDirective: "Buy pullback",
        trader5Answers: {} as any,
        retraceAnalysis: {} as any,
        scenarios: [],
        sessionPhase: "PRE_MARKET_LOCK",
        executionSubPhase: "PRE_BELL",
        isDelayedFeedWarningActive: false,
        delayedFeedBannerText: "",
        layer2DirectionalScore: {
          signals: [
            { id: "compositeLocation", name: "Location", score: 1, impact: "BULLISH", weight: 1, detail: "" },
            { id: "smtBreadth", name: "SMT", score: 1, impact: "BULLISH", weight: 1, detail: "" },
            { id: "macroImpulse", name: "Macro", score: 1, impact: "BULLISH", weight: 1, detail: "" },
            { id: "openingFlow", name: "Flow", score: 0, impact: "NEUTRAL", weight: 1, detail: "" }
          ],
          totalScore: 3,
          direction: "BULLISH",
          verdict: "CONTINUATION FAVORED (BULLISH)",
          confidence: "HIGH",
          summary: ""
        },
        timelineGuide: {} as any,
        vwapPlaybook: {} as any
      },
      macro: {
        vix: { symbol: "^VIX", name: "VIX", value: 18, change: -0.5, status: "LIVE", source: "YF", regime: "NORMAL", note: "" },
        us10y: { symbol: "^TNX", name: "10Y", value: 4.2, change: -0.02, status: "LIVE", source: "YF", regime: "NORMAL", note: "" },
        dxy: { symbol: "DX-Y.NYB", name: "DXY", value: 105, change: -0.1, status: "LIVE", source: "YF", regime: "NORMAL", note: "" },
        megaCaps: [],
        events: [],
        dealerGammaTilt: { regime: "POSITIVE", source: "DERIVED_HEURISTIC", note: "" }
      },
      dataSource: {
        providerName: "Yahoo Finance",
        quoteStatus: "DELAYED",
        levelsStatus: "DERIVED",
        lastUpdated: "2026-11-24T14:25:00.000Z",
        cacheExpiresAt: "2026-11-24T14:26:00.000Z",
        notice: ""
      }
    };

    it("produces plain-English quant facts, gameplan, bounce areas, and target areas", () => {
      const result = buildPlainEnglishBrief(sampleBrief);
      expect(result.direction).toBe("BULLISH");
      expect(result.scoreSummary).toContain("3 of 4");
      expect(result.quantFacts.length).toBeGreaterThanOrEqual(3);
      expect(result.gameplan.stopHunt.badge.length).toBeGreaterThan(0);
      expect(["AT_WICK", "EXTRA_ROOM"]).toContain(result.gameplan.stopLoss.mode);
      expect(result.gameplan.keyTips.length).toBe(4);
      expect(result.bounceAreas.some((b) => b.price === 26270)).toBe(true);
      expect(result.targetAreas.some((t) => t.price === 26350)).toBe(true);
      expect(result.targetAreas.every((t) => t.price > sampleBrief.quote.price)).toBe(true);
    });

    it("warns against early pre-sweep entries and vulnerable stops during 09:30–09:42 ET", () => {
      const openSweepTime = new Date("2026-11-24T09:35:00-05:00");
      const openBrief: OpenBriefData = {
        ...sampleBrief,
        quote: { ...sampleBrief.quote, price: 26240 },
        sessionMetrics: {
          ...sampleBrief.sessionMetrics,
          onl: 26185,
          londonLow: 26190,
          onMid: 26265,
          sessionVwap: 26230
        }
      };
      const out = buildPlainEnglishBrief(openBrief, openSweepTime);
      expect(out.gameplan.stopHunt.shouldWait).toBe(true);
      expect(out.gameplan.stopHunt.detail).toContain("09:30–09:42 ET");
      expect(out.gameplan.stopLoss.badge).toContain("WAIT FOR SWEEP OR CLEAR POOL");
    });
  });

  describe("3. Clean & True Audit Invariants", () => {
    it("never seeds fake synthetic predictions on an empty audit database", async () => {
      const memoryDb = new DatabaseSync(":memory:");
      const repo = new SqliteCalibrationRepository(memoryDb);

      const summary = await computeCalibrationSummary(repo);
      expect(summary.totalPredictions).toBe(0);
      expect(summary.gradedSessions).toBe(0);
      expect(summary.history.length).toBe(0);
      expect(summary.overallBiasAccuracy).toBe(0);
    });

    it("identifies pre-launch synthetic seed rows while keeping real frozen predictions", () => {
      expect(isLegacySyntheticSeedPrediction("2026-11-20", "2026-11-20T09:25:00.000Z")).toBe(true);
      expect(isLegacySyntheticSeedPrediction("2026-11-24", "2026-11-24T14:32:03.834Z")).toBe(false);
      expect(isLegacySyntheticSeedPrediction("2026-11-25", "2026-11-25T09:25:00.000Z")).toBe(false);
    });

    it("maps all 4 orthogonal Layer 2 signals including openingFlow", () => {
      const mapped = mapScorecardToFactorKeys([
        { factor: "Composite HTF / Auction Location", score: 1 },
        { factor: "Cross-Index SMT + Breadth", score: -1 },
        { factor: "23h Macro Impulse via ZN/DX", score: 1 },
        { factor: "Opening Flow (VWWR)", score: 1 }
      ]);
      expect(mapped.compositeLocation).toBe(1);
      expect(mapped.smtBreadth).toBe(-1);
      expect(mapped.macroImpulse).toBe(1);
      expect(mapped.openingFlow).toBe(1);
    });

    it("grades STAND ASIDE / HIGH VOL as TRUE when sharp two-way reversals occur", () => {
      const cautionPred: DailyPrediction = {
        id: "pred_2026-11-24",
        targetTradeDate: "2026-11-24",
        frozenAtEt: "2026-11-24T14:32:03.834Z",
        modelVersion: "v1.0",
        spotAtFreeze: 26276.75,
        biasVerdict: "STAND ASIDE / HIGH VOL",
        confidenceTier: "HIGH",
        archetype: "OPEN-TEST-DRIVE",
        stopHuntLikelihood: "MODERATE",
        stopHuntTargetLevel: null,
        primaryRetraceLevels: { vwap: 26592, onMid: 26589, pdc: 26808, htf50: 26407, htf618: 26744 },
        liquidityDraws: { onh: 27036, onl: 26142, pdh: 27137, pdl: 25426 },
        regimeInputs: { factorScores: {}, atr15m: 35 },
        status: "PENDING_GRADE",
        createdAt: "2026-11-24T14:32:03.834Z"
      };

      // Open 26364, flushes -172 pts to 26192, rips +145 pts to 26509 -> sharp two-way reversal
      const bars: OHLCVBar[] = [
        { timestamp: "2026-11-24T14:30:00.000Z", open: 26364, high: 26380, low: 26192, close: 26250, volume: 5000 },
        { timestamp: "2026-11-24T14:40:00.000Z", open: 26250, high: 26509, low: 26240, close: 26480, volume: 6000 },
        { timestamp: "2026-11-24T15:00:00.000Z", open: 26480, high: 26490, low: 26410, close: 26431, volume: 4000 }
      ];

      const grade = computePredictionGrade(cautionPred, bars, 35);
      expect(grade).not.toBeNull();
      expect(grade?.biasCorrect).toBe(true);
      expect(grade?.chopWarningCorrect).toBe(true);
    });
  });

  describe("4. 24/5 Session-Aware Brief & Dynamic Timing (Asia, London, NY PM)", () => {
    const baseSampleBrief: OpenBriefData = {
      tradeDate: "2026-11-24",
      generatedAt: "2026-11-24T19:50:00.000Z",
      instrument: "NQ",
      underlyingAsset: "NQ=F",
      quote: {
        symbol: "NQ=F",
        displaySymbol: "NQ",
        price: 26240,
        change: -40,
        changePercent: -0.15,
        high: 26390,
        low: 26120,
        open: 26280,
        previousClose: 26280,
        volume: 210000,
        timestamp: "2026-11-24T19:50:00.000Z",
        source: "Yahoo Finance",
        status: "DELAYED",
        stalenessSeconds: 900
      },
      sessionMetrics: {
        pdh: 26420,
        pdl: 26100,
        pdc: 26280,
        pdMid: 26260,
        onh: 26350,
        onl: 26180,
        onMid: 26265,
        asiaHigh: 26310,
        asiaLow: 26210,
        sessionVwap: 26270,
        globexVwap: 26268,
        priorDayRthVwap: 26240,
        rthSessionVwap: 26270,
        vwapCalculationMode: "VOLUME_WEIGHTED",
        htf50Retrace: 26250,
        htf618Retrace: 26210,
        htf705Retrace: 26175,
        htfImpulseDirection: "BULLISH",
        htfImpulseHigh: 26450,
        htfImpulseLow: 26050,
        expectedMove1SD: 220,
        expectedMoveStraddle: 175,
        upper1SD: 26440,
        lower1SD: 26000,
        upperStraddle: 26395,
        lowerStraddle: 26045,
        overnightRangeConsumedPercent: 48,
        atr14Daily: 250,
        atr15mIntraday: 42,
        atrOpen15m: 686,
        overnightRange: 170,
        overnightInventory: "BALANCED",
        inventoryPercent: 52,
        openingGap: -40,
        openingLocation: "INSIDE_LOWER_GLOBEX"
      },
      keyLevels: [
        {
          id: "lvl-vwap",
          name: "Session VWAP",
          shortName: "Session VWAP",
          price: 26270,
          role: "EQUILIBRIUM",
          distancePoints: 30,
          distancePercent: 0.11,
          timeframe: "INTRADAY",
          note: "VWAP"
        },
        {
          id: "lvl-onh",
          name: "Overnight High",
          shortName: "ONH",
          price: 26350,
          role: "LIQUIDITY POOL",
          distancePoints: 110,
          distancePercent: 0.42,
          timeframe: "GLOBEX",
          note: "ONH"
        },
        {
          id: "lvl-onl",
          name: "Overnight Low",
          shortName: "ONL",
          price: 26180,
          role: "LIQUIDITY POOL",
          distancePoints: -60,
          distancePercent: -0.23,
          timeframe: "GLOBEX",
          note: "ONL"
        }
      ],
      bias: {
        verdict: "CONTINUATION FAVORED (BEARISH)",
        confidence: "MODERATE",
        htfTrend: "BEARISH",
        chopRisk: "LOW",
        regimeRiskMultiplier: 1.0,
        summary: "Bearish pressure below VWAP.",
        drivers: [],
        risks: [],
        idealRetraceZone: { startPrice: 26265, endPrice: 26280, description: "VWAP/PDC" }
      },
      tacticalPlan: {
        cmePhase: "POST_WINDOW_RECAP",
        sessionPhase: "POST_WINDOW_RECAP",
        executionSubPhase: "WINDOW_CLOSED",
        isDelayedFeedWarningActive: false,
        delayedFeedBannerText: "",
        singleTradeDirective: "",
        scenarios: [],
        retraceAnalysis: {
          isRetraceProbable: true,
          likelihoodTier: "MODERATE",
          factorScorecard: [
            { factor: "Location", score: -1, impact: "BEARISH", detail: "Below VWAP" },
            { factor: "SMT", score: 0, impact: "NEUTRAL", detail: "Synced" },
            { factor: "Macro", score: -1, impact: "BEARISH", detail: "Rates up" },
            { factor: "Flow", score: -1, impact: "BEARISH", detail: "Sellers" }
          ],
          archetype: "OPEN-TEST-DRIVE (HIGH RETRACE PROBABILITY)",
          retraceType: "DEEP TO VWAP/ON-MID",
          verdictHeadline: "",
          explanation: "",
          expectedPullbackDepthPts: 25,
          retraceActionAdvice: ""
        },
        trader5Answers: {
          stopHuntProbability: "HIGH (ATR WIDE)"
        } as any,
        timelineGuide: {} as any,
        vwapPlaybook: {} as any
      },
      macro: {
        vix: { symbol: "^VIX", name: "VIX", value: 18, change: 0, changePercent: 0, status: "LIVE", source: "YF", regime: "NORMAL", note: "" },
        us10y: { symbol: "^TNX", name: "US10Y", value: 4.3, change: 0, changePercent: 0, status: "LIVE", source: "YF", regime: "NORMAL", note: "" },
        dxy: { symbol: "DX-Y.NYB", name: "DXY", value: 106, change: 0, changePercent: 0, status: "LIVE", source: "YF", regime: "NORMAL", note: "" },
        megaCaps: [],
        dealerGammaTilt: { regime: "POSITIVE", source: "DERIVED_HEURISTIC", note: "" },
        events: [
          {
            id: "morning-news",
            date: "2026-11-24",
            timeET: "10:00 AM",
            event: "CB Consumer Confidence",
            country: "USD",
            impact: "HIGH",
            folderColor: "RED",
            alert: true,
            isNearOpenWindow: true,
            notes: "Morning release"
          }
        ]
      },
      dataSource: {
        providerName: "Yahoo Finance",
        quoteStatus: "DELAYED",
        levelsStatus: "DERIVED",
        lastUpdated: "2026-11-24T19:50:00Z",
        cacheExpiresAt: "2026-11-24T19:51:00Z",
        notice: ""
      }
    };

    it("detects 2:50 PM ET as NY_PM and avoids stale morning sweep/window/news text", () => {
      const twoFiftyPm = new Date("2026-11-24T14:50:00-05:00");
      const sessionInfo = getCMESessionInfo(twoFiftyPm);
      expect(sessionInfo.activeSession).toBe("NY_PM");
      expect(sessionInfo.activeSessionLabel).toBe("NY PM SESSION");
      expect(sessionInfo.isMarketOpen).toBe(true);
      expect(sessionInfo.activeSessionCountdown).toContain("Close");

      // 10:00 AM event is 4h50m in the past at 2:50 PM ET -> not imminent
      const news = getUpcomingSessionNews(baseSampleBrief.macro.events, twoFiftyPm, "2026-11-24", 75);
      expect(news.imminent.length).toBe(0);
      expect(news.laterToday.length).toBe(0);

      const out = buildPlainEnglishBrief(baseSampleBrief, twoFiftyPm);
      expect(out.gameplan.activeSession).toBe("NY_PM");
      expect(out.gameplan.stopHunt.detail).not.toContain("9:30");
      expect(out.gameplan.stopLoss.detail).toContain("~42 pts");
      expect(out.gameplan.keyTips[0].value).toContain("NY Afternoon (PM)");
      expect(out.gameplan.keyTips[1].value).toContain("No high-impact US news remaining");
    });

    it("adapts cleanly for Asia (20:20 ET) and London (04:15 ET) sessions", () => {
      const asiaTime = new Date("2026-11-24T20:20:00-05:00");
      const asiaSession = getCMESessionInfo(asiaTime);
      expect(asiaSession.activeSession).toBe("ASIA");
      expect(asiaSession.activeSessionLabel).toBe("ASIA SESSION");
      expect(asiaSession.activeSessionCountdown).toContain("London");

      const asiaOut = buildPlainEnglishBrief(baseSampleBrief, asiaTime);
      expect(asiaOut.gameplan.activeSession).toBe("ASIA");
      expect(asiaOut.gameplan.stopHunt.detail).not.toContain("9:30");
      expect(asiaOut.gameplan.keyTips[0].value).toContain("Asia Session live");
      expect(asiaOut.quantFacts.some((f) => f.label === "Asia Session Positioning")).toBe(true);

      const londonTime = new Date("2026-11-24T04:15:00-05:00");
      const londonOut = buildPlainEnglishBrief(baseSampleBrief, londonTime);
      expect(londonOut.gameplan.activeSession).toBe("LONDON");
      expect(londonOut.gameplan.stopHunt.detail).toContain("London session");
      expect(londonOut.gameplan.keyTips[0].value).toContain("London Session live");
    });

    it("resolves clear intraday directional bias at the open without defaulting to chop", () => {
      const openTime = new Date("2026-11-24T09:31:00-05:00");
      const openSession = getCMESessionInfo(openTime);

      // (a) Intraday bearish breakdown below PDC, VWAP, and ON Mid on a bullish 5D HTF trend
      const bearMetrics = {
        ...baseSampleBrief.sessionMetrics,
        htfImpulseDirection: "BULLISH" as const,
        pdc: 27540,
        pdMid: 27480,
        onMid: 27389,
        sessionVwap: 27377,
        onh: 27510,
        onl: 27290,
        inventoryPercent: 52,
      };
      const bearSpot = 27341;
      const bearBias = evaluateBiasAndRegime(bearSpot, bearMetrics);
      expect(bearBias.verdict).toBe("CONTINUATION FAVORED (BEARISH)");

      // (b) Trapped overnight longs below ON Mid should resolve plain-English & gameplan direction to BEARISH
      const trappedLongMetrics = {
        ...baseSampleBrief.sessionMetrics,
        inventoryPercent: 85,
        onMid: 26300,
        sessionVwap: 26290,
        pdc: 26280,
      };
      const trappedBias = evaluateBiasAndRegime(26250, trappedLongMetrics);
      const trappedPlan = generateTacticalPlaybook(26250, trappedLongMetrics, trappedBias, {
        sessionInfo: openSession,
      });
      expect(trappedPlan.trader5Answers.biasDirection).toBe("BEARISH CONTINUATION");
      const trappedPlain = buildPlainEnglishBrief(
        {
          ...baseSampleBrief,
          quote: { ...baseSampleBrief.quote, price: 26250 },
          sessionMetrics: trappedLongMetrics,
          bias: trappedBias,
          tacticalPlan: trappedPlan,
          sessionInfo: openSession,
        },
        openTime
      );
      expect(trappedPlain.direction).toBe("BEARISH");
      expect(trappedPlain.verdictTitle).toContain("Lean Bearish");
      expect(trappedPlain.horizonPredictions.every((h) => h.bias === "BEARISH")).toBe(true);

      // (c) Opening-bell tiebreaker when signals split gently (totalScore near 0 / ±1)
      const splitScore = evaluateLayer2DirectionalScore({
        currentPrice: 26305,
        metrics: {
          ...baseSampleBrief.sessionMetrics,
          sessionVwap: 26280,
          onMid: 26275,
          pdc: 26320,
          inventoryPercent: 52,
        },
        htfTrend: "BULLISH",
      });
      expect(splitScore.direction).toBe("BULLISH");
      expect(splitScore.verdict).toBe("CONTINUATION FAVORED (BULLISH)");
    });

    it("detects TradingView green/red R:R box pixel geometry and reconciles misread internal pills", () => {
      // (a) Synthetic 320x320 dark chart with a LONG box: green y=40..210 (171px), red y=211..269 (59px)
      const width = 320;
      const height = 320;
      const rgbaLong = new Uint8Array(width * height * 4);
      for (let i = 0; i < width * height; i++) {
        rgbaLong[i * 4] = 12;
        rgbaLong[i * 4 + 1] = 15;
        rgbaLong[i * 4 + 2] = 20;
        rgbaLong[i * 4 + 3] = 255;
      }
      for (let y = 40; y <= 269; y++) {
        for (let x = 90; x <= 140; x++) {
          const idx = (y * width + x) * 4;
          if (y <= 210) {
            // Shaded teal-green TP box
            rgbaLong[idx] = 15;
            rgbaLong[idx + 1] = 48;
            rgbaLong[idx + 2] = 42;
          } else {
            // Shaded crimson-red SL box
            rgbaLong[idx] = 48;
            rgbaLong[idx + 1] = 18;
            rgbaLong[idx + 2] = 22;
          }
        }
      }
      const longBox = detectRrBoxFromRgba(rgbaLong, width, height, 4);
      expect(longBox).not.toBeNull();
      expect(longBox?.direction).toBe("LONG");
      expect(longBox?.greenHeightPx).toBe(171);
      expect(longBox?.redHeightPx).toBe(58);
      expect(longBox?.pixelRR).toBeCloseTo(2.95, 1);

      // (b) Synthetic SHORT box: red y=50..89 (40px), green y=90..209 (120px)
      const rgbaShort = new Uint8Array(width * height * 4);
      for (let y = 50; y <= 209; y++) {
        for (let x = 100; x <= 145; x++) {
          const idx = (y * width + x) * 4;
          if (y <= 89) {
            rgbaShort[idx] = 50;
            rgbaShort[idx + 1] = 18;
            rgbaShort[idx + 2] = 20;
          } else {
            rgbaShort[idx] = 14;
            rgbaShort[idx + 1] = 46;
            rgbaShort[idx + 2] = 40;
          }
        }
      }
      const shortBox = detectRrBoxFromRgba(rgbaShort, width, height, 4);
      expect(shortBox).not.toBeNull();
      expect(shortBox?.direction).toBe("SHORT");
      expect(shortBox?.pixelRR).toBeCloseTo(3.0, 1);

      // (c) Reconciles Gemini picking internal FVG pill (27,223.00 -> 1:5.32) against 2.90 pixel R:R
      const repaired = normalizeExtractedJournalMetrics(
        {
          entryTimeET: "09:30 ET",
          direction: "LONG",
          entryPrice: 27223,
          stopPrice: 27182.5,
          stopPts: 40.5,
          targetPrice: 27438.5,
          tpPts: 215.5,
          rrRatio: 5.32,
        },
        longBox
      );
      expect(repaired.extractorVersion).toBe(2);
      expect(repaired.direction).toBe("LONG");
      expect(repaired.entryPrice).toBeGreaterThan(27245);
      expect(repaired.entryPrice).toBeLessThan(27252);
      expect(repaired.stopPts).toBeGreaterThan(64);
      expect(repaired.stopPts).toBeLessThan(68);
      expect(repaired.rrRatio).toBeCloseTo(longBox!.pixelRR, 1);

      // (d) Preserves exact Gemini prices when R:R already matches pixel geometry within tolerance
      const accurate = normalizeExtractedJournalMetrics(
        {
          entryTimeET: "09:30 ET",
          direction: "LONG",
          entryPrice: 27246.25,
          stopPrice: 27182.5,
          targetPrice: 27438.5,
        },
        longBox
      );
      expect(accurate.entryPrice).toBe(27246.25);
      expect(accurate.stopPts).toBe(63.75);
      expect(accurate.tpPts).toBe(192.25);
      expect(accurate.extractorVersion).toBe(2);
    });
  });
});
