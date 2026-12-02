import { NextRequest, NextResponse } from "next/server";
import {
  getJournalFeed,
  getJournalTrades,
  addJournalTrade,
  deleteJournalTrade,
  saveJournalTradeAiMetrics,
} from "@/lib/journal/store";
import { computeJournalAnalyticsFromTrades } from "@/lib/db";
import { createClient } from "@/lib/supabase/server";

export const dynamic = "force-dynamic";

export async function GET(request: NextRequest) {
  try {
    const supabase = await createClient();
    const { searchParams } = new URL(request.url);
    const memberId = searchParams.get("memberId") || undefined;

    if (supabase) {
      const {
        data: { user },
      } = await supabase.auth.getUser();

      if (!user) {
        return NextResponse.json(
          { success: false, error: "Unauthorized: Please sign in to view your screenshot journal" },
          { status: 401 }
        );
      }
    }

    const feed = await getJournalFeed(memberId || "me");
    const analytics = computeJournalAnalyticsFromTrades(feed.trades);

    return NextResponse.json({
      success: true,
      trades: feed.trades,
      analytics,
      members: feed.members,
      currentUserId: feed.currentUserId,
    });
  } catch (error: any) {
    console.error("API /api/journal GET error:", error);
    return NextResponse.json(
      { success: false, error: error?.message || "Failed to load journal" },
      { status: 500 }
    );
  }
}

export async function POST(request: NextRequest) {
  try {
    const supabase = await createClient();
    let authenticatedUserId = "default";

    if (supabase) {
      const {
        data: { user },
      } = await supabase.auth.getUser();

      if (!user) {
        return NextResponse.json(
          { success: false, error: "Unauthorized: Please sign in to save screenshots" },
          { status: 401 }
        );
      }
      authenticatedUserId = user.id;
    }

    const body = await request.json();
    const {
      tradeDate,
      symbol = "NQ",
      actualPnlDollars,
      overlayColor,
      rawOcrText = "",
      ocrConfidence = "MEDIUM",
      notes = "",
      screenshotData,
      biasVerdictSnapshot = "",
      aiMetrics = undefined,
    } = body;

    if (!tradeDate) {
      return NextResponse.json(
        { success: false, error: "Missing required tradeDate." },
        { status: 400 }
      );
    }

    const parsedPnlInput =
      actualPnlDollars === undefined || actualPnlDollars === null || actualPnlDollars === ""
        ? aiMetrics?.pnlDollars ?? 0
        : Number(actualPnlDollars);

    if (isNaN(parsedPnlInput)) {
      return NextResponse.json(
        { success: false, error: "Invalid P&L dollar amount." },
        { status: 400 }
      );
    }

    if (!screenshotData || typeof screenshotData !== "string" || !screenshotData.startsWith("data:image/")) {
      return NextResponse.json(
        { success: false, error: "A valid trade screenshot image is required." },
        { status: 400 }
      );
    }

    const pnl = Math.round(parsedPnlInput * 100) / 100;
    const resolvedOverlayColor =
      overlayColor === "GREEN" || overlayColor === "RED"
        ? overlayColor
        : pnl > 0
        ? "GREEN"
        : pnl < 0
        ? "RED"
        : aiMetrics?.direction === "SHORT"
        ? "RED"
        : "GREEN";

    const normalizedDir =
      aiMetrics?.direction === "LONG" || aiMetrics?.direction === "SHORT"
        ? aiMetrics.direction
        : "SCREENSHOT";

    const newTrade = await addJournalTrade(
      {
        userId: authenticatedUserId,
        tradeDate,
        symbol: symbol === "MNQ" ? "MNQ" : "NQ",
        direction: normalizedDir,
        entryPrice: aiMetrics?.entryPrice ?? 0,
        stopPrice: aiMetrics?.stopPrice ?? 0,
        targetPrice: aiMetrics?.targetPrice ?? 0,
        exitPrice: 0,
        stopPts: aiMetrics?.stopPts ?? undefined,
        tpPts: aiMetrics?.tpPts ?? undefined,
        contracts: 1,
        plannedRiskDollars: 0,
        plannedTargetDollars: 0,
        actualPnlDollars: pnl,
        actualPnlR: 0,
        maeR: 0,
        mfeR: 0,
        stoppedOut: pnl < 0,
        entryTimeET: aiMetrics?.entryTimeET || "",
        exitTimeET: "",
        retraceLevelUsed: resolvedOverlayColor === "GREEN" ? "Green P&L Overlay" : "Red P&L Overlay",
        notes: notes || "",
        overlayColor: resolvedOverlayColor,
        rawOcrText,
        ocrConfidence,
        biasVerdictSnapshot,
        aiMetrics: aiMetrics || undefined,
      },
      screenshotData
    );

    const feed = await getJournalFeed("me");
    const analytics = computeJournalAnalyticsFromTrades(feed.trades);

    return NextResponse.json({
      success: true,
      trade: newTrade,
      analytics,
      members: feed.members,
    });
  } catch (error: any) {
    console.error("API /api/journal POST error:", error);
    return NextResponse.json(
      { success: false, error: error?.message || "Failed to save screenshot P&L" },
      { status: 500 }
    );
  }
}

export async function PATCH(request: NextRequest) {
  try {
    const supabase = await createClient();
    let authenticatedUserId: string | undefined = undefined;

    if (supabase) {
      const {
        data: { user },
      } = await supabase.auth.getUser();

      if (!user) {
        return NextResponse.json({ success: false, error: "Unauthorized" }, { status: 401 });
      }
      authenticatedUserId = user.id;
    }

    const body = await request.json();
    const { id, actualPnlDollars, notes, aiMetrics } = body || {};
    if (!id) {
      return NextResponse.json({ success: false, error: "Missing id" }, { status: 400 });
    }

    if (aiMetrics) {
      await saveJournalTradeAiMetrics({
        tradeId: id,
        aiMetrics,
        updatePnl: actualPnlDollars !== undefined,
      });
    }

    if (supabase && authenticatedUserId && (actualPnlDollars !== undefined || notes !== undefined)) {
      const patch: Record<string, unknown> = {};
      if (actualPnlDollars !== undefined && !isNaN(Number(actualPnlDollars))) {
        const pnl = Math.round(Number(actualPnlDollars) * 100) / 100;
        patch.actual_pnl_dollars = pnl;
        patch.pnl_usd = pnl;
        patch.stopped_out = pnl < 0;
        patch.overlay_color = pnl >= 0 ? "GREEN" : "RED";
      }
      if (typeof notes === "string") {
        patch.notes = notes;
        patch.setup_notes = notes;
      }
      if (Object.keys(patch).length > 0) {
        const { error } = await supabase
          .from("journal_trades")
          .update(patch)
          .eq("id", id)
          .eq("user_id", authenticatedUserId);
        if (error) {
          return NextResponse.json({ success: false, error: error.message }, { status: 500 });
        }
      }
    }

    const feed = await getJournalFeed("me");
    const analytics = computeJournalAnalyticsFromTrades(feed.trades);
    return NextResponse.json({
      success: true,
      trades: feed.trades,
      analytics,
      members: feed.members,
    });
  } catch (error: any) {
    return NextResponse.json(
      { success: false, error: error?.message || "Failed to update entry" },
      { status: 500 }
    );
  }
}

export async function DELETE(request: NextRequest) {
  try {
    const supabase = await createClient();
    let authenticatedUserId: string | undefined = undefined;

    if (supabase) {
      const {
        data: { user },
      } = await supabase.auth.getUser();

      if (!user) {
        return NextResponse.json(
          { success: false, error: "Unauthorized" },
          { status: 401 }
        );
      }
      authenticatedUserId = user.id;
    }

    const { searchParams } = new URL(request.url);
    const id = searchParams.get("id");

    if (!id) {
      return NextResponse.json(
        { success: false, error: "Missing entry ID parameter" },
        { status: 400 }
      );
    }

    const deleted = await deleteJournalTrade(id);
    const allTrades = await getJournalTrades(authenticatedUserId);
    const analytics = computeJournalAnalyticsFromTrades(allTrades);

    return NextResponse.json({
      success: deleted,
      analytics
    });
  } catch (error: any) {
    console.error("API /api/journal DELETE error:", error);
    return NextResponse.json(
      { success: false, error: error?.message || "Failed to delete entry" },
      { status: 500 }
    );
  }
}
