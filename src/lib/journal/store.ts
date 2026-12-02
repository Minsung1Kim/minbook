import { TradeLogEntry, JournalAiMetrics, JournalMember } from "@/types/app";
import {
  getTrades as getSqliteTrades,
  getSqliteTradeById,
  addTrade as addSqliteTrade,
  deleteTrade as deleteSqliteTrade,
  updateSqliteTradeAiMetrics,
  computeJournalAnalytics as computeSqliteAnalytics
} from "@/lib/db";
import { createClient } from "@/lib/supabase/server";

function parseAiMetrics(raw: unknown): JournalAiMetrics | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const obj = raw as Record<string, unknown>;
  if (
    obj.entryTimeET === undefined &&
    obj.direction === undefined &&
    obj.entryPrice === undefined &&
    obj.stopPrice === undefined &&
    obj.targetPrice === undefined &&
    obj.summary === undefined
  ) {
    return undefined;
  }
  return obj as JournalAiMetrics;
}

export async function getJournalFeed(filterUserId?: string): Promise<{
  trades: TradeLogEntry[];
  members: JournalMember[];
  currentUserId: string | null;
}> {
  const supabase = await createClient();

  if (supabase) {
    const {
      data: { user },
    } = await supabase.auth.getUser();

    if (!user) {
      return { trades: [], members: [], currentUserId: null };
    }

    // Best-effort member lookup & auto-registration for shared invite-only view
    const memberNameMap = new Map<string, string>();
    const fallbackSelfName =
      (user.user_metadata?.display_name as string | undefined)?.trim() ||
      (user.email ? user.email.split("@")[0] : "") ||
      "You";
    memberNameMap.set(user.id, fallbackSelfName);

    try {
      const { data: memberRows, error: memberErr } = await supabase
        .from("journal_members")
        .select("user_id, display_name");

      if (!memberErr && Array.isArray(memberRows)) {
        for (const m of memberRows) {
          if (m.user_id && m.display_name) {
            memberNameMap.set(m.user_id, m.display_name);
          }
        }
        if (!memberRows.some((m) => m.user_id === user.id)) {
          await supabase
            .from("journal_members")
            .upsert({ user_id: user.id, display_name: fallbackSelfName }, { onConflict: "user_id" });
        }
      }
    } catch {
      // Migration 0007 may not be applied yet; continue with owner fallback
    }

    // Fetch all visible trades first so member trade counts are accurate across the platform
    const { data: allRows, error } = await supabase
      .from("journal_trades")
      .select("*")
      .order("trade_date", { ascending: false })
      .order("created_at", { ascending: false });

    if (error) {
      console.error("Supabase getJournalFeed error:", error);
      return { trades: [], members: [], currentUserId: user.id };
    }

    const countsByUser = new Map<string, number>();
    for (const r of allRows || []) {
      countsByUser.set(r.user_id, (countsByUser.get(r.user_id) || 0) + 1);
      if (!memberNameMap.has(r.user_id)) {
        memberNameMap.set(r.user_id, `User ${String(r.user_id).slice(0, 6)}`);
      }
    }

    // Show current user + any platform member who has logged at least 1 entry
    const members: JournalMember[] = Array.from(memberNameMap.entries())
      .filter(([uid]) => uid === user.id || (countsByUser.get(uid) || 0) > 0)
      .map(([uid, displayName]) => ({
        userId: uid,
        displayName,
        isCurrentUser: uid === user.id,
        tradeCount: countsByUser.get(uid) || 0,
      }))
      .sort((a, b) => {
        if (a.isCurrentUser !== b.isCurrentUser) return a.isCurrentUser ? -1 : 1;
        return a.displayName.localeCompare(b.displayName);
      });

    const resolvedTargetUserId =
      !filterUserId || filterUserId === "me" ? user.id : filterUserId;
    const filteredRows = (allRows || []).filter(
      (r) => r.user_id === resolvedTargetUserId
    );

    const trades: TradeLogEntry[] = [];
    for (const r of filteredRows) {
      let signedUrl: string | undefined = undefined;
      if (r.screenshot_path) {
        try {
          const { data: urlData } = await supabase.storage
            .from("journal-screenshots")
            .createSignedUrl(r.screenshot_path, 3600);
          if (urlData?.signedUrl) {
            signedUrl = urlData.signedUrl;
          }
        } catch (e) {
          console.warn("Could not generate signed URL for screenshot:", e);
        }
      }

      const aiMetrics = parseAiMetrics(r.ai_coaching_json);
      const stopPts =
        r.stop_pts != null
          ? Number(r.stop_pts)
          : aiMetrics?.stopPts != null
          ? Number(aiMetrics.stopPts)
          : undefined;
      const tpPts =
        r.tp1_pts != null
          ? Number(r.tp1_pts)
          : aiMetrics?.tpPts != null
          ? Number(aiMetrics.tpPts)
          : undefined;

      trades.push({
        id: r.id,
        userId: r.user_id,
        authorName: memberNameMap.get(r.user_id) || "Member",
        isOwner: r.user_id === user.id,
        tradeDate: typeof r.trade_date === "string" ? r.trade_date : new Date(r.trade_date).toISOString().split("T")[0],
        symbol: (r.symbol || r.instrument || "NQ") as "NQ" | "MNQ",
        direction: r.direction,
        entryPrice: Number(r.entry_price),
        stopPrice: Number(r.stop_price),
        targetPrice: Number(r.target_price),
        exitPrice: Number(r.exit_price),
        stopPts,
        tpPts,
        worstPrice: r.worst_price != null ? Number(r.worst_price) : undefined,
        bestPrice: r.best_price != null ? Number(r.best_price) : undefined,
        contracts: Number(r.contracts || 1),
        plannedRiskDollars: Number(r.pnl_usd || 250),
        plannedTargetDollars: Number(r.target_price ? Math.abs(r.target_price - r.entry_price) * 20 : 550),
        actualPnlDollars: Number(r.actual_pnl_dollars ?? r.pnl_usd ?? 0),
        actualPnlR: Number(r.actual_pnl_r ?? r.actual_r ?? 0),
        maeR: Number(r.mae_r ?? 0),
        mfeR: Number(r.mfe_r ?? 0),
        exitEfficiencyPercent: r.exit_efficiency_percent != null ? Number(r.exit_efficiency_percent) : undefined,
        stoppedOut: Boolean(r.stopped_out),
        entryTimeET: r.entry_time_et || aiMetrics?.entryTimeET || "",
        exitTimeET: r.exit_time_et || "",
        retraceLevelUsed: r.retrace_level_used || "",
        notes: r.notes || r.setup_notes || "",
        overlayColor: (r.overlay_color as TradeLogEntry["overlayColor"]) || (Number(r.actual_pnl_dollars ?? r.pnl_usd ?? 0) >= 0 ? "GREEN" : "RED"),
        rawOcrText: r.raw_ocr_text || undefined,
        ocrConfidence: (r.ocr_confidence as TradeLogEntry["ocrConfidence"]) || undefined,
        screenshotPath: r.screenshot_path || undefined,
        screenshotSignedUrl: signedUrl,
        sessionBarsJson: r.session_bars_json ? JSON.stringify(r.session_bars_json) : undefined,
        aiMetrics,
        createdAt: r.created_at
      });
    }

    return { trades, members, currentUserId: user.id };
  }

  // Local SQLite fallback
  const targetLocalId =
    !filterUserId || filterUserId === "me" ? "default" : filterUserId;
  const localTrades = getSqliteTrades(targetLocalId === "all" ? undefined : targetLocalId);
  const allLocal = getSqliteTrades();
  const counts = new Map<string, number>();
  for (const t of allLocal) {
    counts.set(t.userId, (counts.get(t.userId) || 0) + 1);
  }
  const members: JournalMember[] = Array.from(counts.entries()).map(([uid, cnt]) => ({
    userId: uid,
    displayName: uid === "default" ? "You" : uid,
    isCurrentUser: uid === "default",
    tradeCount: cnt,
  }));
  return { trades: localTrades, members, currentUserId: "default" };
}

export async function getJournalTrades(userId?: string): Promise<TradeLogEntry[]> {
  const feed = await getJournalFeed(userId);
  return feed.trades;
}

export async function addJournalTrade(
  trade: Omit<TradeLogEntry, "id" | "createdAt">,
  screenshotBase64?: string
): Promise<TradeLogEntry> {
  const supabase = await createClient();

  if (supabase) {
    const {
      data: { user },
    } = await supabase.auth.getUser();

    if (!user) {
      throw new Error("Unauthorized: Cannot save trade without signing in");
    }

    const tradeId = crypto.randomUUID();
    let screenshotPath: string | null = null;
    let screenshotSignedUrl: string | undefined = undefined;

    // Upload screenshot to Supabase Storage if provided
    if (screenshotBase64 && screenshotBase64.startsWith("data:image/")) {
      try {
        const matches = screenshotBase64.match(/^data:([A-Za-z-+\/]+);base64,(.+)$/);
        if (matches && matches.length === 3) {
          const mimeType = matches[1];
          const buffer = Buffer.from(matches[2], "base64");
          const ext = mimeType.split("/")[1] || "webp";
          const path = `${user.id}/${tradeId}.${ext}`;

          const { error: uploadError } = await supabase.storage
            .from("journal-screenshots")
            .upload(path, buffer, {
              contentType: mimeType,
              upsert: true,
            });

          if (!uploadError) {
            screenshotPath = path;
            const { data: signedData } = await supabase.storage
              .from("journal-screenshots")
              .createSignedUrl(path, 3600);
            screenshotSignedUrl = signedData?.signedUrl;
          } else {
            console.warn("Screenshot upload error:", uploadError);
          }
        }
      } catch (e) {
        console.warn("Failed to process trade screenshot:", e);
      }
    }

    const newRecord = {
      id: tradeId,
      user_id: user.id,
      trade_date: trade.tradeDate,
      symbol: trade.symbol,
      instrument: trade.symbol,
      direction: trade.direction,
      contracts: trade.contracts,
      entry_time_et: trade.entryTimeET,
      exit_time_et: trade.exitTimeET,
      entry_price: trade.entryPrice,
      stop_price: trade.stopPrice,
      exit_price: trade.exitPrice,
      target_price: trade.targetPrice,
      worst_price: trade.worstPrice ?? null,
      best_price: trade.bestPrice ?? null,
      pnl_usd: trade.actualPnlDollars,
      actual_pnl_dollars: trade.actualPnlDollars,
      actual_r: trade.actualPnlR,
      actual_pnl_r: trade.actualPnlR,
      mae_r: trade.maeR,
      mfe_r: trade.mfeR,
      exit_efficiency_pct: trade.exitEfficiencyPercent ?? null,
      exit_efficiency_percent: trade.exitEfficiencyPercent ?? null,
      stopped_out: trade.stoppedOut,
      retrace_level_used: trade.retraceLevelUsed,
      notes: trade.notes,
      setup_notes: trade.notes,
      overlay_color: trade.overlayColor ?? null,
      raw_ocr_text: trade.rawOcrText ?? null,
      ocr_confidence: trade.ocrConfidence ?? null,
      screenshot_path: screenshotPath,
      stop_pts: trade.stopPts ?? trade.aiMetrics?.stopPts ?? null,
      tp1_pts: trade.tpPts ?? trade.aiMetrics?.tpPts ?? null,
      ai_coaching_json: trade.aiMetrics ?? null,
      session_bars_json: trade.sessionBarsJson ? JSON.parse(trade.sessionBarsJson) : null,
      created_at: new Date().toISOString()
    };

    const { error: insertError } = await supabase.from("journal_trades").insert(newRecord);

    if (insertError) {
      console.error("Supabase insert trade error:", insertError);
      throw new Error(`Failed to save trade to Supabase: ${insertError.message}`);
    }

    return {
      ...trade,
      id: tradeId,
      userId: user.id,
      isOwner: true,
      screenshotPath: screenshotPath || undefined,
      screenshotSignedUrl,
      createdAt: newRecord.created_at
    };
  }

  // Local SQLite fallback (preserve screenshot data URL locally)
  const created = addSqliteTrade({
    ...trade,
    screenshotDataUrl: screenshotBase64
  });
  if (trade.aiMetrics) {
    return (
      updateSqliteTradeAiMetrics(created.id, trade.aiMetrics, { updatePnl: false }) || created
    );
  }
  return created;
}

export async function getJournalTradeImageBase64(
  tradeId: string
): Promise<{ trade: TradeLogEntry; imageBase64: string; isOwner: boolean } | null> {
  const supabase = await createClient();

  if (supabase) {
    const {
      data: { user },
    } = await supabase.auth.getUser();
    if (!user) return null;

    const { data: row, error } = await supabase
      .from("journal_trades")
      .select("*")
      .eq("id", tradeId)
      .maybeSingle();

    if (error || !row) return null;

    let imageBase64 = "";
    if (row.screenshot_path) {
      const { data: fileBlob, error: dlError } = await supabase.storage
        .from("journal-screenshots")
        .download(row.screenshot_path);

      if (!dlError && fileBlob) {
        const arrBuf = await fileBlob.arrayBuffer();
        const mimeType = fileBlob.type || (row.screenshot_path.endsWith(".jpg") ? "image/jpeg" : "image/png");
        imageBase64 = `data:${mimeType};base64,${Buffer.from(arrBuf).toString("base64")}`;
      }
    }

    const aiMetrics = parseAiMetrics(row.ai_coaching_json);
    const trade: TradeLogEntry = {
      id: row.id,
      userId: row.user_id,
      isOwner: row.user_id === user.id,
      tradeDate: typeof row.trade_date === "string" ? row.trade_date : new Date(row.trade_date).toISOString().split("T")[0],
      symbol: (row.symbol || row.instrument || "NQ") as "NQ" | "MNQ",
      direction: row.direction,
      entryPrice: Number(row.entry_price),
      stopPrice: Number(row.stop_price),
      targetPrice: Number(row.target_price),
      exitPrice: Number(row.exit_price),
      stopPts: row.stop_pts != null ? Number(row.stop_pts) : aiMetrics?.stopPts ?? undefined,
      tpPts: row.tp1_pts != null ? Number(row.tp1_pts) : aiMetrics?.tpPts ?? undefined,
      contracts: Number(row.contracts || 1),
      plannedRiskDollars: Number(row.pnl_usd || 0),
      plannedTargetDollars: 0,
      actualPnlDollars: Number(row.actual_pnl_dollars ?? row.pnl_usd ?? 0),
      actualPnlR: Number(row.actual_pnl_r ?? row.actual_r ?? 0),
      maeR: Number(row.mae_r ?? 0),
      mfeR: Number(row.mfe_r ?? 0),
      stoppedOut: Boolean(row.stopped_out),
      entryTimeET: row.entry_time_et || "",
      exitTimeET: row.exit_time_et || "",
      retraceLevelUsed: row.retrace_level_used || "",
      notes: row.notes || "",
      screenshotPath: row.screenshot_path || undefined,
      aiMetrics,
      createdAt: row.created_at,
    };

    return { trade, imageBase64, isOwner: row.user_id === user.id };
  }

  const localTrade = getSqliteTradeById(tradeId);
  if (!localTrade) return null;
  const img = localTrade.screenshotDataUrl || localTrade.screenshotSignedUrl || "";
  return { trade: localTrade, imageBase64: img, isOwner: true };
}

export async function saveJournalTradeAiMetrics(params: {
  tradeId: string;
  aiMetrics: JournalAiMetrics;
  updatePnl?: boolean;
}): Promise<boolean> {
  const { tradeId, aiMetrics, updatePnl = false } = params;
  const supabase = await createClient();

  const normalizedDir =
    aiMetrics.direction === "LONG" || aiMetrics.direction === "BULLISH"
      ? "LONG"
      : aiMetrics.direction === "SHORT" || aiMetrics.direction === "BEARISH"
      ? "SHORT"
      : null;

  if (supabase) {
    const {
      data: { user },
    } = await supabase.auth.getUser();
    if (!user) return false;

    const { error: rpcError } = await supabase.rpc("save_journal_ai_metrics", {
      p_trade_id: tradeId,
      p_direction: normalizedDir,
      p_entry_time_et: aiMetrics.entryTimeET || null,
      p_entry_price: aiMetrics.entryPrice ?? null,
      p_stop_price: aiMetrics.stopPrice ?? null,
      p_stop_pts: aiMetrics.stopPts ?? null,
      p_target_price: aiMetrics.targetPrice ?? null,
      p_tp1_pts: aiMetrics.tpPts ?? null,
      p_ai_coaching_json: aiMetrics,
      p_pnl_usd: updatePnl && aiMetrics.pnlDollars != null ? aiMetrics.pnlDollars : null,
      p_overlay_color: updatePnl && aiMetrics.overlayColor ? aiMetrics.overlayColor : null,
    });

    if (!rpcError) return true;

    // Fallback when migration 0007 RPC is not yet installed: owner direct update via standard RLS
    const updatePayload: Record<string, unknown> = {
      ai_coaching_json: aiMetrics,
      stop_pts: aiMetrics.stopPts ?? null,
      tp1_pts: aiMetrics.tpPts ?? null,
    };
    if (normalizedDir) updatePayload.direction = normalizedDir;
    if (aiMetrics.entryTimeET) updatePayload.entry_time_et = aiMetrics.entryTimeET;
    if (aiMetrics.entryPrice && aiMetrics.entryPrice > 0) updatePayload.entry_price = aiMetrics.entryPrice;
    if (aiMetrics.stopPrice && aiMetrics.stopPrice > 0) updatePayload.stop_price = aiMetrics.stopPrice;
    if (aiMetrics.targetPrice && aiMetrics.targetPrice > 0) updatePayload.target_price = aiMetrics.targetPrice;
    if (updatePnl && aiMetrics.pnlDollars != null) {
      updatePayload.pnl_usd = aiMetrics.pnlDollars;
      updatePayload.actual_pnl_dollars = aiMetrics.pnlDollars;
      updatePayload.stopped_out = aiMetrics.pnlDollars < 0;
      if (aiMetrics.overlayColor) updatePayload.overlay_color = aiMetrics.overlayColor;
    }

    const { error: directErr } = await supabase
      .from("journal_trades")
      .update(updatePayload)
      .eq("id", tradeId)
      .eq("user_id", user.id);

    return !directErr;
  }

  return Boolean(updateSqliteTradeAiMetrics(tradeId, aiMetrics, { updatePnl }));
}

export async function deleteJournalTrade(id: string): Promise<boolean> {
  const supabase = await createClient();

  if (supabase) {
    const {
      data: { user },
    } = await supabase.auth.getUser();

    if (!user) {
      throw new Error("Unauthorized");
    }

    const { error } = await supabase
      .from("journal_trades")
      .delete()
      .eq("id", id)
      .eq("user_id", user.id);

    return !error;
  }

  // Local SQLite fallback
  return deleteSqliteTrade(id);
}

export { computeSqliteAnalytics as computeAnalytics };
