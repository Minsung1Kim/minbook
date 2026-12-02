"use client";

import React, { useState, useEffect } from "react";
import { Header } from "@/components/Header";
import {
  CalibrationAuditSummary,
  ProposedWeightUpdate,
} from "@/types/calibration";
import {
  RefreshCw,
  ShieldCheck,
  AlertTriangle,
  Sliders,
} from "lucide-react";

export default function PerformancePage() {
  const [loading, setLoading] = useState<boolean>(true);
  const [grading, setGrading] = useState<boolean>(false);
  const [applying, setApplying] = useState<boolean>(false);
  const [summary, setSummary] = useState<CalibrationAuditSummary | null>(null);
  const [selectedFilter, setSelectedFilter] = useState<
    "ALL" | "CORRECT" | "FAILED" | "RETRACE_HIT" | "STOP_HUNT"
  >("ALL");
  const [toastMessage, setToastMessage] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [expandedDate, setExpandedDate] = useState<string | null>(null);

  const fetchSummary = async () => {
    try {
      setLoading(true);
      setErrorMsg(null);
      const res = await fetch("/api/calibration/audit");
      const json = await res.json();
      if (json.success) {
        setSummary(json.data);
      } else {
        setErrorMsg(json.error || "Failed to load audit summary.");
      }
    } catch (err: any) {
      console.error("Failed to load audit summary:", err);
      setErrorMsg(err?.message || "Failed to load audit summary.");
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    fetchSummary();
  }, []);

  const handleGradePending = async () => {
    try {
      setGrading(true);
      const res = await fetch("/api/calibration/grade", { method: "POST" });
      const json = await res.json();
      if (json.success) {
        showToast(
          json.gradedCount > 0
            ? `Graded ${json.gradedCount} pending session(s).`
            : "All settled sessions are already graded."
        );
        await fetchSummary();
      } else {
        showToast(json.error || "Grading failed");
      }
    } catch (err: any) {
      showToast(err?.message || "Grading request failed");
    } finally {
      setGrading(false);
    }
  };

  const handleApplyProposedWeights = async (update: ProposedWeightUpdate) => {
    try {
      setApplying(true);
      const res = await fetch("/api/calibration/weights", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "apply",
          version: update.toVersion,
          weights: update.proposedWeights,
          sampleSizeUsed: update.sampleSize,
          outOfSampleAccuracy: update.proposedOutOfSampleAccuracy,
          changeSummary: update.summary,
        }),
      });
      const json = await res.json();
      if (json.success) {
        showToast(`Activated weights ${update.toVersion}`);
        await fetchSummary();
      } else {
        showToast(json.error || "Failed to apply weights");
      }
    } catch (err: any) {
      showToast(err?.message || "Request failed");
    } finally {
      setApplying(false);
    }
  };

  const showToast = (msg: string) => {
    setToastMessage(msg);
    setTimeout(() => setToastMessage(null), 4000);
  };

  const filteredHistory = (summary?.history || []).filter((item) => {
    if (selectedFilter === "ALL") return true;
    if (selectedFilter === "CORRECT") return item.grade?.biasCorrect === true;
    if (selectedFilter === "FAILED") return item.grade && item.grade.biasCorrect === false;
    if (selectedFilter === "RETRACE_HIT") return item.grade && item.grade.retraceTapped.length > 0;
    if (selectedFilter === "STOP_HUNT") return item.grade?.stopHuntOccurred === true;
    return true;
  });

  const dirCount = summary?.directionalCallsCount ?? 0;
  const dirCorrect = summary?.directionalCorrectCount ?? 0;
  const cautionCount = summary?.cautionCallsCount ?? 0;
  const cautionCorrect = summary?.cautionCorrectCount ?? 0;

  return (
    <div className="min-h-screen bg-[#111215] text-zinc-100 flex flex-col font-sans">
      <Header selectedInstrument="NQ" onSelectInstrument={() => {}} />

      {toastMessage && (
        <div className="fixed bottom-5 right-5 z-50 px-4 py-2.5 rounded-xl bg-[#191B20] border border-white/[0.08] text-zinc-100 text-xs shadow-2xl">
          {toastMessage}
        </div>
      )}

      <main className="flex-1 max-w-[1640px] w-full mx-auto px-4 sm:px-6 py-5 space-y-5">
        {/* Top Control Bar */}
        <div className="px-5 py-4 rounded-xl bg-[#191B20] flex flex-wrap items-center justify-between gap-3 text-xs">
          <div className="flex items-center space-x-3">
            <span className="font-medium text-zinc-100 text-[13px]">
              Verified System Audit (Real Frozen Calls Only)
            </span>
            <span className="px-2.5 py-0.5 rounded-full bg-white/[0.06] text-[#94A3B8] font-mono text-[11px]">
              {summary?.activeModelVersion || "v1.0"} active
            </span>
          </div>

          <div className="flex items-center space-x-2">
            <button
              onClick={handleGradePending}
              disabled={grading || loading}
              className="px-3.5 py-1.5 rounded-lg bg-[#202329] hover:bg-[#272A33] text-zinc-100 text-xs font-medium transition-colors flex items-center space-x-1.5 disabled:opacity-50"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${grading ? "animate-spin" : ""}`} />
              <span>Check &amp; Grade Pending</span>
            </button>
          </div>
        </div>

        {errorMsg && (
          <div className="px-4 py-3 rounded-xl bg-rose-500/10 text-rose-200 text-xs">
            {errorMsg}
          </div>
        )}

        {/* 1. 4-STAT AUDIT SUMMARY (100% Real Data) */}
        {summary && (
          <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
            <div className="p-5 rounded-xl bg-[#191B20] space-y-1.5">
              <span className="text-[#94A3B8] text-xs font-medium block">
                Directional Hit Rate
              </span>
              <div
                className={`text-2xl font-mono font-bold tabular-nums ${
                  dirCount === 0
                    ? "text-[#94A3B8]"
                    : summary.overallBiasAccuracy >= 60
                    ? "text-[#34D399]"
                    : "text-zinc-100"
                }`}
              >
                {dirCount > 0 ? `${summary.overallBiasAccuracy.toFixed(1)}%` : "—"}
              </div>
              <span className="text-xs text-[#94A3B8]">
                {dirCount > 0
                  ? `${dirCorrect} of ${dirCount} directional calls right`
                  : "No directional calls graded yet"}
              </span>
            </div>

            <div className="p-5 rounded-xl bg-[#191B20] space-y-1.5">
              <span className="text-[#94A3B8] text-xs font-medium block">
                Chop / Stand-Aside Accuracy
              </span>
              <div className="text-2xl font-mono font-bold tabular-nums text-zinc-100">
                {cautionCount > 0
                  ? `${((cautionCorrect / cautionCount) * 100).toFixed(1)}%`
                  : "—"}
              </div>
              <span className="text-xs text-[#94A3B8]">
                {cautionCount > 0
                  ? `${cautionCorrect} of ${cautionCount} caution days avoided chop`
                  : "No caution/stand-aside days yet"}
              </span>
            </div>

            <div className="p-5 rounded-xl bg-[#191B20] space-y-1.5">
              <span className="text-[#94A3B8] text-xs font-medium block">
                Bounce Area Tap Rate
              </span>
              <div className="text-2xl font-mono font-bold tabular-nums text-zinc-100">
                {summary.gradedSessions > 0 ? `${summary.retraceTapRate.toFixed(1)}%` : "—"}
              </div>
              <span className="text-xs text-[#94A3B8]">
                Tapped VWAP / ON Mid / PDC / HTF
              </span>
            </div>

            <div className="p-5 rounded-xl bg-[#191B20] space-y-1.5">
              <span className="text-[#94A3B8] text-xs font-medium block">
                Target Area Hit Rate
              </span>
              <div className="text-2xl font-mono font-bold tabular-nums text-zinc-100">
                {summary.gradedSessions > 0 ? `${summary.liquidityDrawRate.toFixed(1)}%` : "—"}
              </div>
              <span className="text-xs text-[#94A3B8]">
                Reached ONH/ONL or PDH/PDL target
              </span>
            </div>
          </div>
        )}

        {/* Honest Sample Gate Indicator */}
        {summary && (
          <div className="px-5 py-3.5 rounded-xl bg-[#191B20] flex flex-wrap items-center justify-between gap-2 text-xs">
            <div className="flex items-center space-x-2.5">
              {summary.sampleSizeGate.isCalibrated ? (
                <ShieldCheck className="w-4 h-4 text-[#34D399] shrink-0" />
              ) : (
                <AlertTriangle className="w-4 h-4 text-amber-300 shrink-0" />
              )}
              <span className="text-zinc-300">
                {summary.sampleSizeGate.isCalibrated
                  ? `Calibrated (${summary.sampleSizeGate.current} real graded sessions). Signal weights adjust automatically using Bayesian shrinkage.`
                  : `Collecting real live data (${summary.sampleSizeGate.current} of ${summary.sampleSizeGate.required} real sessions graded). Model weights stay locked at 1.0x until 30 real sessions are recorded.`}
              </span>
            </div>
            <span className="text-[#94A3B8] font-mono tabular-nums">
              {summary.sampleSizeGate.current}/{summary.sampleSizeGate.required}
            </span>
          </div>
        )}

        {/* Proposed Calibration Update (only appears once N >= 30 real sessions exist) */}
        {summary?.proposedUpdate && (
          <div className="p-5 rounded-xl bg-emerald-500/10 flex flex-wrap items-center justify-between gap-3 text-xs">
            <div className="space-y-1">
              <div className="font-semibold text-[#34D399] flex items-center space-x-1.5">
                <Sliders className="w-3.5 h-3.5" />
                <span>
                  Calibrated Weights Ready (<span className="font-mono">{summary.proposedUpdate.fromVersion} → {summary.proposedUpdate.toVersion}</span>)
                </span>
              </div>
              <p className="text-zinc-300">{summary.proposedUpdate.summary}</p>
            </div>
            <button
              onClick={() => handleApplyProposedWeights(summary.proposedUpdate!)}
              disabled={applying}
              className="px-3.5 py-1.5 rounded-lg bg-[#34D399] hover:bg-emerald-300 text-[#111215] font-semibold transition-colors disabled:opacity-50"
            >
              {applying ? "Applying..." : "Apply Weights"}
            </button>
          </div>
        )}

        {/* 2. QUANT SIGNAL ATTRIBUTION TABLE */}
        {summary && summary.factorAttributions && summary.factorAttributions.length > 0 && (
          <div className="rounded-xl bg-[#191B20] overflow-hidden">
            <div className="px-5 py-3.5 border-b border-white/[0.06] flex items-center justify-between text-xs">
              <span className="font-medium text-[#94A3B8] text-[13px]">
                Quant Signal Track Record
              </span>
              <span className="text-[#94A3B8] text-xs">
                Which quant factors are actually predicting moves
              </span>
            </div>

            <div className="overflow-x-auto p-1.5">
              <table className="w-full text-left text-xs">
                <thead className="text-[#94A3B8] text-xs font-medium border-b border-white/[0.06]">
                  <tr>
                    <th className="py-2.5 px-4 font-medium">Quant Signal</th>
                    <th className="py-2.5 px-3 text-right font-medium">Win Rate</th>
                    <th className="py-2.5 px-3 text-right font-medium">Sessions Active</th>
                    <th className="py-2.5 px-3 text-right font-medium">Model Weight</th>
                    <th className="py-2.5 px-4 font-medium">Status</th>
                  </tr>
                </thead>
                <tbody className="tabular-nums">
                  {summary.factorAttributions.map((f, idx) => (
                    <tr key={idx} className="hover:bg-[#202329] transition-colors">
                      <td className="py-3 px-4 text-zinc-200 font-medium rounded-l-lg">
                        {f.factorName}
                      </td>
                      <td className="py-3 px-3 text-right text-zinc-100 font-mono font-semibold">
                        {f.totalOccurrences > 0 ? `${f.winRate.toFixed(1)}%` : "—"}
                      </td>
                      <td className="py-3 px-3 text-right text-[#94A3B8] font-mono">
                        {f.totalOccurrences}
                      </td>
                      <td className="py-3 px-3 text-right text-zinc-200 font-mono font-semibold">
                        {f.currentWeight.toFixed(2)}x
                      </td>
                      <td className="py-3 px-4 text-xs rounded-r-lg">
                        <span
                          className={`px-2.5 py-0.5 rounded-full text-[11px] font-medium ${
                            f.status === "EDGE_ENHANCER"
                              ? "bg-emerald-500/10 text-[#34D399]"
                              : f.status === "NOISE_DETRACTOR"
                              ? "bg-rose-500/10 text-[#FB7185]"
                              : "bg-white/[0.06] text-[#94A3B8]"
                          }`}
                        >
                          {f.status.replace(/_/g, " ").toLowerCase().replace(/\b\w/g, (c) => c.toUpperCase())}
                        </span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}

        {/* 3. FROZEN PRE-MARKET PREDICTIONS VS ACTUAL OUTCOMES */}
        <div className="rounded-xl bg-[#191B20] overflow-hidden">
          <div className="px-5 py-3.5 border-b border-white/[0.06] flex flex-wrap items-center justify-between gap-2 text-xs">
            <span className="font-medium text-[#94A3B8] text-[13px]">
              Frozen Pre-Market Calls vs Actual <span className="font-mono">09:30–10:00 ET</span> Market
            </span>

            <div className="flex items-center bg-[#14161B] rounded-lg p-0.5 text-xs">
              {(["ALL", "CORRECT", "FAILED", "RETRACE_HIT", "STOP_HUNT"] as const).map((filter) => (
                <button
                  key={filter}
                  onClick={() => setSelectedFilter(filter)}
                  className={`px-2.5 py-1 rounded-md font-medium transition-colors ${
                    selectedFilter === filter
                      ? "bg-[#272A33] text-zinc-100"
                      : "text-[#94A3B8] hover:text-zinc-200"
                  }`}
                >
                  {filter.replace("_", " ").toLowerCase().replace(/\b\w/g, (c) => c.toUpperCase())}
                </button>
              ))}
            </div>
          </div>

          <div className="overflow-x-auto p-1.5">
            <table className="w-full text-left text-xs">
              <thead className="text-[#94A3B8] text-xs font-medium border-b border-white/[0.06]">
                <tr>
                  <th className="py-2.5 px-4 font-medium">Date</th>
                  <th className="py-2.5 px-3 font-medium">Frozen Bias Call</th>
                  <th className="py-2.5 px-3 font-medium">Outcome</th>
                  <th className="py-2.5 px-3 text-right font-medium">09:30–10:00 Range</th>
                  <th className="py-2.5 px-3 font-medium">Bounce Areas Tapped</th>
                  <th className="py-2.5 px-4 text-right font-medium">Score</th>
                </tr>
              </thead>
              <tbody className="tabular-nums">
                {loading ? (
                  <tr>
                    <td colSpan={6} className="py-10 text-center text-[#94A3B8]">
                      Loading verified audit records...
                    </td>
                  </tr>
                ) : filteredHistory.length === 0 ? (
                  <tr>
                    <td colSpan={6} className="py-10 text-center text-[#94A3B8]">
                      No real sessions recorded yet. Pre-market predictions freeze automatically between 09:15 and 10:00 ET and grade after 10:20 ET.
                    </td>
                  </tr>
                ) : (
                  filteredHistory.map((item) => {
                    const date = item.prediction.targetTradeDate;
                    const grade = item.grade;
                    const isExpanded = expandedDate === date;

                    return (
                      <React.Fragment key={date}>
                        <tr
                          onClick={() => setExpandedDate(isExpanded ? null : date)}
                          className={`hover:bg-[#202329] transition-colors cursor-pointer ${
                            isExpanded ? "bg-[#202329]" : ""
                          }`}
                        >
                          <td className="py-3.5 px-4 text-zinc-200 font-mono font-medium rounded-l-lg">{date}</td>
                          <td className="py-3.5 px-3">
                            <span className="text-zinc-200 font-medium">
                              {item.prediction.biasVerdict}
                            </span>
                          </td>
                          <td className="py-3.5 px-3">
                            {grade ? (
                              <span
                                className={`px-2.5 py-0.5 rounded-full text-[11px] font-medium ${
                                  grade.biasCorrect
                                    ? "bg-emerald-500/10 text-[#34D399]"
                                    : "bg-rose-500/10 text-[#FB7185]"
                                }`}
                              >
                                {grade.biasCorrect ? "Verified Right" : "Missed"}
                                {grade.tripleBarrierOutcome && grade.tripleBarrierOutcome !== "NO_FILL"
                                  ? ` · ${grade.tripleBarrierOutcome}`
                                  : ""}
                              </span>
                            ) : (
                              <span className="px-2.5 py-0.5 rounded-full bg-amber-500/10 text-amber-300 text-[11px] font-medium">Pending 10:20 ET</span>
                            )}
                          </td>
                          <td className="py-3.5 px-3 text-right font-mono text-zinc-300">
                            {grade ? (
                              <span>
                                {grade.windowLow.toFixed(1)} – {grade.windowHigh.toFixed(1)}
                              </span>
                            ) : (
                              "--"
                            )}
                          </td>
                          <td className="py-3.5 px-3 text-[#94A3B8] text-xs">
                            {grade && grade.retraceTapped.length > 0
                              ? grade.retraceTapped.join(", ")
                              : "None tapped"}
                          </td>
                          <td className="py-3.5 px-4 text-right font-mono font-semibold text-zinc-100 rounded-r-lg">
                            {grade ? `${grade.compositeScore}/100` : "--"}
                          </td>
                        </tr>

                        {isExpanded && (
                          <tr>
                            <td colSpan={6} className="p-3">
                              <div className="p-4 rounded-xl bg-[#14161B] space-y-3 text-xs">
                                <span className="text-[#94A3B8] text-xs font-medium block">
                                  Frozen Snapshot vs Actual <span className="font-mono">09:30–10:00 ET</span> Window
                                </span>
                                <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-zinc-200">
                                  <div className="p-3 rounded-xl bg-[#191B20]">
                                    <span className="text-xs text-[#94A3B8] block mb-0.5">Frozen Spot / Time</span>
                                    <span className="font-mono font-semibold">
                                      {item.prediction.spotAtFreeze.toFixed(2)}
                                    </span>
                                  </div>
                                  <div className="p-3 rounded-xl bg-[#191B20]">
                                    <span className="text-xs text-[#94A3B8] block mb-0.5">Frozen Bounce Levels</span>
                                    <span className="font-mono">
                                      VWAP {item.prediction.primaryRetraceLevels.vwap.toFixed(1)} / PDC{" "}
                                      {item.prediction.primaryRetraceLevels.pdc.toFixed(1)}
                                    </span>
                                  </div>
                                  <div className="p-3 rounded-xl bg-[#191B20]">
                                    <span className="text-xs text-[#94A3B8] block mb-0.5">Actual 09:30 → 10:00</span>
                                    <span className="font-mono">
                                      {grade
                                        ? `${grade.openPrice930.toFixed(1)} → ${grade.windowClose1000.toFixed(1)}`
                                        : "Pending"}
                                    </span>
                                  </div>
                                  <div className="p-3 rounded-xl bg-[#191B20]">
                                    <span className="text-xs text-[#94A3B8] block mb-0.5">Brier Score</span>
                                    <span className="font-mono font-semibold">{grade?.brierScore?.toFixed(3) ?? "--"}</span>
                                  </div>
                                </div>
                              </div>
                            </td>
                          </tr>
                        )}
                      </React.Fragment>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
        </div>
      </main>
    </div>
  );
}
