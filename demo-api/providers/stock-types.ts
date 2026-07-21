export interface MarketQuote {
  symbol: string;
  price: number;
  change: number;
  changePercent: number;
  volume: number;
  timestamp: string;
  source: "twelve_data" | "finnhub";
}

export interface Candle {
  timestamp: string;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

export interface CompanyProfile {
  symbol: string;
  name: string;
  exchange: string;
  sector: string;
  ipo: string;
  marketCap: number;
  source: "finnhub";
}

export interface NewsItem {
  timestamp: string;
  headline: string;
  summary: string;
  url: string;
  source: string;
  sentiment: "positive" | "negative" | "neutral";
}

export interface EarningsEvent {
  date: string;
  quarter: number;
  year: number;
  epsEstimate: number | null;
  epsActual: number | null;
  revenueEstimate: number | null;
  revenueActual: number | null;
}

export type ProviderResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: string; source: string };

export interface ProviderHealth {
  twelveData: "ok" | "degraded" | "error";
  finnhub: "ok" | "degraded" | "error";
}
