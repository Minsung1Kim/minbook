import { describe, it, expect } from "vitest";
import { computeSessionLevels, detectSwingPivotSMT } from "../lib/market/levels";
import { OHLCVBar } from "../types/market";

describe("SMT (Smart Money Technique) Divergence Engine", () => {
  const mockDailyBars: OHLCVBar[] = [
    {
      timestamp: "2026-11-20T00:00:00.000Z",
      open: 21000,
      high: 21200,
      low: 20900,
      close: 21100,
      volume: 100000
    }
  ];

  const mockNqIntradayBars: OHLCVBar[] = [
    {
      timestamp: "2026-11-23T04:00:00.000Z",
      open: 21100,
      high: 21250, // ONH = 21250
      low: 21050,  // ONL = 21050
      close: 21150,
      volume: 5000
    }
  ];

  it("detects BULLISH SMT when NQ sweeps low but ES holds higher low", () => {
    // NQ sweeps low: currentPrice = 21000 (< ONL 21050)
    // ES holds higher low: ES low = 5900, ES currentPrice = 5920 (> 5900)
    const mockEsData = {
      quote: { price: 5920 },
      intradayBars: [
        {
          timestamp: "2026-11-23T04:00:00.000Z",
          open: 5910,
          high: 5950,
          low: 5900, // ES ONL = 5900
          close: 5920,
          volume: 20000
        }
      ]
    };

    const { sessionMetrics } = computeSessionLevels(
      21000, // NQ swept below ONL 21050
      mockDailyBars,
      mockNqIntradayBars,
      24.0,
      mockEsData,
      "2026-11-23"
    );

    const smt = sessionMetrics.smtDivergence;
    expect(smt).toBeDefined();
    if (!smt) throw new Error("smt is undefined");
    expect(smt.hasDivergence).toBe(true);
    expect(smt.direction).toBe("BULLISH");
    expect(smt.leadingAsset).toBe("ES");
    expect(smt.sweptAsset).toBe("NQ");
    expect(smt.nqMadeNewLow).toBe(true);
    expect(smt.esMadeNewLow).toBe(false);
    expect(smt.divergenceType).toContain("NQ SWEPT LOW, ES HELD");
    expect(smt.mssTriggerInstruction).toContain("Market Structure Shift");
    expect(smt.nqSwingPoints).toBeDefined();
    expect(smt.nqSwingPoints?.length).toBe(2);
  });

  it("detects BULLISH SMT when ES sweeps low but NQ holds higher low", () => {
    // NQ holds: currentPrice = 21100 (> ONL 21050)
    // ES sweeps: ES ONL = 5900, ES currentPrice = 5890 (< 5900)
    const mockEsData = {
      quote: { price: 5890 },
      intradayBars: [
        {
          timestamp: "2026-11-23T04:00:00.000Z",
          open: 5910,
          high: 5950,
          low: 5900,
          close: 5890,
          volume: 20000
        }
      ]
    };

    const { sessionMetrics } = computeSessionLevels(
      21100, // NQ held above 21050
      mockDailyBars,
      mockNqIntradayBars,
      24.0,
      mockEsData,
      "2026-11-23"
    );

    const smt = sessionMetrics.smtDivergence;
    expect(smt).toBeDefined();
    if (!smt) throw new Error("smt is undefined");
    expect(smt.hasDivergence).toBe(true);
    expect(smt.direction).toBe("BULLISH");
    expect(smt.leadingAsset).toBe("NQ");
    expect(smt.sweptAsset).toBe("ES");
    expect(smt.nqMadeNewLow).toBe(false);
    expect(smt.esMadeNewLow).toBe(true);
    expect(smt.divergenceType).toContain("ES SWEPT LOW, NQ HELD");
    expect(smt.nqSwingPoints).toBeDefined();
  });

  it("detects BEARISH SMT when NQ sweeps high but ES holds lower high", () => {
    // NQ sweeps high: currentPrice = 21300 (> ONH 21250)
    // ES holds lower high: ES ONH = 5950, ES currentPrice = 5930 (< 5950)
    const mockEsData = {
      quote: { price: 5930 },
      intradayBars: [
        {
          timestamp: "2026-11-23T04:00:00.000Z",
          open: 5910,
          high: 5950,
          low: 5900,
          close: 5930,
          volume: 20000
        }
      ]
    };

    const { sessionMetrics } = computeSessionLevels(
      21300, // NQ swept above ONH 21250
      mockDailyBars,
      mockNqIntradayBars,
      24.0,
      mockEsData,
      "2026-11-23"
    );

    const smt = sessionMetrics.smtDivergence;
    expect(smt).toBeDefined();
    if (!smt) throw new Error("smt is undefined");
    expect(smt.hasDivergence).toBe(true);
    expect(smt.direction).toBe("BEARISH");
    expect(smt.leadingAsset).toBe("ES");
    expect(smt.sweptAsset).toBe("NQ");
    expect(smt.nqMadeNewHigh).toBe(true);
    expect(smt.esMadeNewHigh).toBe(false);
    expect(smt.divergenceType).toContain("NQ SWEPT HIGH, ES HELD");
    expect(smt.nqSwingPoints).toBeDefined();
  });

  it("detects BEARISH SMT when ES sweeps high but NQ holds lower high", () => {
    // NQ holds lower high: currentPrice = 21200 (< ONH 21250)
    // ES sweeps high: ES ONH = 5950, ES currentPrice = 5960 (> 5950)
    const mockEsData = {
      quote: { price: 5960 },
      intradayBars: [
        {
          timestamp: "2026-11-23T04:00:00.000Z",
          open: 5910,
          high: 5950,
          low: 5900,
          close: 5960,
          volume: 20000
        }
      ]
    };

    const { sessionMetrics } = computeSessionLevels(
      21200, // NQ held below ONH 21250
      mockDailyBars,
      mockNqIntradayBars,
      24.0,
      mockEsData,
      "2026-11-23"
    );

    const smt = sessionMetrics.smtDivergence;
    expect(smt).toBeDefined();
    if (!smt) throw new Error("smt is undefined");
    expect(smt.hasDivergence).toBe(true);
    expect(smt.direction).toBe("BEARISH");
    expect(smt.leadingAsset).toBe("NQ");
    expect(smt.sweptAsset).toBe("ES");
    expect(smt.nqMadeNewHigh).toBe(false);
    expect(smt.esMadeNewHigh).toBe(true);
    expect(smt.divergenceType).toContain("ES SWEPT HIGH, NQ HELD");
    expect(smt.nqSwingPoints).toBeDefined();
  });

  it("detects Bullish Swing-Pivot SMT (NQ Lower Low vs ES Higher Low) after price has already bounced", () => {
    // 10 aligned 5m bars: P1 low at idx 2, bounce at idx 5, P2 low at idx 7, bounce at idx 8-9
    const baseMs = Date.parse("2026-12-01T15:00:00.000Z");
    const nqPrices = [
      [27460, 27430], // 0
      [27440, 27415], // 1
      [27430, 27400], // 2: NQ Swing Low 1 = 27400
      [27445, 27410], // 3
      [27470, 27435], // 4: Bounce high 27470
      [27460, 27425], // 5
      [27435, 27405], // 6
      [27425, 27385], // 7: NQ Lower Low = 27385 (< 27400)
      [27455, 27410], // 8: Bounces away (confirms pivot 7)
      [27475, 27445]  // 9: Current price 27470 (well above LL 27385!)
    ];
    const esPrices = [
      [7410, 7400], // 0
      [7404, 7395], // 1
      [7401, 7388], // 2: ES Swing Low 1 = 7388
      [7406, 7393], // 3
      [7416, 7403], // 4: Bounce high 7416
      [7413, 7401], // 5
      [7408, 7396], // 6
      [7405, 7392], // 7: ES Higher Low = 7392 (> 7388!)
      [7414, 7400], // 8
      [7420, 7410]  // 9
    ];

    const mkBars = (arr: number[][]): OHLCVBar[] =>
      arr.map(([h, l], idx) => ({
        timestamp: new Date(baseMs + idx * 300_000).toISOString(),
        open: (h + l) / 2,
        high: h,
        low: l,
        close: h - 2,
        volume: 1000
      }));

    const smt = detectSwingPivotSMT(mkBars(nqPrices), mkBars(esPrices), 27470, 7418, 300);
    expect(smt).not.toBeNull();
    expect(smt!.hasDivergence).toBe(true);
    expect(smt!.direction).toBe("BULLISH");
    expect(smt!.divergenceType).toBe("BULLISH_SMT (NQ SWEPT LOW, ES HELD)");
    expect(smt!.nqSwingPoints?.[0].price).toBe(27400);
    expect(smt!.nqSwingPoints?.[1].price).toBe(27385);
    expect(smt!.nqSwingPoints?.[1].timeSec).toBeGreaterThan(smt!.nqSwingPoints![0].timeSec);
  });

  it("detects Bearish Swing-Pivot SMT (NQ Higher High vs ES Lower High)", () => {
    const baseMs = Date.parse("2026-12-01T15:00:00.000Z");
    const nqPrices = [
      [27430, 27400],
      [27470, 27435],
      [27515, 27480], // 2: NQ Swing High 1 = 27515
      [27490, 27455],
      [27470, 27440], // 4: Pullback low 27440
      [27495, 27465],
      [27520, 27490],
      [27544, 27505], // 7: NQ Higher High = 27544 (> 27515)
      [27505, 27475], // 8: Pullback confirms pivot
      [27485, 27445]
    ];
    const esPrices = [
      [7400, 7390],
      [7410, 7398],
      [7418.25, 7408], // 2: ES Swing High 1 = 7418.25
      [7412, 7401],
      [7404, 7394], // 4: Pullback low
      [7409, 7400],
      [7413, 7404],
      [7415.5, 7406], // 7: ES Lower High = 7415.5 (< 7418.25!)
      [7408, 7398],
      [7402, 7393]
    ];

    const mkBars = (arr: number[][]): OHLCVBar[] =>
      arr.map(([h, l], idx) => ({
        timestamp: new Date(baseMs + idx * 300_000).toISOString(),
        open: (h + l) / 2,
        high: h,
        low: l,
        close: l + 2,
        volume: 1000
      }));

    const smt = detectSwingPivotSMT(mkBars(nqPrices), mkBars(esPrices), 27450, 7395, 300);
    expect(smt).not.toBeNull();
    expect(smt!.hasDivergence).toBe(true);
    expect(smt!.direction).toBe("BEARISH");
    expect(smt!.divergenceType).toBe("BEARISH_SMT (NQ SWEPT HIGH, ES HELD)");
    expect(smt!.nqSwingPoints?.[0].price).toBe(27515);
    expect(smt!.nqSwingPoints?.[1].price).toBe(27544);
  });

  it("reports SYNCED (no divergence) when both or neither assets sweep", () => {
    // Inside range: NQ 21150 (between 21050 and 21250), ES 5925 (between 5900 and 5950)
    const mockEsData = {
      quote: { price: 5925 },
      intradayBars: [
        {
          timestamp: "2026-11-23T04:00:00.000Z",
          open: 5910,
          high: 5950,
          low: 5900,
          close: 5925,
          volume: 20000
        }
      ]
    };

    const { sessionMetrics } = computeSessionLevels(
      21150,
      mockDailyBars,
      mockNqIntradayBars,
      24.0,
      mockEsData,
      "2026-11-23"
    );

    const smt = sessionMetrics.smtDivergence;
    expect(smt).toBeDefined();
    if (!smt) throw new Error("smt is undefined");
    expect(smt.hasDivergence).toBe(false);
    expect(smt.direction).toBe("NEUTRAL");
    expect(smt.leadingAsset).toBe("NEUTRAL");
    expect(smt.sweptAsset).toBe("NONE");
    expect(smt.divergenceType).toBe("NONE (SYNCED)");
  });
});
