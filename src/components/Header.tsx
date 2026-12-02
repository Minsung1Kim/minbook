"use client";

import React, { useState, useEffect, useRef } from "react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import {
  RefreshCw,
  Activity,
  BookOpen,
  Target,
  Clock,
  LogIn,
  LogOut,
  MessageSquare,
  ChevronDown,
  Settings,
  User,
} from "lucide-react";
import { DataStatus } from "@/types/market";
import { UserProfile } from "@/types/app";
import { getCMESessionInfo, CMESessionInfo } from "@/lib/market/sessionClock";
import { useTimezone } from "@/context/TimezoneContext";
import { SupportedTimezone } from "@/lib/market/timezone";
import { createClient } from "@/lib/supabase/client";

interface HeaderProps {
  lastUpdated?: string;
  secondsAgo?: number;
  autoRefreshCountdown?: number;
  isAutoRefreshOn?: boolean;
  onToggleAutoRefresh?: () => void;
  dataStatus?: DataStatus;
  providerName?: string;
  isRefreshing?: boolean;
  onRefresh?: () => void;
  selectedInstrument: "NQ" | "MNQ";
  onSelectInstrument: (inst: "NQ" | "MNQ") => void;
  currentProfile?: UserProfile | null;
  profiles?: UserProfile[];
  onSelectProfile?: (profileId: string) => void;
}

export function Header({
  lastUpdated,
  secondsAgo = 0,
  autoRefreshCountdown = 10,
  isAutoRefreshOn = true,
  onToggleAutoRefresh,
  dataStatus = "LIVE",
  providerName = "Yahoo Finance",
  isRefreshing = false,
  onRefresh,
  selectedInstrument,
  onSelectInstrument,
  currentProfile,
  profiles = [],
  onSelectProfile,
}: HeaderProps) {
  const pathname = usePathname();
  const router = useRouter();
  const { timezone, setTimezone, timezoneCode, config } = useTimezone();
  const [currentTime, setCurrentTime] = useState<string>("");
  const [sessionInfo, setSessionInfo] = useState<CMESessionInfo | null>(null);
  const [currentUser, setCurrentUser] = useState<{ email?: string } | null>(null);
  const [profileMenuOpen, setProfileMenuOpen] = useState(false);
  const profileMenuRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const handlePointerDown = (e: MouseEvent) => {
      if (profileMenuRef.current && !profileMenuRef.current.contains(e.target as Node)) {
        setProfileMenuOpen(false);
      }
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setProfileMenuOpen(false);
    };
    document.addEventListener("mousedown", handlePointerDown);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("mousedown", handlePointerDown);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, []);

  const handleSignOut = async () => {
    const supabase = createClient();
    if (supabase) {
      await supabase.auth.signOut();
    }
    try {
      await fetch("/auth/signout", { method: "POST" });
    } catch {}
    router.push("/login");
    router.refresh();
  };

  useEffect(() => {
    const supabase = createClient();
    if (!supabase) return;

    supabase.auth.getUser().then(({ data }) => {
      setCurrentUser(data.user);
    });

    const { data: authListener } = supabase.auth.onAuthStateChange((_event, session) => {
      setCurrentUser(session?.user || null);
    });

    return () => {
      authListener?.subscription.unsubscribe();
    };
  }, []);

  useEffect(() => {
    function updateClock() {
      const now = new Date();
      const timeStr = now.toLocaleTimeString("en-US", {
        timeZone: timezone,
        hour12: true,
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
      });
      setCurrentTime(timeStr);
      setSessionInfo(getCMESessionInfo(now, timezone));
    }

    updateClock();
    const interval = setInterval(updateClock, 1000);
    return () => clearInterval(interval);
  }, [timezone]);

  const isWindowActive = sessionInfo?.isWindowActive ?? false;

  return (
    <>
      <header className="sticky top-0 z-50 bg-[#111215]/90 backdrop-blur-md border-b border-white/[0.06] transition-colors">
        <div className="max-w-[1640px] mx-auto px-4 sm:px-6 h-14 flex items-center justify-between gap-3">
          {/* Left: Wordmark & Clean Nav */}
          <div className="flex items-center space-x-3 sm:space-x-6 shrink-0">
            <Link href="/" className="flex items-center space-x-2 group">
              <span className="font-semibold text-[15px] tracking-tight text-zinc-100 group-hover:text-white transition-colors">
                MinBook
              </span>
              <span className="hidden sm:inline text-[11px] font-mono tabular-nums px-2 py-0.5 rounded-full bg-[#191B20] text-[#94A3B8]">
                {selectedInstrument}
              </span>
            </Link>

            {/* Clean 5-Tab Nav (Desktop) */}
            <nav className="hidden sm:flex items-center space-x-1">
              <Link
                href="/"
                className={`px-3 py-1.5 rounded-lg text-[13px] font-medium transition-colors ${
                  pathname === "/"
                    ? "bg-[#202329] text-zinc-100"
                    : "text-[#94A3B8] hover:text-zinc-100 hover:bg-[#191B20]"
                }`}
              >
                Brief
              </Link>

              <Link
                href="/chat"
                className={`px-3 py-1.5 rounded-lg text-[13px] font-medium transition-colors ${
                  pathname.startsWith("/chat")
                    ? "bg-[#202329] text-zinc-100"
                    : "text-[#94A3B8] hover:text-zinc-100 hover:bg-[#191B20]"
                }`}
              >
                Chat
              </Link>

              <Link
                href="/journal"
                className={`px-3 py-1.5 rounded-lg text-[13px] font-medium transition-colors ${
                  pathname.startsWith("/journal")
                    ? "bg-[#202329] text-zinc-100"
                    : "text-[#94A3B8] hover:text-zinc-100 hover:bg-[#191B20]"
                }`}
              >
                P&amp;L Journal
              </Link>

              <Link
                href="/performance"
                className={`px-3 py-1.5 rounded-lg text-[13px] font-medium transition-colors ${
                  pathname.startsWith("/performance")
                    ? "bg-[#202329] text-zinc-100"
                    : "text-[#94A3B8] hover:text-zinc-100 hover:bg-[#191B20]"
                }`}
              >
                Audit
              </Link>

              <Link
                href="/calendar"
                className={`px-3 py-1.5 rounded-lg text-[13px] font-medium transition-colors ${
                  pathname.startsWith("/calendar")
                    ? "bg-[#202329] text-zinc-100"
                    : "text-[#94A3B8] hover:text-zinc-100 hover:bg-[#191B20]"
                }`}
              >
                News Calendar
              </Link>
            </nav>
          </div>

          {/* Right: Instrument, Timezone Dropdown, Combined Session+Countdown Pill, Latency, Refresh, Profile Menu */}
          <div className="flex items-center space-x-2 text-xs min-w-0">
            {/* Instrument Toggle: NQ | MNQ */}
            <div className="hidden sm:flex items-center p-0.5 rounded-full bg-[#191B20] text-[11px] font-mono">
              <button
                onClick={() => onSelectInstrument("NQ")}
                className={`px-2.5 py-1 rounded-full font-medium transition-colors ${
                  selectedInstrument === "NQ"
                    ? "bg-[#272A33] text-zinc-100 font-semibold"
                    : "text-[#94A3B8] hover:text-zinc-200"
                }`}
              >
                NQ
              </button>
              <button
                onClick={() => onSelectInstrument("MNQ")}
                className={`px-2.5 py-1 rounded-full font-medium transition-colors ${
                  selectedInstrument === "MNQ"
                    ? "bg-[#272A33] text-zinc-100 font-semibold"
                    : "text-[#94A3B8] hover:text-zinc-200"
                }`}
              >
                MNQ
              </button>
            </div>

            {/* Compact Timezone Dropdown */}
            <div className="hidden md:relative md:inline-flex items-center">
              <select
                aria-label="Select timezone"
                value={timezone}
                onChange={(e) => setTimezone(e.target.value as SupportedTimezone)}
                className="appearance-none pl-2.5 pr-6 py-1 rounded-full bg-[#191B20] hover:bg-[#202329] text-[11px] font-mono font-medium text-zinc-200 cursor-pointer focus:outline-none transition-colors"
                title="Display timezone (ET / CT / PT)"
              >
                <option value="America/New_York">ET</option>
                <option value="America/Chicago">CT</option>
                <option value="America/Los_Angeles">PT</option>
              </select>
              <ChevronDown className="w-3 h-3 text-[#94A3B8] pointer-events-none absolute right-2" />
            </div>

            {/* Combined Session Status & Countdown Indicator */}
            <div
              className="flex items-center space-x-2 px-3 py-1 rounded-full bg-[#191B20] text-xs whitespace-nowrap shrink-0"
              title={sessionInfo?.activeSessionWindowHuman || "CME Futures 24/5 Session"}
            >
              <span
                className={`w-1.5 h-1.5 rounded-full shrink-0 ${
                  sessionInfo?.activeSession === "NY_AM" ||
                  sessionInfo?.activeSession === "NY_PM" ||
                  sessionInfo?.activeSession === "LONDON" ||
                  sessionInfo?.activeSession === "ASIA"
                    ? "bg-[#34D399]"
                    : sessionInfo?.isMarketOpen
                    ? "bg-amber-300"
                    : "bg-zinc-500"
                }`}
              />
              <span className="hidden lg:inline font-medium text-zinc-200">
                {sessionInfo
                  ? `${sessionInfo.isMarketOpen ? "Live" : sessionInfo.activeSession === "WEEKEND" ? "Closed" : "Break"} · ${sessionInfo.activeSessionLabel}`
                  : "CME Futures"}
              </span>
              <span className="lg:hidden font-medium text-zinc-200">
                {sessionInfo?.activeSession?.replace("_", " ") || "--"}
              </span>
              <span className="text-zinc-600">·</span>
              <span className="font-mono text-[11px] tabular-nums text-[#94A3B8]">
                {sessionInfo?.activeSessionCountdown || "--"}
              </span>
            </div>

            {/* Subtle Data-Latency Indicator */}
            <div
              className="hidden sm:flex items-center space-x-1.5 px-2.5 py-1 rounded-full bg-[#191B20] text-[11px] text-[#94A3B8]"
              title={
                dataStatus === "DELAYED"
                  ? "Delayed free exchange feed (10–15m delay per CME rules)."
                  : dataStatus === "DERIVED"
                  ? "Real-time proxy feed synced via QQQ basis translation."
                  : "Real-time feed active."
              }
            >
              <span
                className={`w-1.5 h-1.5 rounded-full shrink-0 ${
                  dataStatus === "LIVE" || dataStatus === "DERIVED"
                    ? "bg-[#34D399]"
                    : "bg-amber-300"
                }`}
              />
              <span className="font-medium">
                {dataStatus === "LIVE"
                  ? "Live"
                  : dataStatus === "DERIVED"
                  ? "Live Proxy"
                  : "15m Delayed"}
              </span>
            </div>

            {/* Quiet Refresh Button */}
            <button
              onClick={onRefresh}
              disabled={isRefreshing}
              className="p-1.5 rounded-full bg-[#191B20] hover:bg-[#202329] text-[#94A3B8] hover:text-zinc-100 transition-colors disabled:opacity-50"
              title="Refresh market data"
              aria-label="Refresh data"
            >
              <RefreshCw
                className={`w-3.5 h-3.5 ${isRefreshing ? "animate-spin text-zinc-200" : ""}`}
              />
            </button>

            {/* Profile Dropdown (tucks Sign Out & Settings under username) */}
            {currentUser ? (
              <div className="relative" ref={profileMenuRef}>
                <button
                  type="button"
                  onClick={() => setProfileMenuOpen((open) => !open)}
                  aria-expanded={profileMenuOpen}
                  aria-haspopup="menu"
                  className="flex items-center space-x-1.5 px-2.5 py-1 rounded-full bg-[#191B20] hover:bg-[#202329] text-xs font-medium text-zinc-200 transition-colors"
                  title={currentUser.email}
                >
                  <User className="w-3.5 h-3.5 text-[#94A3B8]" />
                  <span className="max-w-[110px] truncate">
                    {currentUser.email?.split("@")[0] || "Account"}
                  </span>
                  <ChevronDown
                    className={`w-3 h-3 text-[#94A3B8] transition-transform ${
                      profileMenuOpen ? "rotate-180" : ""
                    }`}
                  />
                </button>

                {profileMenuOpen && (
                  <div
                    role="menu"
                    className="absolute right-0 mt-2 w-48 rounded-xl bg-[#191B20] border border-white/[0.08] shadow-2xl p-1.5 z-50"
                  >
                    <div className="px-2.5 py-1.5 mb-1 border-b border-white/[0.06]">
                      <div className="text-[11px] font-medium text-zinc-200 truncate">
                        {currentUser.email?.split("@")[0]}
                      </div>
                      <div className="text-[11px] text-[#94A3B8] truncate">
                        {currentUser.email}
                      </div>
                    </div>

                    <Link
                      href="/settings"
                      role="menuitem"
                      onClick={() => setProfileMenuOpen(false)}
                      className="w-full px-2.5 py-1.5 rounded-lg text-xs font-medium text-zinc-300 hover:text-white hover:bg-[#202329] flex items-center space-x-2 transition-colors"
                    >
                      <Settings className="w-3.5 h-3.5 text-[#94A3B8]" />
                      <span>Settings</span>
                    </Link>

                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        setProfileMenuOpen(false);
                        handleSignOut();
                      }}
                      className="w-full px-2.5 py-1.5 rounded-lg text-xs font-medium text-[#FB7185] hover:bg-rose-500/10 flex items-center space-x-2 transition-colors mt-0.5"
                    >
                      <LogOut className="w-3.5 h-3.5" />
                      <span>Sign Out</span>
                    </button>
                  </div>
                )}
              </div>
            ) : (
              <Link
                href="/login"
                className="px-3 py-1 rounded-full bg-[#191B20] hover:bg-[#202329] text-xs font-medium text-zinc-200 transition-colors flex items-center space-x-1.5"
                title="Sign In"
              >
                <LogIn className="w-3.5 h-3.5 text-[#94A3B8]" />
                <span className="hidden sm:inline">Sign In</span>
              </Link>
            )}
          </div>
        </div>

        {/* Mobile / Small-Tablet Quick Control Bar (< md) */}
        <div className="md:hidden border-t border-white/[0.06] bg-[#111215]/95 px-3 sm:px-5 py-1.5 flex items-center justify-between gap-2 text-xs">
          <span className="text-[#94A3B8] truncate font-medium">
            {sessionInfo
              ? `${sessionInfo.isMarketOpen ? "Live" : sessionInfo.activeSession === "WEEKEND" ? "Closed" : "Break"} · ${sessionInfo.activeSessionLabel}`
              : "CME Futures"}
          </span>

          <div className="flex items-center space-x-2 shrink-0">
            <div className="flex sm:hidden items-center p-0.5 rounded-full bg-[#191B20] font-mono text-[11px]">
              <button
                onClick={() => onSelectInstrument("NQ")}
                className={`px-2 py-0.5 rounded-full font-medium transition-colors ${
                  selectedInstrument === "NQ"
                    ? "bg-[#272A33] text-zinc-100 font-semibold"
                    : "text-[#94A3B8] hover:text-zinc-200"
                }`}
              >
                NQ
              </button>
              <button
                onClick={() => onSelectInstrument("MNQ")}
                className={`px-2 py-0.5 rounded-full font-medium transition-colors ${
                  selectedInstrument === "MNQ"
                    ? "bg-[#272A33] text-zinc-100 font-semibold"
                    : "text-[#94A3B8] hover:text-zinc-200"
                }`}
              >
                MNQ
              </button>
            </div>

            <div className="relative inline-flex items-center">
              <select
                aria-label="Select mobile timezone"
                value={timezone}
                onChange={(e) => setTimezone(e.target.value as SupportedTimezone)}
                className="appearance-none pl-2.5 pr-6 py-0.5 rounded-full bg-[#191B20] text-[11px] font-mono font-medium text-zinc-200 cursor-pointer focus:outline-none"
              >
                <option value="America/New_York">ET</option>
                <option value="America/Chicago">CT</option>
                <option value="America/Los_Angeles">PT</option>
              </select>
              <ChevronDown className="w-3 h-3 text-[#94A3B8] pointer-events-none absolute right-1.5" />
            </div>
          </div>
        </div>
      </header>

      {/* Mobile Bottom Navigation Bar (< sm) - Placed outside <header> so position:fixed binds to viewport */}
      <nav
        aria-label="Mobile Navigation"
        className="sm:hidden fixed bottom-0 left-0 right-0 z-50 h-14 bg-[#111215]/95 backdrop-blur-md border-t border-white/[0.06] px-3 flex items-center justify-around shadow-2xl safe-area-bottom"
      >
        <Link
          href="/"
          className={`flex flex-col items-center justify-center flex-1 py-1 rounded transition-colors ${
            pathname === "/"
              ? "text-zinc-100 font-semibold"
              : "text-zinc-400 hover:text-zinc-200"
          }`}
        >
          <Activity className="w-4 h-4 mb-0.5" />
          <span className="text-[10px] tracking-tight">Brief</span>
        </Link>

        <Link
          href="/chat"
          className={`flex flex-col items-center justify-center flex-1 py-1 rounded transition-colors ${
            pathname.startsWith("/chat")
              ? "text-zinc-100 font-semibold"
              : "text-zinc-400 hover:text-zinc-200"
          }`}
        >
          <MessageSquare className="w-4 h-4 mb-0.5" />
          <span className="text-[10px] tracking-tight">Chat</span>
        </Link>

        <Link
          href="/journal"
          className={`flex flex-col items-center justify-center flex-1 py-1 rounded transition-colors ${
            pathname.startsWith("/journal")
              ? "text-zinc-100 font-semibold"
              : "text-zinc-400 hover:text-zinc-200"
          }`}
        >
          <BookOpen className="w-4 h-4 mb-0.5" />
          <span className="text-[10px] tracking-tight">Journal</span>
        </Link>

        <Link
          href="/performance"
          className={`flex flex-col items-center justify-center flex-1 py-1 rounded transition-colors ${
            pathname.startsWith("/performance")
              ? "text-zinc-100 font-semibold"
              : "text-zinc-400 hover:text-zinc-200"
          }`}
        >
          <Target className="w-4 h-4 mb-0.5" />
          <span className="text-[10px] tracking-tight">Audit</span>
        </Link>

        <Link
          href="/calendar"
          className={`flex flex-col items-center justify-center flex-1 py-1 rounded transition-colors ${
            pathname.startsWith("/calendar")
              ? "text-zinc-100 font-semibold"
              : "text-zinc-400 hover:text-zinc-200"
          }`}
        >
          <Clock className="w-4 h-4 mb-0.5" />
          <span className="text-[10px] tracking-tight">News</span>
        </Link>
      </nav>
    </>
  );
}
