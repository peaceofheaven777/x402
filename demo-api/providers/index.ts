/**
 * Orchestrator — combines Twelve Data + Finnhub into a single intelligence service
 * with automatic degraded fallback.
 */
import * as twelvedata from "./twelve-data.js";
import * as finnhub from "./finnhub.js";
import type { MarketQuote, Candle, CompanyProfile, NewsItem, EarningsEvent, ProviderResult, ProviderHealth } from "./stock-types.js";

export type { MarketQuote, Candle, CompanyProfile, NewsItem, EarningsEvent, ProviderResult, ProviderHealth };

export async function getQuote(symbol: string): Promise<ProviderResult<MarketQuote>> {
  return twelvedata.getQuote(symbol);
}

export async function getCandles(symbol: string, interval?: "1h" | "1day"): Promise<ProviderResult<Candle[]>> {
  return twelvedata.getCandles(symbol, interval);
}

export async function getProfile(symbol: string): Promise<ProviderResult<CompanyProfile>> {
  return finnhub.getProfile(symbol);
}

export async function getNews(symbol: string, count?: number): Promise<ProviderResult<NewsItem[]>> {
  return finnhub.getNews(symbol, count);
}

export async function getEarnings(symbol: string): Promise<ProviderResult<EarningsEvent[]>> {
  return finnhub.getEarnings(symbol);
}

export async function getHealth(): Promise<ProviderHealth> {
  const [quoteResult, profileResult] = await Promise.allSettled([
    twelvedata.getQuote("AAPL"),
    finnhub.getProfile("AAPL"),
  ]);
  return {
    twelveData: quoteResult.status === "fulfilled" && quoteResult.value.ok ? "ok" : "degraded",
    finnhub: profileResult.status === "fulfilled" && profileResult.value.ok ? "ok" : "degraded",
  };
}
