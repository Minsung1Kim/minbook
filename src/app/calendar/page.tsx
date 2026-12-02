"use client";

import React, { useState, useEffect, useMemo } from "react";
import { Header } from "@/components/Header";
import { useTimezone } from "@/context/TimezoneContext";
import { EconomicEvent } from "@/types/market";
import { isEventPassed } from "@/components/EconomicNewsCard";
import {
  Calendar,
  Clock,
  AlertTriangle,
  RefreshCw,
  ChevronDown,
  ChevronUp,
  Info,
  ExternalLink,
  ShieldAlert,
  Zap,
  CheckCircle2
} from "lucide-react";

export default function CalendarPage() {
  const { timezone, convertETTime, timezoneCode } = useTimezone();
  const [events, setEvents] = useState<EconomicEvent[]>([]);
  const [loading, setLoading] = useState<boolean>(true);
  const [refreshing, setRefreshing] = useState<boolean>(false);
  const [timeFilter, setTimeFilter] = useState<"ALL" | "TODAY" | "UPCOMING">("ALL");
  const [impactFilter, setImpactFilter] = useState<"ALL" | "RED_ONLY" | "RED_ORANGE">("RED_ORANGE");
  const [expandedEventId, setExpandedEventId] = useState<string | null>(null);
  const [expandedPassedDays, setExpandedPassedDays] = useState<Record<string, boolean>>({});
  const [lastUpdated, setLastUpdated] = useState<string>("");

  const todayStr = useMemo(() => {
    return new Date().toLocaleDateString("en-CA", { timeZone: "America/New_York" });
  }, []);

  const fetchCalendar = async (isManual = false) => {
    if (isManual) setRefreshing(true);
    try {
      const res = await fetch("/api/calendar");
      const json = await res.json();
      if (json.success && json.data?.events) {
        setEvents(json.data.events);
        setLastUpdated(
          new Date().toLocaleTimeString("en-US", {
            timeZone: timezone,
            hour: "2-digit",
            minute: "2-digit",
            second: "2-digit"
          })
        );
      }
    } catch (e) {
      console.error("Failed to fetch economic calendar:", e);
    } finally {
      setLoading(false);
      if (isManual) setRefreshing(false);
    }
  };

  useEffect(() => {
    fetchCalendar();
    const interval = setInterval(() => fetchCalendar(), 60000); // 1-minute auto poll
    return () => clearInterval(interval);
  }, []);

  // Filtered Events
  const filteredEvents = useMemo(() => {
    return events.filter((e) => {
      // Impact Filter
      if (impactFilter === "RED_ONLY" && e.folderColor !== "RED") return false;
      if (impactFilter === "RED_ORANGE" && e.folderColor !== "RED" && e.folderColor !== "ORANGE") return false;

      // Time Filter
      const passed = isEventPassed(e.date, e.timeET, !!e.actual);
      if (timeFilter === "TODAY" && e.date !== todayStr) return false;
      if (timeFilter === "UPCOMING" && passed) return false;

      return true;
    });
  }, [events, impactFilter, timeFilter, todayStr]);

  // Group events by date
  const groupedEvents = useMemo(() => {
    const map = new Map<string, EconomicEvent[]>();
    filteredEvents.forEach((ev) => {
      const d = ev.date || "Unknown";
      if (!map.has(d)) map.set(d, []);
      map.get(d)!.push(ev);
    });
    return Array.from(map.entries()).sort(([a], [b]) => a.localeCompare(b));
  }, [filteredEvents]);

  // Next upcoming high/medium impact event
  const nextEvent = useMemo(() => {
    const upcoming = events.filter((e) => {
      if (e.country !== "USD") return false;
      if (e.folderColor !== "RED" && e.folderColor !== "ORANGE") return false;
      return !isEventPassed(e.date, e.timeET, !!e.actual);
    });
    return upcoming.length > 0 ? upcoming[0] : null;
  }, [events]);

  // Remaining high/medium-impact catalysts today
  const openAlerts = useMemo(() => {
    return events.filter(
      (e) =>
        e.country === "USD" &&
        (e.folderColor === "RED" || e.folderColor === "ORANGE") &&
        (e.date === todayStr || !e.date) &&
        !isEventPassed(e.date, e.timeET, !!e.actual)
    );
  }, [events, todayStr]);

  const formatDateHeader = (dateStr: string) => {
    if (dateStr === todayStr) {
      const dt = new Date(`${dateStr}T12:00:00Z`);
      const formatted = dt.toLocaleDateString("en-US", {
        weekday: "long",
        month: "short",
        day: "numeric",
        year: "numeric"
      });
      return `TODAY — ${formatted.toUpperCase()}`;
    }
    try {
      const dt = new Date(`${dateStr}T12:00:00Z`);
      return dt.toLocaleDateString("en-US", {
        weekday: "long",
        month: "short",
        day: "numeric",
        year: "numeric"
      }).toUpperCase();
    } catch {
      return dateStr;
    }
  };

  return (
    <div className="min-h-screen bg-[#111215] text-zinc-100 flex flex-col font-sans">
      <Header selectedInstrument="NQ" onSelectInstrument={() => {}} />

      <main className="flex-1 max-w-[1640px] w-full mx-auto px-4 sm:px-6 py-5 space-y-5">
        {/* Top Macro Telemetry Bar */}
        <div className="p-5 rounded-xl bg-[#191B20] space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="space-y-1">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-semibold text-base text-zinc-100 tracking-tight">
                  News Calendar
                </span>
                <span className="text-[11px] font-medium px-2.5 py-0.5 rounded-full bg-white/[0.06] text-zinc-300">
                  Forex Factory Engine
                </span>
                <span className="text-[11px] font-medium px-2.5 py-0.5 rounded-full bg-emerald-500/10 text-[#34D399]">
                  {timezoneCode} Synchronized
                </span>
              </div>
              <p className="text-xs text-[#94A3B8] max-w-2xl">
                High-impact US macroeconomic catalysts filtered and localized for NQ/MNQ futures day traders.
              </p>
            </div>

            <div className="flex items-center space-x-2">
              <button
                onClick={() => fetchCalendar(true)}
                disabled={refreshing}
                className="px-3.5 py-1.5 rounded-lg bg-[#202329] hover:bg-[#272A33] text-zinc-100 text-xs font-medium flex items-center space-x-1.5 transition-colors disabled:opacity-50"
                title="Refresh calendar data"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${refreshing ? "animate-spin text-zinc-300" : ""}`} />
                <span>{refreshing ? "Refreshing..." : "Refresh"}</span>
              </button>
            </div>
          </div>

          {/* Alert & Next Milestone Strip */}
          <div className="grid grid-cols-1 md:grid-cols-3 gap-4 pt-1">
            {/* 1. Next Release */}
            <div className="p-4 rounded-xl bg-[#14161B] flex items-center justify-between gap-3 text-xs">
              <div className="space-y-1 min-w-0">
                <span className="text-[#94A3B8] text-xs font-medium flex items-center space-x-1.5">
                  <Clock className="w-3.5 h-3.5 text-[#94A3B8]" />
                  <span>Next Catalyst</span>
                </span>
                {nextEvent ? (
                  <div className="truncate text-zinc-100 font-semibold text-xs">
                    {nextEvent.event}
                  </div>
                ) : (
                  <div className="text-[#94A3B8] text-xs">All scheduled releases completed</div>
                )}
              </div>
              {nextEvent && (
                <div className="text-right shrink-0">
                  <span
                    className={`px-2.5 py-0.5 rounded-full text-[11px] font-mono font-medium ${
                      nextEvent.folderColor === "RED"
                        ? "bg-rose-500/10 text-[#FB7185]"
                        : "bg-amber-500/10 text-amber-300"
                    }`}
                  >
                    {convertETTime(nextEvent.timeET)} {timezoneCode}
                  </span>
                </div>
              )}
            </div>

            {/* 2. Remaining Session News Risk */}
            <div className="p-4 rounded-xl bg-[#14161B] flex items-center justify-between gap-3 text-xs">
              <div className="space-y-1 min-w-0">
                <span className="text-[#94A3B8] text-xs font-medium flex items-center space-x-1.5">
                  <ShieldAlert className="w-3.5 h-3.5 text-amber-300" />
                  <span>Today&apos;s Remaining Risk</span>
                </span>
                <div className="truncate text-xs">
                  {openAlerts.length > 0 ? (
                    <span className="text-amber-300 font-semibold">
                      {openAlerts.length} release(s) still ahead today
                    </span>
                  ) : (
                    <span className="text-[#34D399] font-medium flex items-center space-x-1">
                      <CheckCircle2 className="w-3 h-3 text-[#34D399]" />
                      <span>Remaining session clear</span>
                    </span>
                  )}
                </div>
              </div>
              {openAlerts.length > 0 && (
                <span className="px-2.5 py-0.5 rounded-full text-[11px] font-medium bg-amber-500/10 text-amber-300 shrink-0">
                  Watch Clock
                </span>
              )}
            </div>

            {/* 3. Feed Status */}
            <div className="p-4 rounded-xl bg-[#14161B] flex items-center justify-between gap-3 text-xs">
              <div className="space-y-1">
                <span className="text-[#94A3B8] text-xs font-medium block">Feed Verification</span>
                <div className="text-zinc-200 font-medium text-xs">Forex Factory Live Feed</div>
              </div>
              <div className="text-right">
                <span className="text-[11px] font-mono text-[#94A3B8]">
                  {lastUpdated ? `Sync ${lastUpdated}` : "Connecting..."}
                </span>
              </div>
            </div>
          </div>
        </div>

        {/* Filter Controls Bar */}
        <div className="px-4 py-3 rounded-xl bg-[#191B20] flex flex-wrap items-center justify-between gap-3 text-xs">
          <div className="flex flex-wrap items-center gap-2 sm:gap-3">
            {/* Time Filter */}
            <div className="flex items-center bg-[#14161B] rounded-lg p-0.5 text-xs">
              <button
                onClick={() => setTimeFilter("TODAY")}
                className={`px-2.5 py-1 rounded-md font-medium transition-colors ${
                  timeFilter === "TODAY"
                    ? "bg-[#272A33] text-zinc-100"
                    : "text-[#94A3B8] hover:text-zinc-200"
                }`}
              >
                Today Only
              </button>
              <button
                onClick={() => setTimeFilter("UPCOMING")}
                className={`px-2.5 py-1 rounded-md font-medium transition-colors ${
                  timeFilter === "UPCOMING"
                    ? "bg-[#272A33] text-zinc-100"
                    : "text-[#94A3B8] hover:text-zinc-200"
                }`}
              >
                Upcoming
              </button>
              <button
                onClick={() => setTimeFilter("ALL")}
                className={`px-2.5 py-1 rounded-md font-medium transition-colors ${
                  timeFilter === "ALL"
                    ? "bg-[#272A33] text-zinc-100"
                    : "text-[#94A3B8] hover:text-zinc-200"
                }`}
              >
                This Week
              </button>
            </div>

            {/* Impact Filter */}
            <div className="flex items-center bg-[#14161B] rounded-lg p-0.5 text-xs">
              <button
                onClick={() => setImpactFilter("RED_ORANGE")}
                className={`px-2.5 py-1 rounded-md font-medium transition-colors ${
                  impactFilter === "RED_ORANGE"
                    ? "bg-[#272A33] text-zinc-100"
                    : "text-[#94A3B8] hover:text-zinc-200"
                }`}
              >
                High &amp; Med
              </button>
              <button
                onClick={() => setImpactFilter("RED_ONLY")}
                className={`px-2.5 py-1 rounded-md font-medium transition-colors flex items-center space-x-1.5 ${
                  impactFilter === "RED_ONLY"
                    ? "bg-[#272A33] text-[#FB7185]"
                    : "text-[#94A3B8] hover:text-zinc-200"
                }`}
              >
                <span className="w-1.5 h-1.5 rounded-full bg-[#FB7185]" />
                <span>Red Only</span>
              </button>
              <button
                onClick={() => setImpactFilter("ALL")}
                className={`px-2.5 py-1 rounded-md font-medium transition-colors ${
                  impactFilter === "ALL"
                    ? "bg-[#272A33] text-zinc-100"
                    : "text-[#94A3B8] hover:text-zinc-200"
                }`}
              >
                All
              </button>
            </div>
          </div>

          <div className="text-xs text-[#94A3B8]">
            Showing <span className="font-mono tabular-nums">{filteredEvents.length}</span> events · Timezone:{" "}
            <strong className="text-zinc-200 font-mono">{timezoneCode}</strong>
          </div>
        </div>

        {/* Schedule Table Grouped By Day */}
        {loading ? (
          <div className="py-20 text-center space-y-2 text-[#94A3B8] text-xs">
            <RefreshCw className="w-5 h-5 animate-spin mx-auto text-[#94A3B8]" />
            <p>Loading Forex Factory economic releases...</p>
          </div>
        ) : groupedEvents.length === 0 ? (
          <div className="py-16 text-center rounded-xl bg-[#191B20] text-[#94A3B8] text-xs space-y-1">
            <p className="font-medium text-zinc-200">No economic events match the active filters.</p>
            <p>Try switching to &quot;This Week&quot; or selecting &quot;All&quot;.</p>
          </div>
        ) : (
          <div className="space-y-4">
            {groupedEvents.map(([dateKey, dayEvents]) => {
              const isDayPassed =
                dateKey < todayStr ||
                dayEvents.every((ev) => isEventPassed(ev.date, ev.timeET, !!ev.actual));
              const isDayExpanded = !isDayPassed || Boolean(expandedPassedDays[dateKey]);

              return (
                <div
                  key={dateKey}
                  className={`rounded-xl overflow-hidden transition-colors ${
                    isDayPassed
                      ? "bg-[#191B20]/60"
                      : "bg-[#191B20]"
                  }`}
                >
                  {/* Date Header Strip (Clickable to toggle passed days) */}
                  <div
                    onClick={() => {
                      if (isDayPassed) {
                        setExpandedPassedDays((prev) => ({
                          ...prev,
                          [dateKey]: !prev[dateKey]
                        }));
                      }
                    }}
                    className={`px-5 py-3 flex items-center justify-between text-xs ${
                      isDayExpanded ? "border-b border-white/[0.06]" : ""
                    } ${isDayPassed ? "cursor-pointer hover:bg-[#202329]" : ""}`}
                  >
                    <div className="flex items-center space-x-2">
                      {isDayPassed && (
                        <span className="px-2 py-0.5 rounded-full bg-white/[0.06] text-[#94A3B8] text-[11px] font-medium">
                          Passed
                        </span>
                      )}
                      <span
                        className={`font-semibold text-[13px] ${
                          isDayPassed ? "text-[#94A3B8]" : "text-zinc-100"
                        }`}
                      >
                        {formatDateHeader(dateKey)}
                      </span>
                    </div>
                    <div className="flex items-center space-x-2 text-xs text-[#94A3B8]">
                      <span>
                        <span className="font-mono tabular-nums">{dayEvents.length}</span> {dayEvents.length === 1 ? "release" : "releases"}
                      </span>
                      {isDayPassed && (
                        <span className="flex items-center space-x-1 text-[#94A3B8]">
                          <span>{isDayExpanded ? "Hide" : "Show"}</span>
                          {isDayExpanded ? (
                            <ChevronUp className="w-3.5 h-3.5" />
                          ) : (
                            <ChevronDown className="w-3.5 h-3.5" />
                          )}
                        </span>
                      )}
                    </div>
                  </div>

                  {/* Events Table (hidden when passed day is minimized) */}
                  {isDayExpanded && (
                    <div className="overflow-x-auto p-1.5">
                      <table className="w-full text-left text-xs">
                        <thead className="text-[#94A3B8] text-xs font-medium border-b border-white/[0.06]">
                          <tr>
                            <th className="py-2.5 px-3 w-24 sm:w-28 font-medium">Time ({timezoneCode})</th>
                            <th className="py-2.5 px-2.5 w-16 sm:w-24 font-medium">Impact</th>
                            <th className="hidden sm:table-cell py-2.5 px-2 w-16 font-medium">Cur</th>
                            <th className="py-2.5 px-3 font-medium">News Event</th>
                            <th className="py-2.5 px-3 text-right w-16 sm:w-24 font-medium">Actual</th>
                            <th className="hidden md:table-cell py-2.5 px-3 text-right w-24 font-medium">Forecast</th>
                            <th className="hidden md:table-cell py-2.5 px-3 text-right w-24 font-medium">Previous</th>
                            <th className="py-2.5 px-2 text-center w-8 sm:w-10"></th>
                          </tr>
                        </thead>
                        <tbody className="tabular-nums">
                          {dayEvents.map((ev) => {
                            const passed = isEventPassed(ev.date, ev.timeET, !!ev.actual);
                            const isExpanded = expandedEventId === ev.id;
                            const isRed = ev.folderColor === "RED";
                            const isOrange = ev.folderColor === "ORANGE";
                            const localTime = convertETTime(ev.timeET);

                            return (
                              <React.Fragment key={ev.id}>
                                <tr
                                  onClick={() =>
                                    setExpandedEventId(isExpanded ? null : ev.id)
                                  }
                                  className={`hover:bg-[#202329] transition-colors cursor-pointer group ${
                                    passed ? "opacity-50" : ""
                                  } ${ev.isNearOpenWindow && !passed ? "bg-amber-500/[0.04]" : ""}`}
                                >
                                  <td className="py-3 px-3 whitespace-nowrap font-mono rounded-l-lg">
                                    <span
                                      className={`font-medium ${
                                        passed
                                          ? "text-[#94A3B8] line-through"
                                          : ev.isNearOpenWindow
                                          ? "text-amber-300 font-semibold"
                                          : "text-zinc-200"
                                      }`}
                                    >
                                      {localTime}
                                    </span>
                                  </td>

                                  <td className="py-3 px-2.5 whitespace-nowrap">
                                    <span
                                      className={`inline-flex items-center px-2.5 py-0.5 rounded-full text-[11px] font-medium ${
                                        isRed
                                          ? "bg-rose-500/10 text-[#FB7185]"
                                          : isOrange
                                          ? "bg-amber-500/10 text-amber-300"
                                          : "bg-white/[0.06] text-[#94A3B8]"
                                      }`}
                                    >
                                      {isRed ? "High" : isOrange ? "Med" : "Low"}
                                    </span>
                                  </td>

                                  <td className="hidden sm:table-cell py-3 px-2 text-[#94A3B8] font-mono font-medium">
                                    {ev.country}
                                  </td>

                                  <td className="py-3 px-3">
                                    <div className="flex flex-wrap items-center gap-2">
                                      <span
                                        className={`font-medium ${
                                          passed ? "text-[#94A3B8]" : "text-zinc-100"
                                        }`}
                                      >
                                        {ev.event}
                                      </span>
                                      {ev.isNearOpenWindow && (
                                        <span className="hidden sm:inline text-[11px] font-medium px-2 py-0.5 rounded-full bg-amber-500/10 text-amber-300">
                                          Open Window
                                        </span>
                                      )}
                                    </div>
                                  </td>

                                  <td className="py-3 px-3 text-right font-mono">
                                    {ev.actual ? (
                                      <span className="font-semibold text-zinc-100">
                                        {ev.actual}
                                      </span>
                                    ) : (
                                      <span className="text-zinc-600">—</span>
                                    )}
                                  </td>

                                  <td className="hidden md:table-cell py-3 px-3 text-right font-mono text-zinc-300">
                                    {ev.forecast || "—"}
                                  </td>

                                  <td className="hidden md:table-cell py-3 px-3 text-right font-mono text-[#94A3B8]">
                                    {ev.previous || "—"}
                                  </td>

                                  <td className="py-3 px-2.5 text-center text-[#94A3B8] group-hover:text-zinc-200 rounded-r-lg">
                                    {isExpanded ? (
                                      <ChevronUp className="w-3.5 h-3.5 mx-auto" />
                                    ) : (
                                      <ChevronDown className="w-3.5 h-3.5 mx-auto" />
                                    )}
                                  </td>
                                </tr>

                                {isExpanded && (
                                  <tr>
                                    <td colSpan={8} className="p-3">
                                      <div className="p-4 rounded-xl bg-[#14161B] space-y-2 text-xs">
                                        <div className="flex items-center space-x-1.5 text-zinc-200 font-medium text-xs">
                                          <Zap className="w-3.5 h-3.5 text-amber-300" />
                                          <span>
                                            Futures Market Impact &amp; Mechanics
                                          </span>
                                        </div>
                                        <div className="md:hidden grid grid-cols-3 gap-2 pb-2 mb-2 border-b border-white/[0.06] text-xs">
                                          <div>
                                            <span className="text-[#94A3B8] block text-[11px]">Cur</span>
                                            <span className="text-zinc-200 font-mono">{ev.country}</span>
                                          </div>
                                          <div>
                                            <span className="text-[#94A3B8] block text-[11px]">Forecast</span>
                                            <span className="text-zinc-200 font-mono">{ev.forecast || "—"}</span>
                                          </div>
                                          <div>
                                            <span className="text-[#94A3B8] block text-[11px]">Previous</span>
                                            <span className="text-[#94A3B8] font-mono">{ev.previous || "—"}</span>
                                          </div>
                                        </div>
                                        <p className="text-zinc-300 leading-relaxed text-xs">
                                          {ev.marketImpact || ev.notes || "High-impact catalyst. Expect algorithmic spread widening and stop-run probes around release time."}
                                        </p>
                                      </div>
                                    </td>
                                  </tr>
                                )}
                              </React.Fragment>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </main>
    </div>
  );
}
