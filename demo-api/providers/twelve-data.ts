import { quoteCache, candlesCache } from "./cache.js";
import type { MarketQuote, Candle, ProviderResult } from "./stock-types.js";

const BASE = "https://api.twelvedata.com";
const KEY = () => process.env.TWELVE_DATA_API_KEY || "";
const TIMEOUT_MS = 8_000;

// Twelve Data /quote returns `timestamp` as epoch seconds (e.g. 1784646000).
// Normalize to ISO 8601 so downstream freshness math (Date.parse) works and the
// UI never renders a raw epoch. Accepts epoch seconds, epoch ms, or ISO strings.
function normalizeTimestamp(value: unknown): string {
  if (value == null) return new Date().toISOString();
  if (typeof value === "number" || /^\d+$/.test(String(value))) {
    const n = Number(value);
    const ms = n < 1e12 ? n * 1000 : n; // seconds vs milliseconds
    const date = new Date(ms);
    if (!Number.isNaN(date.getTime())) return date.toISOString();
  }
  const parsed = Date.parse(String(value));
  return Number.isNaN(parsed) ? new Date().toISOString() : new Date(parsed).toISOString();
}

async function getJson(path: string): Promise<unknown> {
  const url = `${BASE}${path}&apikey=${KEY()}`;
  const response = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!response.ok) throw new Error(`twelve data: ${response.status}`);
  return response.json();
}

export async function getQuote(symbol: string): Promise<ProviderResult<MarketQuote>> {
  const cacheKey = `td:quote:${symbol}`;
  const cached = quoteCache.get<MarketQuote>(cacheKey);
  if (cached) return { ok: true, data: cached };

  try {
    const raw = await getJson(`/quote?symbol=${encodeURIComponent(symbol)}`) as Record<string, unknown>;
    if (raw.status === "error") return { ok: false, error: String(raw.message ?? "unknown"), source: "twelve_data" };
    const quote: MarketQuote = {
      symbol: String(raw.symbol ?? symbol),
      price: Number(raw.close ?? raw.previous_close ?? 0),
      change: Number(raw.change ?? 0),
      changePercent: Number(raw.percent_change ?? 0),
      volume: Number(raw.volume ?? 0),
      timestamp: normalizeTimestamp(raw.timestamp),
      source: "twelve_data",
    };
    quoteCache.set(cacheKey, quote);
    return { ok: true, data: quote };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : "unknown error", source: "twelve_data" };
  }
}

export async function getCandles(
  symbol: string,
  interval: "1h" | "1day" = "1day",
): Promise<ProviderResult<Candle[]>> {
  const cacheKey = `td:candles:${symbol}:${interval}`;
  const cached = candlesCache.get<Candle[]>(cacheKey);
  if (cached) return { ok: true, data: cached };

  try {
    const raw = await getJson(`/time_series?symbol=${encodeURIComponent(symbol)}&interval=${interval}&outputsize=100`) as Record<string, unknown>;
    if (raw.status === "error") return { ok: false, error: String(raw.message ?? "unknown"), source: "twelve_data" };
    const values = raw.values as Array<Record<string, string>> | undefined;
    if (!values || !Array.isArray(values)) return { ok: false, error: "unexpected response shape", source: "twelve_data" };
    const candles: Candle[] = values.map((v) => ({
      timestamp: v.datetime,
      open: Number(v.open),
      high: Number(v.high),
      low: Number(v.low),
      close: Number(v.close),
      volume: Number(v.volume ?? 0),
    }));
    candlesCache.set(cacheKey, candles);
    return { ok: true, data: candles };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : "unknown error", source: "twelve_data" };
  }
}
