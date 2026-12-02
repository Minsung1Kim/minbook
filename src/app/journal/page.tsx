"use client";

import React, { useState, useEffect, useCallback, useRef } from "react";
import Link from "next/link";
import { Header } from "@/components/Header";
import { TradeLogEntry, JournalAnalytics, JournalMember, JournalAiMetrics } from "@/types/app";
import { DailyPrediction, PredictionGrade } from "@/types/calibration";
import {
  extractPnlFromScreenshot,
  OverlayDetectionResult,
} from "@/lib/journal/pnlOverlayReader";
import { buildRulerAnnotatedChart } from "@/lib/journal/chartBoxDetector";
import {
  Trash2,
  ImageIcon,
  X,
  Upload,
  Loader2,
  CheckCircle2,
  AlertCircle,
  Eye,
  Users,
  Sparkles,
  RefreshCw,
} from "lucide-react";
import {
  Sheet,
  SheetContent,
  SheetHeader,
  SheetTitle,
  SheetDescription,
} from "@/components/ui/sheet";

export function JournalPage() {
  const [symbol, setSymbol] = useState<"NQ" | "MNQ">("NQ");
  const [trades, setTrades] = useState<TradeLogEntry[]>([]);
  const [analytics, setAnalytics] = useState<JournalAnalytics | null>(null);
  const [loading, setLoading] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  // Screenshot & Auto-Read State
  const [screenshotData, setScreenshotData] = useState<string | null>(null);
  const [scanningOcr, setScanningOcr] = useState(false);
  const [ocrResult, setOcrResult] = useState<OverlayDetectionResult | null>(null);
  const [pnlInput, setPnlInput] = useState<string>("");
  const [tradeDate, setTradeDate] = useState<string>(new Date().toISOString().split("T")[0]);
  const [notes, setNotes] = useState<string>("");
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  // Platform member switcher (strictly one trader's journal at a time; defaults to "You")
  const [members, setMembers] = useState<JournalMember[]>([]);
  const [currentUserId, setCurrentUserId] = useState<string | null>(null);
  const [selectedMemberId, setSelectedMemberId] = useState<string>("me");

  // Selected row for right-side drawer + AI chart analysis
  const [selectedTrade, setSelectedTrade] = useState<TradeLogEntry | null>(null);
  const [analyzingTradeId, setAnalyzingTradeId] = useState<string | null>(null);
  const [analyzeNotice, setAnalyzeNotice] = useState<string | null>(null);
  const [editingPnl, setEditingPnl] = useState<string>("");
  const [savingPnlEdit, setSavingPnlEdit] = useState<boolean>(false);
  const [auditMap, setAuditMap] = useState<
    Record<string, { prediction: DailyPrediction; grade: PredictionGrade | null }>
  >({});

  const processScreenshot = useCallback(async (dataUrl: string) => {
    setScreenshotData(dataUrl);
    setErrorMsg(null);
    setScanningOcr(true);
    setOcrResult(null);

    try {
      const detected = await extractPnlFromScreenshot(dataUrl);
      setOcrResult(detected);
      if (detected.pnlDollars !== null) {
        setPnlInput(detected.pnlDollars.toFixed(2));
      } else {
        setPnlInput("");
      }
    } catch (err) {
      console.error("Screenshot overlay OCR error:", err);
      setOcrResult({
        pnlDollars: null,
        overlayColor: "UNKNOWN",
        rawText: "",
        confidence: "LOW",
        method: "MANUAL",
      });
    } finally {
      setScanningOcr(false);
    }
  }, []);

  const readFileAsDataUrl = useCallback(
    (file: File) => {
      const reader = new FileReader();
      reader.onload = (event) => {
        if (typeof event.target?.result === "string") {
          processScreenshot(event.target.result);
        }
      };
      reader.readAsDataURL(file);
    },
    [processScreenshot]
  );

  // Handle Cmd+V paste anywhere on page
  const handlePaste = useCallback(
    (e: ClipboardEvent) => {
      const items = e.clipboardData?.items;
      if (!items) return;
      for (let i = 0; i < items.length; i++) {
        if (items[i].type.indexOf("image") !== -1) {
          const file = items[i].getAsFile();
          if (file) {
            readFileAsDataUrl(file);
            break;
          }
        }
      }
    },
    [readFileAsDataUrl]
  );

  useEffect(() => {
    window.addEventListener("paste", handlePaste);
    return () => window.removeEventListener("paste", handlePaste);
  }, [handlePaste]);

  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault();
    const files = e.dataTransfer.files;
    if (files.length > 0 && files[0].type.startsWith("image/")) {
      readFileAsDataUrl(files[0]);
    }
  };

  const fetchJournal = useCallback(async (memberFilter = selectedMemberId) => {
    try {
      const qs = `?memberId=${encodeURIComponent(memberFilter || "me")}`;
      const res = await fetch(`/api/journal${qs}`);
      const json = await res.json();
      if (json.success) {
        setTrades(json.trades || []);
        setAnalytics(json.analytics || null);
        if (json.currentUserId) {
          setCurrentUserId(json.currentUserId);
        }
        if (Array.isArray(json.members)) {
          setMembers(json.members);
        }
      }

      const auditRes = await fetch("/api/calibration/audit");
      const auditJson = await auditRes.json();
      if (auditJson.success && auditJson.data?.history) {
        const map: Record<string, { prediction: DailyPrediction; grade: PredictionGrade | null }> = {};
        for (const item of auditJson.data.history) {
          map[item.prediction.targetTradeDate] = item;
        }
        setAuditMap(map);
      }
    } catch (err) {
      console.error("fetchJournal error:", err);
    } finally {
      setLoading(false);
    }
  }, [selectedMemberId]);

  useEffect(() => {
    fetchJournal(selectedMemberId);
  }, [selectedMemberId, fetchJournal]);

  const hasExtractedAiMetrics = (t: TradeLogEntry): boolean => {
    const ai = t.aiMetrics;
    if (!ai) return false;
    if ((ai.extractorVersion ?? 1) < 2) return false;
    return Boolean(
      ai.analyzedAt ||
        ai.entryTimeET ||
        ai.entryPrice ||
        ai.stopPrice ||
        ai.targetPrice ||
        ai.rrRatio ||
        (ai.direction && ai.direction !== "UNKNOWN")
    );
  };

  const [batchAnalyzing, setBatchAnalyzing] = useState<boolean>(false);
  const attemptedAutoAnalyzeRef = useRef<Set<string>>(new Set());

  const runAnalyzeTrade = useCallback(async (trade: TradeLogEntry, forceReanalyze = false) => {
    if (!forceReanalyze && hasExtractedAiMetrics(trade)) return null;
    if (!trade.screenshotPath && !trade.screenshotSignedUrl && !trade.screenshotDataUrl) return null;

    setAnalyzingTradeId(trade.id);
    setAnalyzeNotice(null);

    try {
      const previewUrl = trade.screenshotSignedUrl || trade.screenshotDataUrl;
      const ruler = previewUrl
        ? await buildRulerAnnotatedChart(previewUrl).catch(() => ({
            box: null,
            annotatedImageBase64: null,
          }))
        : { box: null, annotatedImageBase64: null };

      const res = await fetch("/api/journal/analyze", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          tradeId: trade.id,
          imageBase64: !trade.screenshotPath ? trade.screenshotDataUrl || undefined : undefined,
          annotatedImageBase64: ruler.annotatedImageBase64 || undefined,
          geometryHint: ruler.box || undefined,
        }),
      });
      const json = await res.json();
      if (json.mode === "NO_API_KEY") {
        setAnalyzeNotice("Add your Gemini API key in Chat (top bar) to auto-read Entry, Direction, SL, TP & R:R.");
        return "NO_API_KEY" as const;
      }
      const ai: JournalAiMetrics | null = json.aiMetrics || json.analysis || null;
      if (ai) {
        const normalizedDir: TradeLogEntry["direction"] =
          ai.direction === "LONG" || ai.direction === "BULLISH"
            ? "LONG"
            : ai.direction === "SHORT" || ai.direction === "BEARISH"
            ? "SHORT"
            : trade.direction;

        const patchTrade = (prev: TradeLogEntry): TradeLogEntry => ({
          ...prev,
          direction: normalizedDir,
          entryTimeET: ai.entryTimeET || prev.entryTimeET,
          entryPrice: ai.entryPrice ?? prev.entryPrice,
          stopPrice: ai.stopPrice ?? prev.stopPrice,
          stopPts: ai.stopPts ?? prev.stopPts,
          targetPrice: ai.targetPrice ?? prev.targetPrice,
          tpPts: ai.tpPts ?? prev.tpPts,
          aiMetrics: ai,
        });

        setSelectedTrade((curr) => (curr && curr.id === trade.id ? patchTrade(curr) : curr));
        setTrades((prevList) => prevList.map((item) => (item.id === trade.id ? patchTrade(item) : item)));
        return ai;
      } else if (json.message) {
        setAnalyzeNotice(json.message);
      }
    } catch (err: any) {
      setAnalyzeNotice(err?.message || "Could not analyze chart screenshot.");
    } finally {
      setAnalyzingTradeId(null);
    }
    return null;
  }, []);

  const handleAnalyzeAllUnread = async () => {
    const pending = trades.filter(
      (t) =>
        !hasExtractedAiMetrics(t) &&
        Boolean(t.screenshotPath || t.screenshotSignedUrl || t.screenshotDataUrl)
    );
    if (pending.length === 0) return;
    setBatchAnalyzing(true);
    try {
      for (const item of pending) {
        const res = await runAnalyzeTrade(item, false);
        if (res === "NO_API_KEY") break;
      }
    } finally {
      setBatchAnalyzing(false);
    }
  };

  const handleSelectTrade = (trade: TradeLogEntry) => {
    setSelectedTrade(trade);
    setAnalyzeNotice(null);
    setEditingPnl(String(trade.actualPnlDollars ?? 0));
    if (!hasExtractedAiMetrics(trade) && !attemptedAutoAnalyzeRef.current.has(trade.id)) {
      attemptedAutoAnalyzeRef.current.add(trade.id);
      void runAnalyzeTrade(trade, false);
    }
  };

  // Backfill unread screenshots ONCE automatically on load so clicking any row opens instantaneously
  useEffect(() => {
    if (loading || batchAnalyzing || trades.length === 0) return;
    const pending = trades.filter(
      (t) =>
        !hasExtractedAiMetrics(t) &&
        !attemptedAutoAnalyzeRef.current.has(t.id) &&
        Boolean(t.screenshotPath || t.screenshotSignedUrl || t.screenshotDataUrl)
    );
    if (pending.length === 0) return;

    let cancelled = false;
    (async () => {
      setBatchAnalyzing(true);
      try {
        for (const item of pending) {
          if (cancelled) break;
          attemptedAutoAnalyzeRef.current.add(item.id);
          const res = await runAnalyzeTrade(item, false);
          if (res === "NO_API_KEY") break;
        }
      } finally {
        if (!cancelled) setBatchAnalyzing(false);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [loading, trades, batchAnalyzing, runAnalyzeTrade]);

  const handleSaveEditedPnl = async (overridePnl?: number) => {
    if (!selectedTrade) return;
    const val = overridePnl !== undefined ? overridePnl : parseFloat(editingPnl);
    if (isNaN(val)) return;
    setSavingPnlEdit(true);
    try {
      const res = await fetch("/api/journal", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          id: selectedTrade.id,
          actualPnlDollars: val,
        }),
      });
      const json = await res.json();
      if (json.success) {
        setEditingPnl(String(val));
        setSelectedTrade((prev) =>
          prev
            ? {
                ...prev,
                actualPnlDollars: val,
                overlayColor: val >= 0 ? "GREEN" : "RED",
              }
            : null
        );
        await fetchJournal(selectedMemberId);
      }
    } catch (err) {
      console.error("Failed to update P&L:", err);
    } finally {
      setSavingPnlEdit(false);
    }
  };

  const handleSaveScreenshot = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!screenshotData) return;

    const parsedPnl = pnlInput.trim() === "" ? 0 : parseFloat(pnlInput);
    if (isNaN(parsedPnl)) {
      setErrorMsg("Enter a valid P&L dollar amount (or leave blank for $0 / chart setup).");
      return;
    }

    setSubmitting(true);
    setErrorMsg(null);

    const overlayColor =
      ocrResult?.overlayColor && ocrResult.overlayColor !== "UNKNOWN"
        ? ocrResult.overlayColor
        : parsedPnl > 0
        ? "GREEN"
        : parsedPnl < 0
        ? "RED"
        : ocrResult?.aiMetrics?.direction === "SHORT"
        ? "RED"
        : "GREEN";

    const auditForDay = auditMap[tradeDate];

    try {
      const res = await fetch("/api/journal", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          tradeDate,
          symbol,
          actualPnlDollars: parsedPnl,
          overlayColor,
          rawOcrText: ocrResult?.rawText || "",
          ocrConfidence: ocrResult?.confidence || "MEDIUM",
          notes,
          screenshotData,
          biasVerdictSnapshot: auditForDay?.prediction?.biasVerdict || "",
          aiMetrics: ocrResult?.aiMetrics || undefined,
        }),
      });
      const json = await res.json();
      if (!res.ok || !json.success) {
        throw new Error(json.error || "Failed to save screenshot");
      }

      setScreenshotData(null);
      setOcrResult(null);
      setPnlInput("");
      setNotes("");
      await fetchJournal(selectedMemberId);
    } catch (err: any) {
      setErrorMsg(err?.message || "Failed to save screenshot");
    } finally {
      setSubmitting(false);
    }
  };

  const handleDeleteTrade = async (id: string) => {
    if (!confirm("Delete this screenshot entry?")) return;
    try {
      const res = await fetch(`/api/journal?id=${id}`, { method: "DELETE" });
      const json = await res.json();
      if (json.success) {
        if (selectedTrade?.id === id) {
          setSelectedTrade(null);
        }
        fetchJournal();
      }
    } catch (err) {
      console.error("handleDeleteTrade error:", err);
    }
  };

  const totalNetPnl = analytics?.totalPnlDollars ?? 0;
  const winRate = analytics?.winRatePercent ?? 0;
  const wins = analytics?.wins ?? 0;
  const losses = analytics?.losses ?? 0;
  const avgWin = analytics?.avgWinDollars ?? 0;
  const avgLoss = analytics?.avgLossDollars ?? 0;

  // Compute live Average R:R from green/red chart boxes (or fallback to server analytics / win-loss ratio)
  const getTradeBoxRR = (t: TradeLogEntry): number | null => {
    const ai = t.aiMetrics;
    if (ai?.rrRatio != null && ai.rrRatio > 0 && ai.rrRatio < 100) return ai.rrRatio;
    const stopPts =
      t.stopPts ??
      ai?.stopPts ??
      (t.entryPrice > 0 && t.stopPrice > 0 ? Math.abs(t.entryPrice - t.stopPrice) : null);
    const tpPts =
      t.tpPts ??
      ai?.tpPts ??
      (t.entryPrice > 0 && t.targetPrice > 0 ? Math.abs(t.targetPrice - t.entryPrice) : null);
    if (stopPts != null && stopPts > 0 && tpPts != null && tpPts > 0) {
      return Math.round((tpPts / stopPts) * 100) / 100;
    }
    return null;
  };
  const liveBoxRRs = trades
    .map(getTradeBoxRR)
    .filter((v): v is number => v !== null && Number.isFinite(v));
  const avgRR =
    liveBoxRRs.length > 0
      ? Math.round((liveBoxRRs.reduce((a, b) => a + b, 0) / liveBoxRRs.length) * 100) / 100
      : analytics?.avgRR ?? (avgWin > 0 && avgLoss > 0 ? Math.round((avgWin / avgLoss) * 100) / 100 : null);
  const avgRRLabelSource =
    liveBoxRRs.length > 0
      ? `${liveBoxRRs.length} box`
      : analytics?.avgRRSource === "DOLLAR_WIN_LOSS" || (avgWin > 0 && avgLoss > 0)
      ? "win/loss $"
      : null;

  const unreadCount = trades.filter(
    (t) =>
      !hasExtractedAiMetrics(t) &&
      Boolean(t.screenshotPath || t.screenshotSignedUrl || t.screenshotDataUrl)
  ).length;

  const isViewingOwnJournal =
    selectedMemberId === "me" ||
    (currentUserId !== null && selectedMemberId === currentUserId);
  const activeMember = members.find((m) =>
    selectedMemberId === "me" ? m.isCurrentUser : m.userId === selectedMemberId
  );

  return (
    <div className="min-h-screen bg-[#111215] text-zinc-100 flex flex-col font-sans">
      <Header selectedInstrument={symbol} onSelectInstrument={(inst) => setSymbol(inst)} />

      <main className="flex-1 max-w-[1640px] w-full mx-auto px-4 sm:px-6 py-5 space-y-5">
        {/* 0. USER JOURNAL SWITCHER ([You] vs Other Platform Users) */}
        {members.length > 0 && (
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
            <div className="flex flex-wrap items-center gap-2">
              <Users className="w-3.5 h-3.5 text-[#94A3B8] mr-0.5" />
              {members.map((m) => {
                const isActive =
                  selectedMemberId === "me" ? m.isCurrentUser : selectedMemberId === m.userId;
                return (
                  <button
                    key={m.userId}
                    type="button"
                    onClick={() => {
                      setSelectedTrade(null);
                      setSelectedMemberId(m.isCurrentUser ? "me" : m.userId);
                    }}
                    className={`px-3 py-1.5 rounded-full text-xs font-medium transition-colors ${
                      isActive
                        ? "bg-zinc-100 text-[#111215] font-semibold"
                        : "bg-[#191B20] text-[#94A3B8] hover:text-zinc-100 hover:bg-[#202329]"
                    }`}
                  >
                    <span>
                      {m.displayName}
                      {m.isCurrentUser ? " (You)" : ""}
                    </span>
                    <span className="ml-1.5 font-mono tabular-nums opacity-75">
                      · {m.tradeCount}
                    </span>
                  </button>
                );
              })}
            </div>
            {!isViewingOwnJournal && activeMember && (
              <span className="text-xs text-[#94A3B8]">
                Viewing <span className="text-zinc-200 font-medium">{activeMember.displayName}&apos;s</span> log (read-only)
              </span>
            )}
          </div>
        )}

        {/* 1. COMPACT SUMMARY BAR */}
        <div className="px-5 py-4 rounded-xl bg-[#191B20] flex flex-col lg:flex-row lg:items-center justify-between gap-4 text-xs">
          <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-6 gap-4 sm:gap-6 w-full lg:w-auto">
            <div>
              <span className="text-[#94A3B8] text-xs font-medium block mb-0.5">Net P&amp;L</span>
              <span
                className={`text-base font-mono font-bold tabular-nums ${
                  totalNetPnl >= 0 ? "text-[#4ADE80]" : "text-[#FB7185]"
                }`}
              >
                {totalNetPnl >= 0 ? "+" : "-"}${Math.abs(totalNetPnl).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
              </span>
            </div>

            <div>
              <span className="text-[#94A3B8] text-xs font-medium block mb-0.5">Win Rate</span>
              <span className="text-base font-mono font-bold tabular-nums text-zinc-100">
                {winRate.toFixed(1)}%
              </span>
            </div>

            <div>
              <span className="text-[#94A3B8] text-xs font-medium block mb-0.5">
                Average R:R{avgRRLabelSource ? ` (${avgRRLabelSource})` : ""}
              </span>
              <span
                className={`text-base font-mono font-bold tabular-nums ${
                  avgRR == null
                    ? "text-[#94A3B8]"
                    : avgRR >= 1.5
                    ? "text-[#34D399]"
                    : avgRR >= 1.0
                    ? "text-amber-300"
                    : "text-[#FB7185]"
                }`}
              >
                {avgRR != null ? `1 : ${avgRR.toFixed(2)}` : "—"}
              </span>
            </div>

            <div>
              <span className="text-[#94A3B8] text-xs font-medium block mb-0.5">Green / Red</span>
              <span className="text-base font-mono font-bold tabular-nums text-zinc-100">
                <span className="text-[#34D399]">{wins}</span>{" "}
                <span className="text-zinc-600">/</span>{" "}
                <span className="text-[#FB7185]">{losses}</span>
              </span>
            </div>

            <div>
              <span className="text-[#94A3B8] text-xs font-medium block mb-0.5">Avg Win / Loss</span>
              <span className="text-base font-mono font-bold tabular-nums">
                <span className="text-[#34D399]">+${avgWin.toFixed(0)}</span>
                <span className="text-zinc-600"> / </span>
                <span className="text-[#FB7185]">-${avgLoss.toFixed(0)}</span>
              </span>
            </div>

            <div>
              <span className="text-[#94A3B8] text-xs font-medium block mb-0.5">Screenshots</span>
              <span className="text-base font-mono font-bold tabular-nums text-zinc-100">
                {trades.length}
              </span>
            </div>
          </div>

          <span className="text-xs text-[#94A3B8]">
            Screenshot-only P&amp;L tracker
          </span>
        </div>

        {/* 2. SCREENSHOT DROP / CMD+V PASTE / UPLOAD AREA (Own Journal Only) */}
        {isViewingOwnJournal && (
        <div
          onDrop={handleDrop}
          onDragOver={(e) => e.preventDefault()}
          className="rounded-xl bg-[#181A1F] border border-dashed border-white/10 hover:border-white/20 px-4 py-2.5 transition-colors"
        >
          <input
            ref={fileInputRef}
            type="file"
            accept="image/*"
            className="hidden"
            onChange={(e) => {
              const file = e.target.files?.[0];
              if (file) readFileAsDataUrl(file);
              e.target.value = "";
            }}
          />

          {!screenshotData ? (
            <div
              onClick={() => fileInputRef.current?.click()}
              className="py-2 flex flex-col sm:flex-row items-center justify-center text-center sm:text-left cursor-pointer gap-2.5 sm:gap-3"
            >
              <div className="p-2 rounded-full bg-[#202329] text-zinc-300 shrink-0">
                <Upload className="w-3.5 h-3.5" />
              </div>
              <div className="space-y-0.5">
                <div className="text-xs font-medium text-zinc-200">
                  Drop your trade screenshot, click to browse, or press{" "}
                  <kbd className="px-1.5 py-0.5 rounded bg-[#202329] font-mono text-[11px] text-zinc-200">
                    Cmd+V
                  </kbd>
                </div>
                <p className="text-[11px] text-[#94A3B8]">
                  Automatically reads the green/red chart R:R box, Entry, SL, TP &amp; P&amp;L.
                </p>
              </div>
            </div>
          ) : (
            <form onSubmit={handleSaveScreenshot} className="space-y-4 py-1.5">
              <div className="flex flex-col md:flex-row gap-4 items-start">
                {/* Screenshot Thumbnail */}
                <div className="relative w-full md:w-64 shrink-0 rounded-xl overflow-hidden bg-[#111215]">
                  <img
                    src={screenshotData}
                    alt="Trade screenshot preview"
                    className="w-full h-36 object-contain"
                  />
                  <button
                    type="button"
                    onClick={() => {
                      setScreenshotData(null);
                      setOcrResult(null);
                      setPnlInput("");
                      setErrorMsg(null);
                    }}
                    className="absolute top-2 right-2 p-1 rounded-full bg-[#191B20]/90 text-zinc-300 hover:text-white transition-colors"
                    title="Remove screenshot"
                  >
                    <X className="w-3.5 h-3.5" />
                  </button>
                </div>

                {/* Auto-Detected Overlay & Save Controls */}
                <div className="flex-1 w-full space-y-3">
                  {/* Detection Status Banner */}
                  {scanningOcr ? (
                    <div className="px-3.5 py-2.5 rounded-xl bg-[#111215] flex items-center space-x-2 text-xs text-zinc-300">
                      <Loader2 className="w-3.5 h-3.5 animate-spin text-[#34D399]" />
                      <span>Reading chart price axis, green/red box &amp; P&amp;L...</span>
                    </div>
                  ) : ocrResult ? (
                    <div className="px-3.5 py-2.5 rounded-xl bg-[#111215] flex flex-wrap items-center justify-between gap-2 text-xs">
                      <div className="flex flex-wrap items-center gap-2">
                        {ocrResult.pnlDollars !== null || ocrResult.aiMetrics?.entryPrice ? (
                          <CheckCircle2
                            className={`w-3.5 h-3.5 ${
                              ocrResult.aiMetrics?.direction === "SHORT" || ocrResult.overlayColor === "RED"
                                ? "text-[#FB7185]"
                                : "text-[#34D399]"
                            }`}
                          />
                        ) : (
                          <AlertCircle className="w-3.5 h-3.5 text-amber-300" />
                        )}
                        <span
                          className={`px-2.5 py-0.5 rounded-full text-[11px] font-medium ${
                            ocrResult.overlayColor === "GREEN"
                              ? "bg-emerald-500/10 text-[#34D399]"
                              : ocrResult.overlayColor === "RED"
                              ? "bg-rose-500/10 text-[#FB7185]"
                              : "bg-white/[0.06] text-zinc-300"
                          }`}
                        >
                          {ocrResult.aiMetrics?.biasLabel && ocrResult.aiMetrics.biasLabel !== "UNKNOWN"
                            ? ocrResult.aiMetrics.biasLabel
                            : ocrResult.overlayColor === "GREEN"
                            ? "Green Overlay"
                            : ocrResult.overlayColor === "RED"
                            ? "Red Overlay"
                            : "Chart Ready"}
                        </span>
                        <span className="text-zinc-300 font-mono tabular-nums">
                          {ocrResult.pnlDollars !== null
                            ? `P&L: ${ocrResult.rawText || `$${ocrResult.pnlDollars}`}`
                            : ocrResult.aiMetrics?.entryTimeET || ocrResult.aiMetrics?.entryPrice
                            ? `Entry ${ocrResult.aiMetrics.entryTimeET || ""}${ocrResult.aiMetrics.entryPrice ? ` @ ${ocrResult.aiMetrics.entryPrice.toFixed(2)}` : ""}${ocrResult.aiMetrics.stopPts != null ? ` · SL ${ocrResult.aiMetrics.stopPts} pts` : ""}${ocrResult.aiMetrics.tpPts != null ? ` · TP ${ocrResult.aiMetrics.tpPts} pts` : ""}`
                            : "No explicit $ P&L printed — enter P&L below if closed, or leave blank for setup chart."}
                        </span>
                      </div>

                      {ocrResult.overlayCropDataUrl && (
                        <div className="flex items-center space-x-1.5">
                          <span className="text-[11px] text-[#94A3B8]">Detected crop:</span>
                          <img
                            src={ocrResult.overlayCropDataUrl}
                            alt="Detected P&L overlay crop"
                            className="h-6 max-w-[120px] object-contain rounded-lg"
                          />
                        </div>
                      )}
                    </div>
                  ) : null}

                  {errorMsg && (
                    <div className="px-3.5 py-2.5 rounded-xl bg-rose-500/10 text-xs text-rose-200">
                      {errorMsg}
                    </div>
                  )}

                  {/* Simple 3-Field Confirmation Row */}
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 text-xs">
                    <div>
                      <label className="text-[#94A3B8] text-xs font-medium block mb-1">
                        P&amp;L ($) <span className="opacity-75 font-normal">(optional for setup charts)</span>
                      </label>
                      <input
                        type="number"
                        step="0.01"
                        value={pnlInput}
                        onChange={(e) => setPnlInput(e.target.value)}
                        placeholder="0.00 if setup chart"
                        className={`w-full bg-[#111215] rounded-lg px-3 py-2 font-mono tabular-nums font-semibold focus:outline-none focus:ring-1 focus:ring-white/20 ${
                          parseFloat(pnlInput) < 0
                            ? "text-[#FB7185]"
                            : parseFloat(pnlInput) > 0
                            ? "text-[#34D399]"
                            : "text-zinc-100"
                        }`}
                      />
                    </div>

                    <div>
                      <label className="text-[#94A3B8] text-xs font-medium block mb-1">Date</label>
                      <input
                        type="date"
                        value={tradeDate}
                        onChange={(e) => setTradeDate(e.target.value)}
                        className="w-full bg-[#111215] rounded-lg px-3 py-2 text-zinc-100 font-mono tabular-nums focus:outline-none focus:ring-1 focus:ring-white/20"
                        required
                      />
                    </div>

                    <div>
                      <label className="text-[#94A3B8] text-xs font-medium block mb-1">
                        Quick Note (Optional)
                      </label>
                      <input
                        type="text"
                        value={notes}
                        onChange={(e) => setNotes(e.target.value)}
                        placeholder="e.g. Bounced off VWAP"
                        className="w-full bg-[#111215] rounded-lg px-3 py-2 text-zinc-200 focus:outline-none focus:ring-1 focus:ring-white/20"
                      />
                    </div>
                  </div>

                  <div className="flex justify-end space-x-2">
                    <button
                      type="submit"
                      disabled={submitting || scanningOcr}
                      className="px-4 py-2 rounded-lg bg-zinc-100 hover:bg-white text-[#111215] font-semibold text-xs transition-colors disabled:opacity-50"
                    >
                      {submitting ? "Saving..." : "Save Screenshot"}
                    </button>
                  </div>
                </div>
              </div>
            </form>
          )}
        </div>
        )}

        {/* 3. SCREENSHOT P&L LEDGER TABLE */}
        <div className="rounded-xl bg-[#191B20] overflow-hidden">
          <div className="px-5 py-3.5 border-b border-white/[0.06] flex flex-wrap items-center justify-between gap-2 text-xs">
            <span className="font-medium text-[#94A3B8] text-[13px]">
              {isViewingOwnJournal
                ? `Your P&L Ledger (${trades.length})`
                : `${activeMember?.displayName || "User"}'s P&L Ledger (${trades.length})`}
            </span>
            <div className="flex items-center gap-3">
              {unreadCount > 0 && (
                <button
                  type="button"
                  onClick={handleAnalyzeAllUnread}
                  disabled={batchAnalyzing}
                  className="px-3 py-1 rounded-full bg-[#202329] hover:bg-[#272A33] text-zinc-200 text-xs font-medium flex items-center gap-1.5 transition-colors disabled:opacity-50"
                >
                  {batchAnalyzing ? (
                    <Loader2 className="w-3 h-3 animate-spin text-[#34D399]" />
                  ) : (
                    <Sparkles className="w-3 h-3 text-[#34D399]" />
                  )}
                  <span>
                    {batchAnalyzing ? "Reading charts..." : `Read All Charts (${unreadCount})`}
                  </span>
                </button>
              )}
              <span className="text-[#94A3B8] text-xs">
                Click any row to inspect &amp; auto-read setup metrics
              </span>
            </div>
          </div>

          <div className="overflow-x-auto p-1.5">
            <table className="w-full text-left text-xs">
              <thead className="text-[#94A3B8] text-xs font-medium border-b border-white/[0.06]">
                <tr>
                  <th className="py-2.5 px-4 font-medium">Date</th>
                  <th className="py-2.5 px-3 font-medium">Direction</th>
                  <th className="py-2.5 px-3 font-medium">Entry</th>
                  <th className="py-2.5 px-3 font-medium">SL / TP · R:R</th>
                  <th className="py-2.5 px-3 text-right font-medium">P&amp;L ($)</th>
                  <th className="py-2.5 px-3 font-medium">MinBook Call</th>
                  <th className="py-2.5 px-3 text-center w-12"></th>
                </tr>
              </thead>
              <tbody>
                {loading ? (
                  <tr>
                    <td colSpan={7} className="py-10 text-center text-[#94A3B8] text-xs">
                      Loading journal entries...
                    </td>
                  </tr>
                ) : trades.length === 0 ? (
                  <tr>
                    <td colSpan={7} className="py-10 text-center text-[#94A3B8] text-xs">
                      {isViewingOwnJournal ? (
                        <>
                          No screenshots saved yet. Drop or paste (<kbd className="px-1.5 py-0.5 rounded bg-[#202329] font-mono text-[11px] text-zinc-200">Cmd+V</kbd>) your first screenshot above.
                        </>
                      ) : (
                        <>No journal entries logged by {activeMember?.displayName || "this user"} yet.</>
                      )}
                    </td>
                  </tr>
                ) : (
                  trades.map((t) => {
                    const audit = auditMap[t.tradeDate];
                    const isWin = t.actualPnlDollars >= 0;
                    const ai = t.aiMetrics;
                    const isBull =
                      ai?.direction === "LONG" ||
                      ai?.direction === "BULLISH" ||
                      t.direction === "LONG";
                    const isBear =
                      ai?.direction === "SHORT" ||
                      ai?.direction === "BEARISH" ||
                      t.direction === "SHORT";
                    const dirText = isBull
                      ? "Bullish"
                      : isBear
                      ? "Bearish"
                      : t.overlayColor === "GREEN"
                      ? "Green"
                      : t.overlayColor === "RED"
                      ? "Red"
                      : isWin
                      ? "Green"
                      : "Red";

                    const slPts = t.stopPts ?? ai?.stopPts ?? null;
                    const tpPts = t.tpPts ?? ai?.tpPts ?? null;
                    const boxRR = getTradeBoxRR(t);
                    const entryTimeText = ai?.entryTimeET || t.entryTimeET || "—";

                    return (
                      <tr
                        key={t.id}
                        onClick={() => handleSelectTrade(t)}
                        className="hover:bg-[#202329] transition-colors cursor-pointer group"
                      >
                        <td className="py-3.5 px-4 text-zinc-200 font-mono tabular-nums font-medium rounded-l-lg">
                          {t.tradeDate}
                        </td>

                        <td className="py-3.5 px-3">
                          <span
                            className={`px-2.5 py-0.5 rounded-full text-[11px] font-medium ${
                              isBull
                                ? "bg-emerald-500/10 text-[#34D399]"
                                : isBear
                                ? "bg-rose-500/10 text-[#FB7185]"
                                : dirText === "Green"
                                ? "bg-emerald-500/10 text-[#34D399]"
                                : "bg-rose-500/10 text-[#FB7185]"
                            }`}
                          >
                            {dirText}
                          </span>
                        </td>

                        <td className="py-3.5 px-3 text-zinc-200 font-mono tabular-nums">
                          {entryTimeText}
                        </td>

                        <td className="py-3.5 px-3 text-[#94A3B8] font-mono tabular-nums">
                          {slPts != null || tpPts != null || boxRR != null ? (
                            <span>
                              {slPts != null || tpPts != null
                                ? `${slPts != null ? `${slPts}` : "—"} / ${tpPts != null ? `${tpPts}` : "—"} pts`
                                : "Overlay box"}
                              {boxRR != null && (
                                <span
                                  className={`ml-1.5 font-semibold ${
                                    boxRR >= 1.5
                                      ? "text-[#34D399]"
                                      : boxRR >= 1.0
                                      ? "text-amber-300"
                                      : "text-[#FB7185]"
                                  }`}
                                >
                                  · 1:{boxRR.toFixed(2)}
                                </span>
                              )}
                            </span>
                          ) : (
                            <span className="font-sans">Click to read</span>
                          )}
                        </td>

                        <td
                          className={`py-3.5 px-3 text-right font-mono tabular-nums font-semibold ${
                            isWin ? "text-[#4ADE80]" : "text-[#FB7185]"
                          }`}
                        >
                          {isWin ? "+" : "-"}${Math.abs(t.actualPnlDollars).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                        </td>

                        <td className="py-3.5 px-3">
                          {audit?.prediction ? (
                            <span className="text-xs text-zinc-300">
                              {audit.prediction.biasVerdict}
                              {audit.grade && (
                                <span
                                  className={`ml-2 px-2 py-0.5 rounded-full text-[11px] font-medium ${
                                    audit.grade.biasCorrect
                                      ? "bg-emerald-500/10 text-[#34D399]"
                                      : "bg-rose-500/10 text-[#FB7185]"
                                  }`}
                                >
                                  {audit.grade.biasCorrect ? "Hit" : "Miss"}
                                </span>
                              )}
                            </span>
                          ) : (
                            <span className="text-[#94A3B8]/60 text-xs">No call recorded</span>
                          )}
                        </td>

                        <td className="py-3.5 px-3 text-center rounded-r-lg">
                          <button
                            onClick={(e) => {
                              e.stopPropagation();
                              handleSelectTrade(t);
                            }}
                            className="p-1.5 rounded-lg text-[#94A3B8] hover:text-zinc-100 opacity-60 group-hover:opacity-100 transition-opacity"
                            title="View screenshot & AI metrics"
                          >
                            <Eye className="w-4 h-4" />
                          </button>
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
        </div>

        {/* 4. RIGHT-SIDE SCREENSHOT VIEWER & AI METRIC EXTRACTOR SHEET */}
        <Sheet open={!!selectedTrade} onOpenChange={(open) => !open && setSelectedTrade(null)}>
          <SheetContent
            side="right"
            className="w-full sm:max-w-xl bg-[#14161B] border-l border-white/[0.06] p-0 overflow-y-auto"
          >
            {selectedTrade && (() => {
              const ai = selectedTrade.aiMetrics;
              const entryTimeDisplay = ai?.entryTimeET || selectedTrade.entryTimeET || "—";
              const entryPx =
                ai?.entryPrice ?? (selectedTrade.entryPrice > 0 ? selectedTrade.entryPrice : null);
              const slPx =
                ai?.stopPrice ?? (selectedTrade.stopPrice > 0 ? selectedTrade.stopPrice : null);
              const tpPx =
                ai?.targetPrice ?? (selectedTrade.targetPrice > 0 ? selectedTrade.targetPrice : null);
              const slPts = selectedTrade.stopPts ?? ai?.stopPts ?? null;
              const tpPts = selectedTrade.tpPts ?? ai?.tpPts ?? null;

              const isBull =
                ai?.direction === "LONG" ||
                ai?.direction === "BULLISH" ||
                selectedTrade.direction === "LONG";
              const isBear =
                ai?.direction === "SHORT" ||
                ai?.direction === "BEARISH" ||
                selectedTrade.direction === "SHORT";
              const dirDisplay = isBull
                ? "Bullish (Long)"
                : isBear
                ? "Bearish (Short)"
                : "Not detected";

              const fmtPx = (v: number | null | undefined) =>
                v != null
                  ? v.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })
                  : null;
              const selectedRR = getTradeBoxRR(selectedTrade);

              return (
                <div className="p-5 sm:p-6 space-y-5 text-xs">
                  <SheetHeader className="p-0 border-b border-white/[0.06] pb-4">
                    <div className="flex items-center justify-between">
                      <div>
                        <SheetTitle className="text-sm font-semibold text-zinc-100 flex flex-wrap items-center gap-2">
                          <span className="font-mono tabular-nums">{selectedTrade.tradeDate}</span>
                          <span className="px-2.5 py-0.5 rounded-full text-[11px] font-medium bg-[#191B20] text-zinc-300">
                            {selectedTrade.authorName || (selectedTrade.isOwner ? "You" : "Member")}
                          </span>
                          <span
                            className={`px-2.5 py-0.5 rounded-full text-[11px] font-medium ${
                              selectedTrade.actualPnlDollars >= 0
                                ? "bg-emerald-500/10 text-[#34D399]"
                                : "bg-rose-500/10 text-[#FB7185]"
                            }`}
                          >
                            {selectedTrade.overlayColor || (selectedTrade.actualPnlDollars >= 0 ? "Green" : "Red")}
                          </span>
                        </SheetTitle>
                        <SheetDescription className="text-[#94A3B8] text-xs mt-1">
                          {selectedTrade.rawOcrText
                            ? `Overlay note: ${selectedTrade.rawOcrText}`
                            : "Saved trade chart"}
                        </SheetDescription>
                      </div>

                      <div className="text-right font-mono tabular-nums pr-6">
                        <div
                          className={`text-base font-bold ${
                            selectedTrade.actualPnlDollars >= 0 ? "text-[#4ADE80]" : "text-[#FB7185]"
                          }`}
                        >
                          {selectedTrade.actualPnlDollars >= 0 ? "+" : "-"}$
                          {Math.abs(selectedTrade.actualPnlDollars).toLocaleString(undefined, {
                            minimumFractionDigits: 2,
                            maximumFractionDigits: 2,
                          })}
                        </div>
                      </div>
                    </div>
                  </SheetHeader>

                  {/* SIMPLE AI CHART METRICS CARD: Entry, Direction, SL, TP */}
                  <div className="rounded-xl bg-[#191B20] p-4 space-y-3">
                    <div className="flex items-center justify-between">
                      <span className="flex items-center gap-2 text-[13px] text-[#94A3B8] font-medium">
                        <Sparkles className="w-3.5 h-3.5 text-[#34D399]" />
                        <span>AI Chart Read</span>
                        {selectedRR != null && (
                          <span
                            className={`px-2.5 py-0.5 rounded-full font-mono text-[11px] font-medium ${
                              selectedRR >= 1.5
                                ? "bg-emerald-500/10 text-[#34D399]"
                                : selectedRR >= 1.0
                                ? "bg-amber-500/10 text-amber-300"
                                : "bg-rose-500/10 text-[#FB7185]"
                            }`}
                          >
                            R:R 1 : {selectedRR.toFixed(2)}
                          </span>
                        )}
                      </span>
                      <button
                        type="button"
                        onClick={() => runAnalyzeTrade(selectedTrade, true)}
                        disabled={analyzingTradeId === selectedTrade.id}
                        className="flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-[#202329] hover:bg-[#272A33] text-[11px] font-medium text-zinc-200 disabled:opacity-50 transition-colors"
                      >
                        <RefreshCw
                          className={`w-3 h-3 ${analyzingTradeId === selectedTrade.id ? "animate-spin" : ""}`}
                        />
                        <span>{analyzingTradeId === selectedTrade.id ? "Reading..." : "Re-read"}</span>
                      </button>
                    </div>

                    {analyzingTradeId === selectedTrade.id ? (
                      <div className="py-3 flex items-center gap-2 text-[#94A3B8] text-xs">
                        <Loader2 className="w-3.5 h-3.5 animate-spin text-[#34D399]" />
                        <span>Reading price axis, entry time &amp; green/red SL/TP box...</span>
                      </div>
                    ) : (
                      <div className="grid grid-cols-2 gap-3">
                        <div className="rounded-xl bg-[#14161B] p-3">
                          <span className="text-xs font-medium text-[#94A3B8] block mb-0.5">Entry</span>
                          <span className="text-xs font-mono tabular-nums font-semibold text-zinc-100">
                            {entryTimeDisplay}
                            {fmtPx(entryPx) ? ` · ${fmtPx(entryPx)}` : ""}
                          </span>
                        </div>

                        <div className="rounded-xl bg-[#14161B] p-3">
                          <span className="text-xs font-medium text-[#94A3B8] block mb-0.5">Direction</span>
                          <span
                            className={`text-xs font-semibold ${
                              isBull ? "text-[#34D399]" : isBear ? "text-[#FB7185]" : "text-zinc-300"
                            }`}
                          >
                            {dirDisplay}
                          </span>
                        </div>

                        <div className="rounded-xl bg-[#14161B] p-3">
                          <span className="text-xs font-medium text-[#94A3B8] block mb-0.5">SL</span>
                          <span className="text-xs font-mono tabular-nums font-semibold text-[#FB7185]">
                            {slPts != null || fmtPx(slPx)
                              ? `${slPts != null ? `${slPts} pts` : "—"}${fmtPx(slPx) ? ` · ${fmtPx(slPx)}` : ""}`
                              : "—"}
                          </span>
                        </div>

                        <div className="rounded-xl bg-[#14161B] p-3">
                          <span className="text-xs font-medium text-[#94A3B8] block mb-0.5">TP</span>
                          <span className="text-xs font-mono tabular-nums font-semibold text-[#34D399]">
                            {tpPts != null || fmtPx(tpPx)
                              ? `${tpPts != null ? `${tpPts} pts` : "—"}${fmtPx(tpPx) ? ` · ${fmtPx(tpPx)}` : ""}`
                              : "—"}
                          </span>
                        </div>
                      </div>
                    )}

                    {analyzeNotice && (
                      <div className="text-xs text-amber-300">
                        {analyzeNotice}{" "}
                        <Link href="/chat" className="underline text-amber-200">
                          Open Chat
                        </Link>
                      </div>
                    )}

                    {ai?.summary && (
                      <div className="text-xs text-[#94A3B8] leading-relaxed">
                        {ai.summary}
                      </div>
                    )}
                  </div>

                  {(selectedTrade.screenshotSignedUrl || selectedTrade.screenshotDataUrl) ? (
                    <div className="space-y-2">
                      <span className="font-medium text-[#94A3B8] text-[13px] block">
                        Trade Screenshot
                      </span>
                      <div className="rounded-xl overflow-hidden bg-[#111215] p-1.5">
                        <img
                          src={selectedTrade.screenshotSignedUrl || selectedTrade.screenshotDataUrl}
                          alt="Saved trade screenshot"
                          className="w-full max-h-[460px] object-contain rounded-lg"
                        />
                      </div>
                    </div>
                  ) : (
                    <div className="p-4 rounded-xl bg-[#191B20] text-[#94A3B8] flex items-center space-x-2">
                      <ImageIcon className="w-4 h-4" />
                      <span>No screenshot preview available for this entry.</span>
                    </div>
                  )}

                  {selectedTrade.isOwner !== false && (
                    <div className="p-3.5 rounded-xl bg-[#191B20] flex items-center justify-between gap-2">
                      <span className="text-xs font-medium text-[#94A3B8]">Fix P&amp;L ($)</span>
                      <div className="flex items-center gap-2">
                        {ai?.pnlDollars != null && ai.pnlDollars !== selectedTrade.actualPnlDollars && (
                          <button
                            type="button"
                            onClick={() => handleSaveEditedPnl(ai.pnlDollars!)}
                            disabled={savingPnlEdit}
                            className="px-2.5 py-1 rounded-full bg-emerald-500/10 text-[#34D399] font-mono text-[11px] font-medium"
                          >
                            Apply AI (${ai.pnlDollars})
                          </button>
                        )}
                        <input
                          type="number"
                          step="0.01"
                          value={editingPnl}
                          onChange={(e) => setEditingPnl(e.target.value)}
                          className="w-24 bg-[#111215] rounded-lg px-2.5 py-1.5 text-xs text-zinc-100 font-mono tabular-nums focus:outline-none focus:ring-1 focus:ring-white/20"
                        />
                        <button
                          type="button"
                          onClick={() => handleSaveEditedPnl()}
                          disabled={savingPnlEdit}
                          className="px-3 py-1.5 rounded-lg bg-[#202329] hover:bg-[#272A33] text-zinc-200 text-xs font-medium transition-colors"
                        >
                          {savingPnlEdit ? "..." : "Save"}
                        </button>
                      </div>
                    </div>
                  )}

                  {selectedTrade.notes && (
                    <div className="p-4 rounded-xl bg-[#191B20] text-zinc-300 text-xs leading-relaxed">
                      {selectedTrade.notes}
                    </div>
                  )}

                  {auditMap[selectedTrade.tradeDate]?.prediction && (
                    <div className="p-4 rounded-xl bg-[#191B20] space-y-1.5 text-xs">
                      <span className="text-xs font-medium text-[#94A3B8] block">
                        MinBook Frozen Call (<span className="font-mono">{selectedTrade.tradeDate}</span>)
                      </span>
                      <div className="text-zinc-100 font-medium">
                        {auditMap[selectedTrade.tradeDate].prediction.biasVerdict}
                      </div>
                      {auditMap[selectedTrade.tradeDate].grade && (
                        <div className="text-[11px] text-[#94A3B8] font-mono tabular-nums">
                          09:30–10:00 Open: {auditMap[selectedTrade.tradeDate].grade!.openPrice930.toFixed(1)} · Range:{" "}
                          {auditMap[selectedTrade.tradeDate].grade!.windowLow.toFixed(1)}–
                          {auditMap[selectedTrade.tradeDate].grade!.windowHigh.toFixed(1)} · Result:{" "}
                          {auditMap[selectedTrade.tradeDate].grade!.biasCorrect ? "Correct" : "Missed"}
                        </div>
                      )}
                    </div>
                  )}

                  {selectedTrade.isOwner !== false && (
                    <div className="pt-2 border-t border-white/[0.06] flex justify-end">
                      <button
                        onClick={() => handleDeleteTrade(selectedTrade.id)}
                        className="px-3.5 py-2 rounded-lg bg-[#191B20] hover:bg-rose-500/15 text-[#94A3B8] hover:text-[#FB7185] text-xs font-medium transition-colors flex items-center space-x-1.5"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                        <span>Delete Screenshot</span>
                      </button>
                    </div>
                  )}
                </div>
              );
            })()}
          </SheetContent>
        </Sheet>
      </main>
    </div>
  );
}

export default JournalPage;
