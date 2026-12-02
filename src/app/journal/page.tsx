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
    <div className="min-h-screen bg-zinc-950 text-zinc-100 flex flex-col font-sans">
      <Header selectedInstrument={symbol} onSelectInstrument={(inst) => setSymbol(inst)} />

      <main className="flex-1 max-w-[1640px] w-full mx-auto px-3 sm:px-5 lg:px-6 py-4 space-y-3.5">
        {/* 0. USER JOURNAL SWITCHER ([You] vs Other Platform Users) */}
        {members.length > 0 && (
          <div className="flex flex-wrap items-center justify-between gap-2 px-1 font-mono text-xs">
            <div className="flex flex-wrap items-center gap-1.5">
              <Users className="w-3.5 h-3.5 text-zinc-500 mr-0.5" />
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
                    className={`px-2.5 py-1 rounded text-[11px] border transition-colors ${
                      isActive
                        ? "bg-zinc-100 text-zinc-900 border-zinc-100 font-semibold"
                        : "bg-zinc-900/80 text-zinc-400 border-zinc-800 hover:text-zinc-200 hover:border-zinc-700"
                    }`}
                  >
                    {m.displayName}
                    {m.isCurrentUser ? " (You)" : ""} · {m.tradeCount}
                  </button>
                );
              })}
            </div>
            {!isViewingOwnJournal && activeMember && (
              <span className="text-[11px] font-sans text-zinc-400">
                Viewing <span className="text-zinc-200 font-medium">{activeMember.displayName}&apos;s</span> log (read-only)
              </span>
            )}
          </div>
        )}

        {/* 1. COMPACT SUMMARY BAR */}
        <div className="px-4 py-3 rounded-lg bg-zinc-900/70 border border-zinc-800/80 flex flex-col lg:flex-row lg:items-center justify-between gap-3 font-mono text-xs">
          <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-6 gap-3 sm:gap-5 w-full lg:w-auto">
            <div>
              <span className="text-zinc-500 uppercase text-[10px] block">Net P&amp;L</span>
              <span
                className={`text-sm font-bold tabular-nums ${
                  totalNetPnl >= 0 ? "text-emerald-400" : "text-rose-400"
                }`}
              >
                {totalNetPnl >= 0 ? "+" : "-"}${Math.abs(totalNetPnl).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
              </span>
            </div>

            <div className="sm:border-l sm:border-zinc-800/80 sm:pl-4">
              <span className="text-zinc-500 uppercase text-[10px] block">Win Rate</span>
              <span className="text-sm font-bold tabular-nums text-zinc-100">
                {winRate.toFixed(1)}%
              </span>
            </div>

            <div className="sm:border-l sm:border-zinc-800/80 sm:pl-4">
              <span className="text-zinc-500 uppercase text-[10px] block">
                Average R:R{avgRRLabelSource ? ` (${avgRRLabelSource})` : ""}
              </span>
              <span
                className={`text-sm font-bold tabular-nums ${
                  avgRR == null
                    ? "text-zinc-400"
                    : avgRR >= 1.5
                    ? "text-emerald-400"
                    : avgRR >= 1.0
                    ? "text-amber-300"
                    : "text-rose-400"
                }`}
              >
                {avgRR != null ? `1 : ${avgRR.toFixed(2)}` : "—"}
              </span>
            </div>

            <div className="md:border-l md:border-zinc-800/80 md:pl-4">
              <span className="text-zinc-500 uppercase text-[10px] block">Green / Red</span>
              <span className="text-sm font-bold tabular-nums text-zinc-100">
                <span className="text-emerald-400">{wins}</span> /{" "}
                <span className="text-rose-400">{losses}</span>
              </span>
            </div>

            <div className="sm:border-l sm:border-zinc-800/80 sm:pl-4">
              <span className="text-zinc-500 uppercase text-[10px] block">Avg Win / Loss</span>
              <span className="text-sm font-bold tabular-nums">
                <span className="text-emerald-400">+${avgWin.toFixed(0)}</span>
                <span className="text-zinc-600"> / </span>
                <span className="text-rose-400">-${avgLoss.toFixed(0)}</span>
              </span>
            </div>

            <div className="sm:border-l sm:border-zinc-800/80 sm:pl-4">
              <span className="text-zinc-500 uppercase text-[10px] block">Screenshots</span>
              <span className="text-sm font-bold tabular-nums text-zinc-100">
                {trades.length}
              </span>
            </div>
          </div>

          <span className="text-[11px] font-sans text-zinc-400">
            Screenshot-only P&amp;L tracker (reads green/red P&amp;L overlay)
          </span>
        </div>

        {/* 2. SCREENSHOT DROP / CMD+V PASTE / UPLOAD AREA (Own Journal Only) */}
        {isViewingOwnJournal && (
        <div
          onDrop={handleDrop}
          onDragOver={(e) => e.preventDefault()}
          className="rounded-lg bg-zinc-900/60 border border-dashed border-zinc-700/80 hover:border-zinc-500 p-4 transition-colors"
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
              className="py-5 flex flex-col items-center justify-center text-center cursor-pointer space-y-2"
            >
              <div className="p-2.5 rounded-full bg-zinc-950 border border-zinc-800 text-zinc-300">
                <Upload className="w-4 h-4" />
              </div>
              <div className="text-xs font-medium text-zinc-200">
                Drop your trade screenshot, click to browse, or press{" "}
                <kbd className="px-1.5 py-0.5 rounded bg-zinc-950 border border-zinc-800 font-mono text-[11px] text-zinc-300">
                  Cmd+V
                </kbd>
              </div>
              <p className="text-[11px] text-zinc-500 max-w-md">
                Automatically detects the green or red P&amp;L overlay on your chart/platform screenshot and reads the dollar P&amp;L.
              </p>
            </div>
          ) : (
            <form onSubmit={handleSaveScreenshot} className="space-y-3.5">
              <div className="flex flex-col md:flex-row gap-4 items-start">
                {/* Screenshot Thumbnail */}
                <div className="relative w-full md:w-64 shrink-0 rounded-lg overflow-hidden border border-zinc-800 bg-black">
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
                    className="absolute top-1.5 right-1.5 p-1 rounded bg-zinc-950/90 border border-zinc-700 text-zinc-300 hover:text-white"
                    title="Remove screenshot"
                  >
                    <X className="w-3.5 h-3.5" />
                  </button>
                </div>

                {/* Auto-Detected Overlay & Save Controls */}
                <div className="flex-1 w-full space-y-3">
                  {/* Detection Status Banner */}
                  {scanningOcr ? (
                    <div className="px-3 py-2 rounded bg-zinc-950 border border-zinc-800 flex items-center space-x-2 text-xs font-mono text-zinc-300">
                      <Loader2 className="w-3.5 h-3.5 animate-spin text-emerald-400" />
                      <span>Reading chart price axis, green/red box &amp; P&amp;L...</span>
                    </div>
                  ) : ocrResult ? (
                    <div className="px-3 py-2 rounded bg-zinc-950 border border-zinc-800 flex flex-wrap items-center justify-between gap-2 text-xs font-mono">
                      <div className="flex flex-wrap items-center gap-2">
                        {ocrResult.pnlDollars !== null || ocrResult.aiMetrics?.entryPrice ? (
                          <CheckCircle2
                            className={`w-3.5 h-3.5 ${
                              ocrResult.aiMetrics?.direction === "SHORT" || ocrResult.overlayColor === "RED"
                                ? "text-rose-400"
                                : "text-emerald-400"
                            }`}
                          />
                        ) : (
                          <AlertCircle className="w-3.5 h-3.5 text-amber-400" />
                        )}
                        <span
                          className={`px-1.5 py-0.2 rounded text-[10px] font-bold border ${
                            ocrResult.overlayColor === "GREEN"
                              ? "bg-emerald-500/10 text-emerald-400 border-emerald-500/20"
                              : ocrResult.overlayColor === "RED"
                              ? "bg-rose-500/10 text-rose-400 border-rose-500/20"
                              : "bg-zinc-800 text-zinc-300 border-zinc-700"
                          }`}
                        >
                          {ocrResult.aiMetrics?.biasLabel && ocrResult.aiMetrics.biasLabel !== "UNKNOWN"
                            ? ocrResult.aiMetrics.biasLabel
                            : ocrResult.overlayColor === "GREEN"
                            ? "GREEN OVERLAY"
                            : ocrResult.overlayColor === "RED"
                            ? "RED OVERLAY"
                            : "CHART READY"}
                        </span>
                        <span className="text-zinc-300">
                          {ocrResult.pnlDollars !== null
                            ? `P&L: ${ocrResult.rawText || `$${ocrResult.pnlDollars}`}`
                            : ocrResult.aiMetrics?.entryTimeET || ocrResult.aiMetrics?.entryPrice
                            ? `Entry ${ocrResult.aiMetrics.entryTimeET || ""}${ocrResult.aiMetrics.entryPrice ? ` @ ${ocrResult.aiMetrics.entryPrice.toFixed(2)}` : ""}${ocrResult.aiMetrics.stopPts != null ? ` · SL ${ocrResult.aiMetrics.stopPts} pts` : ""}${ocrResult.aiMetrics.tpPts != null ? ` · TP ${ocrResult.aiMetrics.tpPts} pts` : ""}`
                            : "No explicit $ P&L printed — enter P&L below if closed, or leave blank for setup chart."}
                        </span>
                      </div>

                      {ocrResult.overlayCropDataUrl && (
                        <div className="flex items-center space-x-1.5">
                          <span className="text-[10px] text-zinc-500">Detected crop:</span>
                          <img
                            src={ocrResult.overlayCropDataUrl}
                            alt="Detected P&L overlay crop"
                            className="h-6 max-w-[120px] object-contain rounded border border-zinc-700"
                          />
                        </div>
                      )}
                    </div>
                  ) : null}

                  {errorMsg && (
                    <div className="px-3 py-2 rounded bg-rose-500/10 border border-rose-500/20 text-xs text-rose-300">
                      {errorMsg}
                    </div>
                  )}

                  {/* Simple 3-Field Confirmation Row */}
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5 text-xs font-mono">
                    <div>
                      <label className="text-zinc-400 text-[11px] block mb-1">
                        P&amp;L ($) <span className="text-zinc-500">(optional for setup charts)</span>
                      </label>
                      <input
                        type="number"
                        step="0.01"
                        value={pnlInput}
                        onChange={(e) => setPnlInput(e.target.value)}
                        placeholder="0.00 if setup chart"
                        className={`w-full bg-zinc-950 border border-zinc-800 rounded px-2.5 py-1.5 tabular-nums font-bold ${
                          parseFloat(pnlInput) < 0
                            ? "text-rose-400"
                            : parseFloat(pnlInput) > 0
                            ? "text-emerald-400"
                            : "text-zinc-100"
                        }`}
                      />
                    </div>

                    <div>
                      <label className="text-zinc-400 text-[11px] block mb-1">Date</label>
                      <input
                        type="date"
                        value={tradeDate}
                        onChange={(e) => setTradeDate(e.target.value)}
                        className="w-full bg-zinc-950 border border-zinc-800 rounded px-2.5 py-1.5 text-zinc-100"
                        required
                      />
                    </div>

                    <div>
                      <label className="text-zinc-400 text-[11px] block mb-1">
                        Quick Note (Optional)
                      </label>
                      <input
                        type="text"
                        value={notes}
                        onChange={(e) => setNotes(e.target.value)}
                        placeholder="e.g. Bounced off VWAP"
                        className="w-full bg-zinc-950 border border-zinc-800 rounded px-2.5 py-1.5 text-zinc-200 font-sans"
                      />
                    </div>
                  </div>

                  <div className="flex justify-end space-x-2">
                    <button
                      type="submit"
                      disabled={submitting || scanningOcr}
                      className="px-4 py-1.5 rounded bg-zinc-100 hover:bg-white text-zinc-900 font-semibold text-xs transition-colors disabled:opacity-50"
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
        <div className="rounded-lg bg-zinc-900/70 border border-zinc-800/80 overflow-hidden font-mono">
          <div className="px-4 py-2.5 border-b border-zinc-800/80 bg-zinc-950/60 flex flex-wrap items-center justify-between gap-2 text-xs">
            <span className="font-semibold text-zinc-400 uppercase tracking-wider text-[11px]">
              {isViewingOwnJournal
                ? `Your P&L Ledger (${trades.length})`
                : `${activeMember?.displayName || "User"}'s P&L Ledger (${trades.length})`}
            </span>
            <div className="flex items-center gap-2">
              {unreadCount > 0 && (
                <button
                  type="button"
                  onClick={handleAnalyzeAllUnread}
                  disabled={batchAnalyzing}
                  className="px-2.5 py-1 rounded bg-zinc-900 hover:bg-zinc-800 text-zinc-200 border border-zinc-700 text-[11px] flex items-center gap-1.5 disabled:opacity-50"
                >
                  {batchAnalyzing ? (
                    <Loader2 className="w-3 h-3 animate-spin text-emerald-400" />
                  ) : (
                    <Sparkles className="w-3 h-3 text-emerald-400" />
                  )}
                  <span>
                    {batchAnalyzing ? "Reading charts..." : `Read All Charts (${unreadCount})`}
                  </span>
                </button>
              )}
              <span className="text-zinc-500 text-[11px] font-sans">
                Click any row to inspect &amp; auto-read setup metrics
              </span>
            </div>
          </div>

          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="bg-zinc-950/80 text-zinc-500 text-[10px] uppercase tracking-wider border-b border-zinc-800/80">
                <tr>
                  <th className="py-2.5 px-4">Date</th>
                  <th className="py-2.5 px-3">Direction</th>
                  <th className="py-2.5 px-3">Entry</th>
                  <th className="py-2.5 px-3">SL / TP · R:R</th>
                  <th className="py-2.5 px-3 text-right">P&amp;L ($)</th>
                  <th className="py-2.5 px-3">MinBook Call</th>
                  <th className="py-2.5 px-3 text-center w-12"></th>
                </tr>
              </thead>
              <tbody className="divide-y divide-zinc-800/60 tabular-nums">
                {loading ? (
                  <tr>
                    <td colSpan={7} className="py-8 text-center text-zinc-500 font-mono text-xs">
                      Loading journal entries...
                    </td>
                  </tr>
                ) : trades.length === 0 ? (
                  <tr>
                    <td colSpan={7} className="py-8 text-center text-zinc-500 font-sans text-xs">
                      {isViewingOwnJournal ? (
                        <>
                          No screenshots saved yet. Drop or paste (<kbd className="px-1 py-0.5 rounded bg-zinc-900 border border-zinc-800 font-mono text-[10px]">Cmd+V</kbd>) your first screenshot above.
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
                      ? "BULLISH"
                      : isBear
                      ? "BEARISH"
                      : t.overlayColor || (isWin ? "GREEN" : "RED");

                    const slPts = t.stopPts ?? ai?.stopPts ?? null;
                    const tpPts = t.tpPts ?? ai?.tpPts ?? null;
                    const boxRR = getTradeBoxRR(t);
                    const entryTimeText = ai?.entryTimeET || t.entryTimeET || "—";

                    return (
                      <tr
                        key={t.id}
                        onClick={() => handleSelectTrade(t)}
                        className="hover:bg-zinc-800/50 transition-colors cursor-pointer group"
                      >
                        <td className="py-3 px-4 text-zinc-200 font-medium">
                          {t.tradeDate}
                        </td>

                        <td className="py-3 px-3">
                          <span
                            className={`px-1.5 py-0.2 rounded text-[10px] font-bold border ${
                              isBull
                                ? "bg-emerald-500/10 text-emerald-400 border-emerald-500/20"
                                : isBear
                                ? "bg-rose-500/10 text-rose-400 border-rose-500/20"
                                : dirText === "GREEN"
                                ? "bg-emerald-500/10 text-emerald-400 border-emerald-500/20"
                                : "bg-rose-500/10 text-rose-400 border-rose-500/20"
                            }`}
                          >
                            {dirText}
                          </span>
                        </td>

                        <td className="py-3 px-3 text-zinc-300">
                          {entryTimeText}
                        </td>

                        <td className="py-3 px-3 text-zinc-400">
                          {slPts != null || tpPts != null || boxRR != null ? (
                            <span>
                              {slPts != null || tpPts != null
                                ? `${slPts != null ? `${slPts}` : "—"} / ${tpPts != null ? `${tpPts}` : "—"} pts`
                                : "Overlay box"}
                              {boxRR != null && (
                                <span
                                  className={`ml-1.5 font-semibold ${
                                    boxRR >= 1.5
                                      ? "text-emerald-400"
                                      : boxRR >= 1.0
                                      ? "text-amber-300"
                                      : "text-rose-400"
                                  }`}
                                >
                                  · 1:{boxRR.toFixed(2)}
                                </span>
                              )}
                            </span>
                          ) : (
                            "Click to read"
                          )}
                        </td>

                        <td
                          className={`py-3 px-3 text-right font-bold ${
                            isWin ? "text-emerald-400" : "text-rose-400"
                          }`}
                        >
                          {isWin ? "+" : "-"}${Math.abs(t.actualPnlDollars).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                        </td>

                        <td className="py-3 px-3">
                          {audit?.prediction ? (
                            <span className="text-[11px] text-zinc-300">
                              {audit.prediction.biasVerdict}
                              {audit.grade && (
                                <span
                                  className={`ml-2 px-1.5 py-0.2 rounded text-[10px] font-bold border ${
                                    audit.grade.biasCorrect
                                      ? "bg-emerald-500/10 text-emerald-400 border-emerald-500/20"
                                      : "bg-rose-500/10 text-rose-400 border-rose-500/20"
                                  }`}
                                >
                                  {audit.grade.biasCorrect ? "HIT" : "MISS"}
                                </span>
                              )}
                            </span>
                          ) : (
                            <span className="text-zinc-600 text-[11px]">No call recorded</span>
                          )}
                        </td>

                        <td className="py-3 px-3 text-center">
                          <button
                            onClick={(e) => {
                              e.stopPropagation();
                              handleSelectTrade(t);
                            }}
                            className="p-1 rounded text-zinc-500 hover:text-zinc-200 opacity-60 group-hover:opacity-100 transition-opacity"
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
            className="w-full sm:max-w-xl bg-zinc-950 border-l border-zinc-800 p-0 overflow-y-auto"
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
                ? "BULLISH (LONG)"
                : isBear
                ? "BEARISH (SHORT)"
                : "NOT DETECTED";

              const fmtPx = (v: number | null | undefined) =>
                v != null
                  ? v.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })
                  : null;
              const selectedRR = getTradeBoxRR(selectedTrade);

              return (
                <div className="p-5 space-y-4 font-mono text-xs">
                  <SheetHeader className="p-0 border-b border-zinc-800/80 pb-3">
                    <div className="flex items-center justify-between">
                      <div>
                        <SheetTitle className="text-sm font-bold text-zinc-100 flex flex-wrap items-center gap-2">
                          <span>{selectedTrade.tradeDate}</span>
                          <span className="px-2 py-0.5 rounded text-[10px] font-semibold bg-zinc-900 border border-zinc-800 text-zinc-300">
                            {selectedTrade.authorName || (selectedTrade.isOwner ? "You" : "Member")}
                          </span>
                          <span
                            className={`px-2 py-0.5 rounded text-[10px] font-bold border ${
                              selectedTrade.actualPnlDollars >= 0
                                ? "bg-emerald-500/10 text-emerald-400 border-emerald-500/20"
                                : "bg-rose-500/10 text-rose-400 border-rose-500/20"
                            }`}
                          >
                            {selectedTrade.overlayColor || (selectedTrade.actualPnlDollars >= 0 ? "GREEN" : "RED")}
                          </span>
                        </SheetTitle>
                        <SheetDescription className="text-zinc-500 text-[11px] mt-0.5">
                          {selectedTrade.rawOcrText
                            ? `Overlay note: ${selectedTrade.rawOcrText}`
                            : "Saved trade chart"}
                        </SheetDescription>
                      </div>

                      <div className="text-right tabular-nums pr-6">
                        <div
                          className={`text-base font-bold ${
                            selectedTrade.actualPnlDollars >= 0 ? "text-emerald-400" : "text-rose-400"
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
                  <div className="rounded-lg bg-zinc-900/70 border border-zinc-800/80 p-3 space-y-2.5">
                    <div className="flex items-center justify-between">
                      <span className="flex items-center gap-1.5 text-[10px] uppercase tracking-wider text-zinc-400 font-semibold">
                        <Sparkles className="w-3 h-3 text-emerald-400" />
                        <span>AI Chart Read</span>
                        {selectedRR != null && (
                          <span
                            className={`ml-1 px-1.5 py-0.2 rounded text-[10px] font-bold border ${
                              selectedRR >= 1.5
                                ? "bg-emerald-500/10 text-emerald-400 border-emerald-500/20"
                                : selectedRR >= 1.0
                                ? "bg-amber-500/10 text-amber-300 border-amber-500/20"
                                : "bg-rose-500/10 text-rose-400 border-rose-500/20"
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
                        className="flex items-center gap-1 px-2 py-0.5 rounded bg-zinc-950 hover:bg-zinc-800 border border-zinc-800 text-[10px] text-zinc-300 disabled:opacity-50"
                      >
                        <RefreshCw
                          className={`w-3 h-3 ${analyzingTradeId === selectedTrade.id ? "animate-spin" : ""}`}
                        />
                        <span>{analyzingTradeId === selectedTrade.id ? "Reading..." : "Re-read"}</span>
                      </button>
                    </div>

                    {analyzingTradeId === selectedTrade.id ? (
                      <div className="py-3 flex items-center gap-2 text-zinc-400 text-xs">
                        <Loader2 className="w-3.5 h-3.5 animate-spin text-emerald-400" />
                        <span>Reading price axis, entry time &amp; green/red SL/TP box...</span>
                      </div>
                    ) : (
                      <div className="grid grid-cols-2 gap-2 tabular-nums">
                        <div className="rounded bg-zinc-950/80 border border-zinc-800/80 p-2">
                          <span className="text-[10px] text-zinc-500 uppercase block">Entry</span>
                          <span className="text-xs font-bold text-zinc-100">
                            {entryTimeDisplay}
                            {fmtPx(entryPx) ? ` · ${fmtPx(entryPx)}` : ""}
                          </span>
                        </div>

                        <div className="rounded bg-zinc-950/80 border border-zinc-800/80 p-2">
                          <span className="text-[10px] text-zinc-500 uppercase block">Direction</span>
                          <span
                            className={`text-xs font-bold ${
                              isBull ? "text-emerald-400" : isBear ? "text-rose-400" : "text-zinc-300"
                            }`}
                          >
                            {dirDisplay}
                          </span>
                        </div>

                        <div className="rounded bg-zinc-950/80 border border-zinc-800/80 p-2">
                          <span className="text-[10px] text-zinc-500 uppercase block">SL</span>
                          <span className="text-xs font-bold text-rose-400">
                            {slPts != null || fmtPx(slPx)
                              ? `${slPts != null ? `${slPts} pts` : "—"}${fmtPx(slPx) ? ` · ${fmtPx(slPx)}` : ""}`
                              : "—"}
                          </span>
                        </div>

                        <div className="rounded bg-zinc-950/80 border border-zinc-800/80 p-2">
                          <span className="text-[10px] text-zinc-500 uppercase block">TP</span>
                          <span className="text-xs font-bold text-emerald-400">
                            {tpPts != null || fmtPx(tpPx)
                              ? `${tpPts != null ? `${tpPts} pts` : "—"}${fmtPx(tpPx) ? ` · ${fmtPx(tpPx)}` : ""}`
                              : "—"}
                          </span>
                        </div>
                      </div>
                    )}

                    {analyzeNotice && (
                      <div className="text-[11px] text-amber-300 font-sans">
                        {analyzeNotice}{" "}
                        <Link href="/chat" className="underline text-amber-200">
                          Open Chat
                        </Link>
                      </div>
                    )}

                    {ai?.summary && (
                      <div className="text-[11px] text-zinc-400 font-sans leading-snug">
                        {ai.summary}
                      </div>
                    )}
                  </div>

                  {(selectedTrade.screenshotSignedUrl || selectedTrade.screenshotDataUrl) ? (
                    <div className="space-y-1.5">
                      <span className="font-semibold text-zinc-400 uppercase text-[10px] tracking-wider block">
                        Trade Screenshot
                      </span>
                      <div className="rounded-lg border border-zinc-800/80 overflow-hidden bg-black p-1">
                        <img
                          src={selectedTrade.screenshotSignedUrl || selectedTrade.screenshotDataUrl}
                          alt="Saved trade screenshot"
                          className="w-full max-h-[460px] object-contain rounded"
                        />
                      </div>
                    </div>
                  ) : (
                    <div className="p-4 rounded bg-zinc-900/50 border border-zinc-800 text-zinc-500 flex items-center space-x-2">
                      <ImageIcon className="w-4 h-4" />
                      <span>No screenshot preview available for this entry.</span>
                    </div>
                  )}

                  {selectedTrade.isOwner !== false && (
                    <div className="p-2.5 rounded bg-zinc-900/50 border border-zinc-800/80 flex items-center justify-between gap-2">
                      <span className="text-[10px] uppercase text-zinc-500">Fix P&amp;L ($)</span>
                      <div className="flex items-center gap-1.5">
                        {ai?.pnlDollars != null && ai.pnlDollars !== selectedTrade.actualPnlDollars && (
                          <button
                            type="button"
                            onClick={() => handleSaveEditedPnl(ai.pnlDollars!)}
                            disabled={savingPnlEdit}
                            className="px-2 py-1 rounded bg-emerald-500/15 text-emerald-300 border border-emerald-500/30 text-[10px]"
                          >
                            Apply AI (${ai.pnlDollars})
                          </button>
                        )}
                        <input
                          type="number"
                          step="0.01"
                          value={editingPnl}
                          onChange={(e) => setEditingPnl(e.target.value)}
                          className="w-24 bg-zinc-950 border border-zinc-800 rounded px-2 py-1 text-xs text-zinc-100 tabular-nums"
                        />
                        <button
                          type="button"
                          onClick={() => handleSaveEditedPnl()}
                          disabled={savingPnlEdit}
                          className="px-2.5 py-1 rounded bg-zinc-800 hover:bg-zinc-700 text-zinc-200 text-[11px] font-sans"
                        >
                          {savingPnlEdit ? "..." : "Save"}
                        </button>
                      </div>
                    </div>
                  )}

                  {selectedTrade.notes && (
                    <div className="p-3 rounded bg-zinc-900/60 border border-zinc-800 text-zinc-300 font-sans text-xs">
                      {selectedTrade.notes}
                    </div>
                  )}

                  {auditMap[selectedTrade.tradeDate]?.prediction && (
                    <div className="p-3 rounded bg-zinc-900/60 border border-zinc-800 space-y-1 text-xs font-sans">
                      <span className="font-mono text-[10px] uppercase text-zinc-500 block">
                        MinBook Frozen Call ({selectedTrade.tradeDate})
                      </span>
                      <div className="text-zinc-200 font-medium">
                        {auditMap[selectedTrade.tradeDate].prediction.biasVerdict}
                      </div>
                      {auditMap[selectedTrade.tradeDate].grade && (
                        <div className="text-[11px] text-zinc-400 font-mono">
                          09:30–10:00 Open: {auditMap[selectedTrade.tradeDate].grade!.openPrice930.toFixed(1)} • Range:{" "}
                          {auditMap[selectedTrade.tradeDate].grade!.windowLow.toFixed(1)}–
                          {auditMap[selectedTrade.tradeDate].grade!.windowHigh.toFixed(1)} • Result:{" "}
                          {auditMap[selectedTrade.tradeDate].grade!.biasCorrect ? "CORRECT" : "MISSED"}
                        </div>
                      )}
                    </div>
                  )}

                  {selectedTrade.isOwner !== false && (
                    <div className="pt-2 border-t border-zinc-800/80 flex justify-end font-sans">
                      <button
                        onClick={() => handleDeleteTrade(selectedTrade.id)}
                        className="px-3 py-1.5 rounded bg-zinc-900 hover:bg-rose-950/40 text-zinc-400 hover:text-rose-400 border border-zinc-800 hover:border-rose-900/60 text-xs transition-colors flex items-center space-x-1.5"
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
