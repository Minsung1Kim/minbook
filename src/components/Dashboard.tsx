"use client";

import React, { useState, useEffect, useCallback, useRef, useMemo } from "react";
import dynamic from "next/dynamic";
import { Header } from "@/components/Header";
import { KeyLevelsTable } from "@/components/KeyLevelsTable";
import { OpenBriefData, KeyLevel } from "@/types/market";
import { UserProfile } from "@/types/app";
import { useTimezone } from "@/context/TimezoneContext";
import { buildPlainEnglishBrief, ActionableArea } from "@/lib/market/plainEnglishBrief";
import { build12HourReplayFrames } from "@/lib/market/replay";
import { Tabs, TabsList, TabsTrigger, TabsContent } from "@/components/ui/tabs";
import {
  RefreshCw,
  AlertTriangle,
  AlertCircle,
  TrendingUp,
  TrendingDown,
  Target,
  ArrowUpRight,
  Copy,
  Check,
  ChevronDown,
  ChevronUp,
  ChevronLeft,
  ChevronRight,
  Clock,
  ShieldAlert,
  BarChart3,
} from "lucide-react";

const MinBookChart = dynamic(() => import("@/components/chart/MinBookChart"), {
  ssr: false,
  loading: () => (
    <div className="h-[320px] sm:h-[440px] lg:h-[540px] xl:h-[600px] 2xl:h-[660px] w-full rounded-lg bg-zinc-950 border border-zinc-800/80 flex items-center justify-center">
      <div className="flex items-center space-x-2 text-xs text-zinc-400 font-mono">
        <RefreshCw className="w-4 h-4 animate-spin text-zinc-300" />
        <span>LOADING CHART...</span>
      </div>
    </div>
  ),
});

export function Dashboard() {
  const [selectedInstrument, setSelectedInstrument] = useState<"NQ" | "MNQ">("NQ");
  const [brief, setBrief] = useState<OpenBriefData | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [refreshing, setRefreshing] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);

  const [profiles, setProfiles] = useState<UserProfile[]>([]);
  const [currentProfile, setCurrentProfile] = useState<UserProfile | null>(null);

  const [isAutoRefreshOn, setIsAutoRefreshOn] = useState<boolean>(true);
  const [refreshIntervalSec] = useState<number>(10);
  const [countdown, setCountdown] = useState<number>(10);
  const [secondsAgo, setSecondsAgo] = useState<number>(0);
  const [nowTick, setNowTick] = useState<number>(() => Date.now());
  const lastFetchedTimeRef = useRef<number>(Date.now());
  const previousPriceRef = useRef<number | null>(null);
  const [priceFlash, setPriceFlash] = useState<"up" | "down" | null>(null);

  const [focusedLevel, setFocusedLevel] = useState<KeyLevel | null>(null);
  const [copiedPriceId, setCopiedPriceId] = useState<string | null>(null);
  const [showQuantMath, setShowQuantMath] = useState<boolean>(false);
  const [showGameplan, setShowGameplan] = useState<boolean>(true);
  const [selectedReplayId, setSelectedReplayId] = useState<string | null>(null);
  const [showReplayOutcome, setShowReplayOutcome] = useState<boolean>(false);

  useEffect(() => {
    try {
      const saved = localStorage.getItem("minbook_show_gameplan");
      if (saved === "false") setShowGameplan(false);
    } catch {}
  }, []);

  const toggleGameplan = () => {
    const next = !showGameplan;
    setShowGameplan(next);
    try {
      localStorage.setItem("minbook_show_gameplan", String(next));
    } catch {}
  };

  useEffect(() => {
    fetch("/api/settings")
      .then((r) => r.json())
      .then((res) => {
        if (res.success) {
          const profileList = res.data?.profiles || res.profiles || [];
          setProfiles(profileList);
          const active =
            profileList.find((p: UserProfile) => p.id === "default") ||
            profileList[0];
          setCurrentProfile(active || null);
        }
      })
      .catch(() => {});
  }, []);

  const fetchBrief = useCallback(
    async (isManual: boolean = false) => {
      if (isManual) setRefreshing(true);
      setError(null);

      try {
        const url = `/api/market-data?symbol=${selectedInstrument}&refresh=true&t=${Date.now()}`;
        const res = await fetch(url, { cache: "no-store" });
        const json = await res.json();

        if (!res.ok || !json.success) {
          throw new Error(json.error || "Failed to fetch market data");
        }

        const newData = json.data as OpenBriefData;

        if (
          previousPriceRef.current !== null &&
          newData.quote.price !== previousPriceRef.current
        ) {
          setPriceFlash(newData.quote.price > previousPriceRef.current ? "up" : "down");
          setTimeout(() => setPriceFlash(null), 1000);
        }
        previousPriceRef.current = newData.quote.price;

        setBrief(newData);
        const now = Date.now();
        lastFetchedTimeRef.current = now;
        setNowTick(now);
        setSecondsAgo(0);
        setCountdown(refreshIntervalSec);
      } catch (err: any) {
        console.error("fetchBrief error:", err);
        setError(err?.message || "Failed to load market data");
      } finally {
        setLoading(false);
        setRefreshing(false);
      }
    },
    [selectedInstrument, refreshIntervalSec]
  );

  useEffect(() => {
    fetchBrief();
  }, [fetchBrief]);

  useEffect(() => {
    if (!isAutoRefreshOn) return;

    const timer = setInterval(() => {
      if (typeof document !== "undefined" && document.hidden) return;
      const now = Date.now();
      const elapsed = Math.floor((now - lastFetchedTimeRef.current) / 1000);
      setSecondsAgo(elapsed);
      if (elapsed % 15 === 0) {
        setNowTick(now);
      }

      setCountdown((prev) => {
        if (prev <= 1) {
          fetchBrief();
          return refreshIntervalSec;
        }
        return prev - 1;
      });
    }, 1000);

    const handleVisibilityChange = () => {
      if (document.visibilityState === "visible") {
        const elapsed = Math.floor((Date.now() - lastFetchedTimeRef.current) / 1000);
        if (elapsed >= refreshIntervalSec) {
          fetchBrief();
          setCountdown(refreshIntervalSec);
        }
      }
    };

    document.addEventListener("visibilitychange", handleVisibilityChange);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", handleVisibilityChange);
    };
  }, [isAutoRefreshOn, fetchBrief, refreshIntervalSec]);

  const { timezone, timezoneCode } = useTimezone();

  const replayFrames = useMemo(() => {
    if (!brief) return [];
    return build12HourReplayFrames(brief, 12);
  }, [brief]);

  const selectedReplayIndex = useMemo(() => {
    if (!selectedReplayId) return -1;
    return replayFrames.findIndex((f) => f.id === selectedReplayId);
  }, [replayFrames, selectedReplayId]);

  const selectedReplayFrame =
    selectedReplayIndex >= 0 ? replayFrames[selectedReplayIndex] : null;

  const activeBrief = selectedReplayFrame ? selectedReplayFrame.replayBrief : brief;
  const quote = activeBrief?.quote;
  const plan = activeBrief?.tacticalPlan;

  const livePlainBrief = useMemo(() => {
    if (!brief) return null;
    return buildPlainEnglishBrief(brief, new Date(nowTick));
  }, [brief, nowTick]);

  const plainBrief = selectedReplayFrame ? selectedReplayFrame.plainBrief : livePlainBrief;

  const formatClockHourCompact = useCallback(
    (ms: number) =>
      new Date(ms).toLocaleTimeString("en-US", {
        timeZone: timezone,
        hour12: true,
        hour: "numeric",
        minute: "2-digit",
      }),
    [timezone]
  );

  const selectedReplayLabel = selectedReplayFrame
    ? formatClockHourCompact(selectedReplayFrame.anchorTimeMs)
    : undefined;

  const stepReplayHour = (delta: -1 | 1) => {
    if (replayFrames.length === 0) return;
    if (!selectedReplayFrame) {
      if (delta === -1) {
        setSelectedReplayId(replayFrames[replayFrames.length - 1].id);
      }
      return;
    }
    const nextIdx = selectedReplayIndex + delta;
    if (nextIdx < 0) return;
    if (nextIdx >= replayFrames.length) {
      setSelectedReplayId(null);
      return;
    }
    setSelectedReplayId(replayFrames[nextIdx].id);
  };

  const formattedExchangeTime = quote?.timestamp
    ? new Date(quote.timestamp).toLocaleTimeString("en-US", {
        timeZone: timezone,
        hour12: true,
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
      })
    : null;

  const handleSelectArea = (area: ActionableArea) => {
    if (area.sourceLevel) {
      setFocusedLevel(area.sourceLevel);
    } else {
      setFocusedLevel({
        id: area.id,
        name: area.name,
        shortName: area.shortName,
        price: area.price,
        role: area.directionTag === "SUPPORT" ? "RETRACE ZONE" : "TARGET",
        distancePoints: area.distancePts,
        distancePercent: 0,
        timeframe: "INTRADAY",
        note: area.reason,
      });
    }
  };

  const handleCopyPrice = (e: React.MouseEvent, id: string, price: number) => {
    e.stopPropagation();
    navigator.clipboard.writeText(price.toFixed(2));
    setCopiedPriceId(id);
    setTimeout(() => setCopiedPriceId(null), 1500);
  };

  const isBull = plainBrief?.direction === "BULLISH";
  const isBear = plainBrief?.direction === "BEARISH";

  return (
    <div className="min-h-screen bg-[#111215] text-zinc-100 flex flex-col font-sans">
      <Header
        lastUpdated={brief?.generatedAt}
        secondsAgo={secondsAgo}
        autoRefreshCountdown={countdown}
        isAutoRefreshOn={isAutoRefreshOn}
        onToggleAutoRefresh={() => setIsAutoRefreshOn(!isAutoRefreshOn)}
        dataStatus={brief?.dataSource.quoteStatus || "LIVE"}
        providerName={brief?.dataSource.providerName || "Yahoo Finance"}
        isRefreshing={refreshing}
        onRefresh={() => fetchBrief(true)}
        selectedInstrument={selectedInstrument}
        onSelectInstrument={(inst) => {
          setSelectedInstrument(inst);
          setSelectedReplayId(null);
        }}
        currentProfile={currentProfile}
        profiles={profiles}
        onSelectProfile={(id) => {
          const found = profiles.find((p) => p.id === id);
          if (found) setCurrentProfile(found);
        }}
      />

      <main className="flex-1 max-w-[1640px] w-full mx-auto px-4 sm:px-6 py-5 space-y-5">
        {loading && !brief && (
          <div className="p-12 rounded-xl bg-[#191B20] text-center space-y-2.5">
            <RefreshCw className="w-4 h-4 text-[#94A3B8] animate-spin mx-auto" />
            <p className="text-xs text-[#94A3B8]">
              Loading market bias, bounce zones, and targets...
            </p>
          </div>
        )}

        {error && (
          <div className="p-4 rounded-xl bg-rose-500/10 flex items-center justify-between text-xs text-rose-200">
            <div className="flex items-center space-x-2">
              <AlertCircle className="w-4 h-4 shrink-0 text-[#FB7185]" />
              <span>{error}</span>
            </div>
            <button
              onClick={() => fetchBrief(true)}
              className="px-3 py-1.5 rounded-lg bg-[#191B20] hover:bg-[#202329] text-zinc-100 text-xs font-medium transition-colors"
            >
              Retry
            </button>
          </div>
        )}

        {brief && activeBrief && quote && plan && plainBrief && (
          <>
            {/* Feed Delay / News Warning Banners (only shown when active) */}
            {plan.isDelayedFeedWarningActive && !selectedReplayFrame && (
              <div className="px-4 py-2.5 rounded-xl bg-amber-500/10 text-amber-200 text-xs flex flex-col sm:flex-row sm:items-center justify-between gap-1.5">
                <div className="flex items-center space-x-2">
                  <AlertTriangle className="w-3.5 h-3.5 text-amber-300 shrink-0" />
                  <span className="font-medium text-xs">
                    {plan.delayedFeedBannerText}
                  </span>
                </div>
                <span className="text-[11px] text-amber-300/80">
                  Free web quotes carry a 10–15m CME delay.
                </span>
              </div>
            )}

            {plan.newsBufferWarning && !selectedReplayFrame && (
              <div className="px-4 py-2.5 rounded-xl bg-rose-500/10 text-rose-200 text-xs flex items-center space-x-2">
                <AlertCircle className="w-3.5 h-3.5 text-[#FB7185] shrink-0" />
                <span className="font-medium">{plan.newsBufferWarning}</span>
              </div>
            )}

            {/* 1. CLEAN BIAS HERO + 12H HOUR-BY-HOUR REPLAY & HORIZON OUTLOOK */}
            <div className="rounded-xl bg-[#191B20] p-5 sm:p-6 space-y-5">
              {/* Top Row: Direction Bias, Risk Badge, Spot Price */}
              <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
                <div className="space-y-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <span
                      className={`inline-flex items-center space-x-1.5 px-3 py-1 rounded-full text-xs font-medium ${
                        isBull
                          ? "bg-emerald-500/10 text-[#34D399]"
                          : isBear
                          ? "bg-rose-500/10 text-[#FB7185]"
                          : "bg-amber-500/10 text-amber-300"
                      }`}
                    >
                      {isBull ? (
                        <TrendingUp className="w-3.5 h-3.5" />
                      ) : isBear ? (
                        <TrendingDown className="w-3.5 h-3.5" />
                      ) : (
                        <ShieldAlert className="w-3.5 h-3.5" />
                      )}
                      <span>
                        {plainBrief.direction === "BULLISH"
                          ? "Bullish"
                          : plainBrief.direction === "BEARISH"
                          ? "Bearish"
                          : plainBrief.direction}
                      </span>
                    </span>

                    <span className="px-2.5 py-1 rounded-full bg-white/[0.05] text-xs font-medium text-zinc-300">
                      {plainBrief.gameplan.sessionLabel}
                    </span>

                    <span className="px-2.5 py-1 rounded-full bg-white/[0.05] text-xs font-medium text-[#94A3B8]">
                      {plainBrief.scoreSummary}
                    </span>

                    <span
                      className={`px-2.5 py-1 rounded-full text-xs font-medium ${
                        plainBrief.riskStatus.tone === "emerald"
                          ? "bg-emerald-500/10 text-[#34D399]"
                          : plainBrief.riskStatus.tone === "amber"
                          ? "bg-amber-500/10 text-amber-300"
                          : "bg-rose-500/10 text-[#FB7185]"
                      }`}
                      title={plainBrief.riskStatus.reason}
                    >
                      {plainBrief.riskStatus.label}
                    </span>

                    {selectedReplayFrame && (
                      <span className="px-2.5 py-1 rounded-full bg-amber-500/10 text-amber-300 text-xs font-medium">
                        Replay · <span className="font-mono tabular-nums">{selectedReplayLabel} {timezoneCode}</span>
                      </span>
                    )}
                  </div>

                  <h1 className="text-lg sm:text-xl font-semibold text-zinc-100 tracking-tight">
                    {plainBrief.verdictTitle}
                  </h1>
                  <p className="text-sm text-[#94A3B8] leading-relaxed max-w-3xl">
                    {plainBrief.verdictSubtitle}
                  </p>
                </div>

                {/* Right: Live or Replay Price & Toggle Quant Facts */}
                <div className="flex md:flex-col items-center md:items-end justify-between gap-2.5 shrink-0">
                  <div className="text-right">
                    <div className="text-xs text-[#94A3B8] font-medium">
                      <span className="font-mono">{quote.displaySymbol}</span>{" "}
                      {selectedReplayFrame ? (
                        <span>
                          <span className="font-mono tabular-nums">{selectedReplayLabel}</span> bar close
                        </span>
                      ) : (
                        "Futures Spot"
                      )}
                    </div>
                    <div className="flex items-baseline space-x-2 justify-end font-mono tabular-nums mt-0.5">
                      <span
                        className={`text-2xl font-bold transition-colors duration-150 ${
                          !selectedReplayFrame && priceFlash === "up"
                            ? "text-[#4ADE80]"
                            : !selectedReplayFrame && priceFlash === "down"
                            ? "text-[#F87171]"
                            : "text-zinc-100"
                        }`}
                      >
                        {quote.price.toFixed(2)}
                      </span>
                      <span
                        className={`text-xs font-semibold ${
                          quote.change >= 0 ? "text-[#34D399]" : "text-[#FB7185]"
                        }`}
                      >
                        {quote.change >= 0 ? "+" : ""}
                        {quote.changePercent.toFixed(2)}%
                      </span>
                    </div>
                  </div>

                  <button
                    onClick={() => setShowQuantMath(!showQuantMath)}
                    className="px-3 py-1.5 rounded-lg bg-[#14161B] hover:bg-[#202329] text-xs font-medium text-zinc-300 flex items-center space-x-1.5 transition-colors"
                  >
                    <BarChart3 className="w-3.5 h-3.5 text-[#94A3B8]" />
                    <span>{showQuantMath ? "Hide Quant Math" : "Show Quant Math"}</span>
                    {showQuantMath ? (
                      <ChevronUp className="w-3 h-3 text-[#94A3B8]" />
                    ) : (
                      <ChevronDown className="w-3 h-3 text-[#94A3B8]" />
                    )}
                  </button>
                </div>
              </div>

              {/* Last 12 Hours Hour-by-Hour Prediction & Chart Replay Timeline */}
              {replayFrames.length > 0 && (
                <div className="pt-4 border-t border-white/[0.06] space-y-2.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center space-x-2 text-[13px] font-medium text-[#94A3B8]">
                      <Clock className="w-3.5 h-3.5 text-amber-300" />
                      <span>12H Hour-by-Hour Replay (Chart &amp; Predictions)</span>
                    </div>

                    <div className="flex items-center space-x-1.5 text-xs">
                      <button
                        type="button"
                        onClick={() => stepReplayHour(-1)}
                        disabled={selectedReplayIndex === 0}
                        className="px-2.5 py-1 rounded-lg bg-[#14161B] hover:bg-[#202329] disabled:opacity-40 disabled:pointer-events-none text-zinc-300 font-mono text-[11px] flex items-center space-x-0.5 transition-colors"
                        title="Step 1 hour back"
                      >
                        <ChevronLeft className="w-3 h-3" />
                        <span>-1h</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => stepReplayHour(1)}
                        disabled={!selectedReplayFrame}
                        className="px-2.5 py-1 rounded-lg bg-[#14161B] hover:bg-[#202329] disabled:opacity-40 disabled:pointer-events-none text-zinc-300 font-mono text-[11px] flex items-center space-x-0.5 transition-colors"
                        title="Step 1 hour forward"
                      >
                        <span>+1h</span>
                        <ChevronRight className="w-3 h-3" />
                      </button>
                      {selectedReplayFrame && (
                        <button
                          type="button"
                          onClick={() => setSelectedReplayId(null)}
                          className="px-2.5 py-1 rounded-full bg-emerald-500/10 hover:bg-emerald-500/20 text-[#34D399] font-medium text-xs transition-colors"
                        >
                          Back to Live
                        </button>
                      )}
                    </div>
                  </div>

                  <div className="flex items-center gap-1.5 overflow-x-auto no-scrollbar pb-0.5">
                    {replayFrames.map((frame) => {
                      const isActive = selectedReplayId === frame.id;
                      const dotColor =
                        frame.plainBrief.direction === "BULLISH"
                          ? "bg-[#34D399]"
                          : frame.plainBrief.direction === "BEARISH"
                          ? "bg-[#FB7185]"
                          : "bg-amber-300";
                      const shortHour = new Date(frame.anchorTimeMs).toLocaleTimeString("en-US", {
                        timeZone: timezone,
                        hour: "numeric",
                        minute: "2-digit",
                        hour12: true,
                      });
                      return (
                        <button
                          key={frame.id}
                          type="button"
                          onClick={() => setSelectedReplayId(frame.id)}
                          title={`${shortHour} ${timezoneCode} · Spot ${frame.replayBrief.quote.price.toFixed(2)} · ${frame.plainBrief.direction}${frame.outcome1h ? ` · +1H: ${frame.outcome1h.summaryLabel}` : ""}`}
                          className={`px-2.5 py-1 rounded-lg text-[11px] font-mono tabular-nums shrink-0 flex items-center space-x-1.5 transition-colors ${
                            isActive
                              ? "bg-amber-500/15 text-amber-200 font-semibold"
                              : "bg-[#14161B] text-[#94A3B8] hover:text-zinc-100 hover:bg-[#202329]"
                          }`}
                        >
                          <span className={`w-1.5 h-1.5 rounded-full ${dotColor}`} />
                          <span>{shortHour}</span>
                        </button>
                      );
                    })}

                    <button
                      type="button"
                      onClick={() => setSelectedReplayId(null)}
                      className={`px-3 py-1 rounded-lg text-[11px] font-medium shrink-0 flex items-center space-x-1.5 transition-colors ${
                        !selectedReplayFrame
                          ? "bg-emerald-500/15 text-[#34D399]"
                          : "bg-[#14161B] text-[#94A3B8] hover:text-zinc-100 hover:bg-[#202329]"
                      }`}
                    >
                      <span className="w-1.5 h-1.5 rounded-full bg-[#34D399]" />
                      <span>Live</span>
                    </button>
                  </div>
                </div>
              )}

              {/* Intraday Scalp (5m / 15m / 1H) Outlooks */}
              <div className="pt-4 border-t border-white/[0.06] space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-[13px] font-medium text-[#94A3B8]">
                    {selectedReplayFrame
                      ? `Horizon Outlook as of ${selectedReplayLabel} ${timezoneCode}`
                      : "Intraday Outlook (5m / 15m / 1H)"}
                  </span>
                  <span className="text-xs text-[#94A3B8]">
                    {activeBrief.dataSource.providerName} ·{" "}
                    {formattedExchangeTime ? (
                      <span className="font-mono tabular-nums">
                        {formattedExchangeTime} {timezoneCode} ·{" "}
                      </span>
                    ) : null}
                    <span className="font-medium">{activeBrief.dataSource.quoteStatus}</span>
                  </span>
                </div>
                <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                  {(!selectedReplayFrame && plainBrief.intradayScalpOutlooks?.length > 0
                    ? plainBrief.intradayScalpOutlooks
                    : plainBrief.horizonPredictions
                  ).map((item) => {
                    const realized =
                      item.horizon === "1H"
                        ? selectedReplayFrame?.outcome1h
                        : item.horizon === "4H"
                        ? selectedReplayFrame?.outcome4h
                        : null;
                    return (
                      <div
                        key={item.horizon}
                        className="p-5 rounded-xl bg-[#14161B] hover:bg-[#202329]/70 transition-colors space-y-2"
                      >
                        <div className="flex items-center gap-2.5">
                          <span className="text-[13px] font-medium text-[#94A3B8]">
                            {item.label}
                          </span>
                          <span
                            className={`inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-[11px] font-medium ${
                              item.bias === "BULLISH"
                                ? "bg-emerald-500/10 text-[#34D399]"
                                : item.bias === "BEARISH"
                                ? "bg-rose-500/10 text-[#FB7185]"
                                : "bg-amber-500/10 text-amber-300"
                            }`}
                          >
                            <span
                              className={`w-1.5 h-1.5 rounded-full ${
                                item.bias === "BULLISH"
                                  ? "bg-[#34D399]"
                                  : item.bias === "BEARISH"
                                  ? "bg-[#FB7185]"
                                  : "bg-amber-300"
                              }`}
                            />
                            <span>
                              {item.bias === "BULLISH"
                                ? "Bullish"
                                : item.bias === "BEARISH"
                                ? "Bearish"
                                : item.bias}
                            </span>
                          </span>
                        </div>
                        <p className="text-xs text-zinc-200 leading-relaxed">
                          {item.summary}
                        </p>
                        {realized && (
                          <div className="pt-2 border-t border-white/[0.06] flex flex-wrap items-center justify-between gap-1 text-[11px] font-mono tabular-nums">
                            <span className="text-[#94A3B8]">
                              Actual +{realized.hoursAhead}H: {realized.price.toFixed(2)}
                            </span>
                            <span
                              className={
                                realized.alignment === "ALIGNED"
                                  ? "text-[#34D399] font-medium"
                                  : realized.alignment === "OPPOSITE"
                                  ? "text-[#FB7185] font-medium"
                                  : "text-[#94A3B8]"
                              }
                            >
                              {realized.summaryLabel}
                            </span>
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>

              {/* Quant Facts & Math Grid (Plain English + Real Numbers) */}
              {showQuantMath && (
                <div className="pt-4 border-t border-white/[0.06] grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-4">
                  {plainBrief.quantFacts.map((fact) => (
                    <div
                      key={fact.id}
                      className="p-4 rounded-xl bg-[#14161B] space-y-1.5"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-xs font-medium text-[#94A3B8]">
                          {fact.label}
                        </span>
                        <span
                          className={`px-2 py-0.5 rounded-full text-[11px] font-medium ${
                            fact.status === "BULLISH"
                              ? "bg-emerald-500/10 text-[#34D399]"
                              : fact.status === "BEARISH"
                              ? "bg-rose-500/10 text-[#FB7185]"
                              : fact.status === "CAUTION"
                              ? "bg-amber-500/10 text-amber-300"
                              : "bg-white/[0.06] text-[#94A3B8]"
                          }`}
                        >
                          {fact.status === "BULLISH"
                            ? "Bullish"
                            : fact.status === "BEARISH"
                            ? "Bearish"
                            : fact.status === "CAUTION"
                            ? "Caution"
                            : fact.status}
                        </span>
                      </div>
                      <div className="text-xs font-medium text-zinc-100 leading-snug">
                        {fact.headline}
                      </div>
                      <div className="text-[11px] font-mono text-[#94A3B8] leading-snug tabular-nums">
                        {fact.mathDetail}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>

            {/* 1B. FUTURES DAY-TRADING GAMEPLAN (Minimizable: Stop Hunt, Stop Loss Room & Key Reminders) */}
            <div className="rounded-xl bg-[#191B20] overflow-hidden">
              <button
                type="button"
                onClick={toggleGameplan}
                className="w-full px-5 py-3.5 hover:bg-[#202329]/70 transition-colors flex items-center justify-between text-xs"
              >
                <div className="flex flex-wrap items-center gap-2.5">
                  <span className="text-[13px] font-medium text-zinc-200">
                    Futures Gameplan
                  </span>
                  <span className="px-2.5 py-0.5 rounded-full text-[11px] font-medium bg-white/[0.05] text-[#94A3B8]">
                    {plainBrief.gameplan.sessionLabel} ·{" "}
                    <span className="font-mono tabular-nums">{plainBrief.gameplan.sessionWindowHuman}</span>
                  </span>
                  {!showGameplan && (
                    <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                      <span
                        className={`px-2.5 py-0.5 rounded-full font-medium ${
                          plainBrief.gameplan.stopHunt.shouldWait
                            ? "bg-amber-500/10 text-amber-300"
                            : "bg-white/[0.06] text-zinc-300"
                        }`}
                      >
                        {plainBrief.gameplan.stopHunt.badge}
                      </span>
                      <span
                        className={`px-2.5 py-0.5 rounded-full font-medium ${
                          plainBrief.gameplan.stopLoss.mode === "EXTRA_ROOM"
                            ? "bg-amber-500/10 text-amber-300"
                            : "bg-emerald-500/10 text-[#34D399]"
                        }`}
                      >
                        SL: {plainBrief.gameplan.stopLoss.mode === "EXTRA_ROOM" ? "Extra Room" : "At Wick"}
                      </span>
                    </div>
                  )}
                </div>
                <span className="flex items-center space-x-1 text-xs font-medium text-[#94A3B8]">
                  <span>{showGameplan ? "Minimize" : "Show"}</span>
                  {showGameplan ? (
                    <ChevronUp className="w-3.5 h-3.5" />
                  ) : (
                    <ChevronDown className="w-3.5 h-3.5" />
                  )}
                </span>
              </button>

              {showGameplan && (
                <div className="px-5 pb-5 pt-1 grid grid-cols-1 md:grid-cols-3 gap-4">
                  {/* Box 1: Wait for Stop Hunt? */}
                  <div className="rounded-xl bg-[#14161B] p-4 space-y-2">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-medium text-[#94A3B8]">
                        Wait for Stop Hunt?
                      </span>
                      <span
                        className={`px-2.5 py-0.5 rounded-full text-[11px] font-medium ${
                          plainBrief.gameplan.stopHunt.shouldWait
                            ? "bg-amber-500/10 text-amber-300"
                            : "bg-white/[0.06] text-zinc-300"
                        }`}
                      >
                        {plainBrief.gameplan.stopHunt.badge}
                      </span>
                    </div>
                    <p className="text-xs text-zinc-300 leading-relaxed">
                      {plainBrief.gameplan.stopHunt.detail}
                    </p>
                  </div>

                  {/* Box 2: Stop Loss Placement (At Wick vs Extra Room) */}
                  <div className="rounded-xl bg-[#14161B] p-4 space-y-2">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-medium text-[#94A3B8]">
                        Stop Loss Placement
                      </span>
                      <span
                        className={`px-2.5 py-0.5 rounded-full text-[11px] font-medium ${
                          plainBrief.gameplan.stopLoss.mode === "EXTRA_ROOM"
                            ? "bg-amber-500/10 text-amber-300"
                            : "bg-emerald-500/10 text-[#34D399]"
                        }`}
                      >
                        {plainBrief.gameplan.stopLoss.badge}
                      </span>
                    </div>
                    <p className="text-xs text-zinc-300 leading-relaxed">
                      {plainBrief.gameplan.stopLoss.detail}
                    </p>
                  </div>

                  {/* Box 3: Key Futures Day-Trading Reminders */}
                  <div className="rounded-xl bg-[#14161B] p-4 space-y-2">
                    <span className="text-xs font-medium text-[#94A3B8] block">
                      Key Futures Notes ({plainBrief.gameplan.sessionLabel})
                    </span>
                    <ul className="space-y-1.5 text-xs">
                      {plainBrief.gameplan.keyTips.map((tip, i) => (
                        <li key={i} className="flex items-start space-x-1.5 leading-snug">
                          <span
                            className={`text-xs font-medium shrink-0 ${
                              tip.tone === "emerald"
                                ? "text-[#34D399]"
                                : tip.tone === "amber"
                                ? "text-amber-300"
                                : tip.tone === "rose"
                                ? "text-[#FB7185]"
                                : "text-[#94A3B8]"
                            }`}
                          >
                            • {tip.label}:
                          </span>
                          <span className="text-zinc-300">{tip.value}</span>
                        </li>
                      ))}
                    </ul>
                  </div>
                </div>
              )}
            </div>

            {/* 2. WORKSPACE: CHART (LEFT) + BOUNCE & TARGET AREAS (RIGHT) */}
            <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 items-start">
              {/* Chart */}
              <div className="lg:col-span-8 2xl:col-span-9 min-w-0">
                <MinBookChart
                  brief={activeBrief}
                  selectedInstrument={selectedInstrument}
                  focusedLevel={focusedLevel}
                  onClearFocusedLevel={() => setFocusedLevel(null)}
                  onSelectLevel={(lvl) => setFocusedLevel(lvl)}
                  replayCutoffMs={selectedReplayFrame?.anchorTimeMs ?? null}
                  replayLabel={selectedReplayLabel}
                  fullIntradayBars={brief.intradayBars}
                  showReplayOutcome={showReplayOutcome}
                  onToggleReplayOutcome={() => setShowReplayOutcome((prev) => !prev)}
                />
              </div>

              {/* Right Panel: Bounce Areas + Target Areas */}
              <div className="lg:col-span-4 2xl:col-span-3 min-w-0">
                <Tabs defaultValue="zones" className="w-full">
                  <TabsList className="w-full grid grid-cols-2 bg-[#191B20] p-1 rounded-xl mb-3">
                    <TabsTrigger
                      value="zones"
                      className="text-xs font-medium py-1.5 rounded-lg data-[state=active]:bg-[#272A33] data-[state=active]:text-zinc-100 text-[#94A3B8] transition-colors"
                    >
                      Bounce &amp; Targets
                    </TabsTrigger>
                    <TabsTrigger
                      value="levels"
                      className="text-xs font-medium py-1.5 rounded-lg data-[state=active]:bg-[#272A33] data-[state=active]:text-zinc-100 text-[#94A3B8] transition-colors"
                    >
                      All Levels
                    </TabsTrigger>
                  </TabsList>

                  {/* Tab 1: Areas To Target (Top) & Areas It Could Bounce From (Bottom) */}
                  <TabsContent
                    value="zones"
                    className="mt-0 space-y-4 focus-visible:outline-none"
                  >
                    {/* Section A: Areas To Target */}
                    <div className="rounded-xl bg-[#191B20] overflow-hidden">
                      <div className="px-4 py-3 flex items-center justify-between">
                        <span className="text-[13px] font-medium text-[#94A3B8] flex items-center space-x-1.5">
                          <Target className="w-3.5 h-3.5 text-amber-300" />
                          <span>Areas To Target</span>
                        </span>
                        <span className="text-[11px] text-[#94A3B8]/80">
                          Click to show on chart
                        </span>
                      </div>

                      <div className="px-2 pb-2 space-y-1">
                        {plainBrief.targetAreas.length === 0 ? (
                          <div className="p-4 text-xs text-[#94A3B8]">
                            No target magnets computed.
                          </div>
                        ) : (
                          plainBrief.targetAreas.map((area) => {
                            const isFocused = focusedLevel?.id === area.id || focusedLevel?.id === area.sourceLevel?.id;
                            const isCopied = copiedPriceId === area.id;
                            return (
                              <div
                                key={area.id}
                                onClick={() => handleSelectArea(area)}
                                className={`px-3 py-2.5 rounded-lg cursor-pointer transition-colors group ${
                                  isFocused ? "bg-[#202329]" : "hover:bg-[#202329]/80"
                                }`}
                              >
                                <div className="flex items-center justify-between gap-2">
                                  <div className="flex items-center space-x-2 min-w-0">
                                    <span className="text-xs font-semibold text-zinc-100 truncate">
                                      {area.name}
                                    </span>
                                    <span className="px-2 py-0.5 rounded-full text-[10px] font-medium bg-white/[0.06] text-[#94A3B8] shrink-0">
                                      {area.directionTag === "UPSIDE TARGET" ? "Up" : "Down"}
                                    </span>
                                  </div>

                                  <div className="flex items-center space-x-2 font-mono tabular-nums shrink-0">
                                    <span className="text-xs font-semibold text-zinc-100">
                                      {area.price.toFixed(2)}
                                    </span>
                                    <span
                                      className={`text-[11px] ${
                                        area.distancePts >= 0 ? "text-[#34D399]" : "text-[#FB7185]"
                                      }`}
                                    >
                                      {area.distancePts >= 0 ? "+" : ""}
                                      {area.distancePts.toFixed(1)}
                                    </span>
                                    <button
                                      onClick={(e) => handleCopyPrice(e, area.id, area.price)}
                                      className="p-1 text-[#94A3B8] hover:text-zinc-100 opacity-75 sm:opacity-0 sm:group-hover:opacity-100 sm:focus:opacity-100 transition-opacity"
                                      title="Copy price"
                                    >
                                      {isCopied ? (
                                        <Check className="w-3 h-3 text-[#34D399]" />
                                      ) : (
                                        <Copy className="w-3 h-3" />
                                      )}
                                    </button>
                                  </div>
                                </div>
                                <p className="text-xs text-[#94A3B8] mt-1 leading-snug">
                                  {area.reason}
                                </p>
                              </div>
                            );
                          })
                        )}
                      </div>
                    </div>

                    {/* Section B: Areas It Could Bounce From */}
                    <div className="rounded-xl bg-[#191B20] overflow-hidden">
                      <div className="px-4 py-3 flex items-center justify-between">
                        <span className="text-[13px] font-medium text-[#34D399] flex items-center space-x-1.5">
                          <ArrowUpRight className="w-3.5 h-3.5" />
                          <span>Areas It Could Bounce From</span>
                        </span>
                        <span className="text-[11px] text-[#94A3B8]/80">
                          Click to show on chart
                        </span>
                      </div>

                      <div className="px-2 pb-2 space-y-1">
                        {plainBrief.bounceAreas.length === 0 ? (
                          <div className="p-4 text-xs text-[#94A3B8]">
                            No nearby bounce levels computed.
                          </div>
                        ) : (
                          plainBrief.bounceAreas.map((area) => {
                            const isFocused = focusedLevel?.id === area.id || focusedLevel?.id === area.sourceLevel?.id;
                            const isCopied = copiedPriceId === area.id;
                            return (
                              <div
                                key={area.id}
                                onClick={() => handleSelectArea(area)}
                                className={`px-3 py-2.5 rounded-lg cursor-pointer transition-colors group ${
                                  isFocused ? "bg-[#202329]" : "hover:bg-[#202329]/80"
                                }`}
                              >
                                <div className="flex items-center justify-between gap-2">
                                  <div className="flex items-center space-x-2 min-w-0">
                                    <span className="text-xs font-semibold text-zinc-100 truncate">
                                      {area.name}
                                    </span>
                                    <span
                                      className={`px-2 py-0.5 rounded-full text-[10px] font-medium shrink-0 ${
                                        area.strengthLabel === "HIGH"
                                          ? "bg-emerald-500/10 text-[#34D399]"
                                          : "bg-white/[0.06] text-[#94A3B8]"
                                      }`}
                                    >
                                      {area.strengthLabel}
                                    </span>
                                  </div>

                                  <div className="flex items-center space-x-2 font-mono tabular-nums shrink-0">
                                    <span className="text-xs font-semibold text-zinc-100">
                                      {area.price.toFixed(2)}
                                    </span>
                                    <span
                                      className={`text-[11px] ${
                                        area.distancePts >= 0 ? "text-[#34D399]" : "text-[#FB7185]"
                                      }`}
                                    >
                                      {area.distancePts >= 0 ? "+" : ""}
                                      {area.distancePts.toFixed(1)}
                                    </span>
                                    <button
                                      onClick={(e) => handleCopyPrice(e, area.id, area.price)}
                                      className="p-1 text-[#94A3B8] hover:text-zinc-100 opacity-75 sm:opacity-0 sm:group-hover:opacity-100 sm:focus:opacity-100 transition-opacity"
                                      title="Copy price"
                                    >
                                      {isCopied ? (
                                        <Check className="w-3 h-3 text-[#34D399]" />
                                      ) : (
                                        <Copy className="w-3 h-3" />
                                      )}
                                    </button>
                                  </div>
                                </div>
                                <p className="text-xs text-[#94A3B8] mt-1 leading-snug">
                                  {area.reason}
                                </p>
                              </div>
                            );
                          })
                        )}
                      </div>
                    </div>
                  </TabsContent>

                  {/* Tab 2: Full Levels Table */}
                  <TabsContent value="levels" className="mt-0 focus-visible:outline-none">
                    <KeyLevelsTable
                      levels={activeBrief.keyLevels}
                      currentPrice={quote.price}
                      focusedLevelId={focusedLevel?.id}
                      onSelectLevel={(lvl) => setFocusedLevel(lvl)}
                    />
                  </TabsContent>
                </Tabs>
              </div>
            </div>

            {/* Bottom Status Bar */}
            <div className="px-4 py-2.5 rounded-xl bg-[#191B20] text-xs text-[#94A3B8] flex flex-wrap items-center justify-between gap-2">
              <span className="flex items-center space-x-2">
                <span className="w-1.5 h-1.5 rounded-full bg-[#34D399]" />
                <span>
                  Feed: {activeBrief.dataSource.providerName} · Price:{" "}
                  <strong className="text-zinc-100 font-mono tabular-nums font-semibold">
                    {quote.price.toFixed(2)}
                  </strong>{" "}
                  · {selectedReplayFrame ? "Replay Cutoff" : "Tick"}:{" "}
                  <span className="text-zinc-200 font-mono tabular-nums">
                    {formattedExchangeTime ? `${formattedExchangeTime} ${timezoneCode}` : "--:--:--"}
                  </span>
                </span>
              </span>
              <span className="text-[#94A3B8] font-mono tabular-nums text-[11px]">
                Updated {secondsAgo}s ago · Next sync in {countdown}s
              </span>
            </div>
          </>
        )}
      </main>
    </div>
  );
}

export default Dashboard;
