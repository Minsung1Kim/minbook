import { OHLCVBar, MarketQuote, MacroIndicator, EconomicEvent, VolatilitySurface, MacroRegimeState } from "@/types/market";

export interface MacroDataResult {
  vix: MacroIndicator;
  us10y: MacroIndicator;
  dxy: MacroIndicator;
  volatilitySurface?: VolatilitySurface;
  macroRegime?: MacroRegimeState;
  qqqProxyQuote?: MarketQuote;
  nq5mBars?: OHLCVBar[];
  esData?: {
    quote: MarketQuote;
    dailyBars: OHLCVBar[];
    intradayBars: OHLCVBar[];
    intraday5mBars?: OHLCVBar[];
  };
  megaCaps: Array<{
    symbol: string;
    name: string;
    price: number;
    changePercent: number;
  }>;
  dealerGammaTilt: {
    regime: string;
    source: "DERIVED_HEURISTIC" | "MANUAL INPUT";
    note: string;
  };
}

export type ChartInterval = "1m" | "3m" | "5m" | "15m" | "1h" | "4h";

export interface MarketDataProvider {
  readonly name: string;
  isConfigured(): boolean;
  getQuote(symbol: string): Promise<MarketQuote>;
  getDailyBars(symbol: string, days?: number): Promise<OHLCVBar[]>;
  getIntradayBars(symbol: string, interval?: ChartInterval): Promise<OHLCVBar[]>;
  getMacroData(): Promise<MacroDataResult>;
  getEconomicEvents(): Promise<EconomicEvent[]>;
  clearCache?(): void;
}
