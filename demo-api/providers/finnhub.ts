import { profileCache, newsCache, earningsCache } from "./cache.js";
import type { CompanyProfile, NewsItem, EarningsEvent, ProviderResult } from "./stock-types.js";

const BASE = "https://finnhub.io/api/v1";
const KEY = () => process.env.FINNHUB_API_KEY || "";
const TIMEOUT_MS = 8_000;

async function getJson(path: string): Promise<unknown> {
  const url = `${BASE}${path}&token=${KEY()}`;
  const response = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!response.ok) throw new Error(`finnhub: ${response.status}`);
  return response.json();
}

function isoDate(raw: unknown): string {
  if (typeof raw === "string" && raw.length === 10) return `${raw}T00:00:00.000Z`;
  return String(raw ?? "");
}

export async function getProfile(symbol: string): Promise<ProviderResult<CompanyProfile>> {
  const cacheKey = `fh:profile:${symbol}`;
  const cached = profileCache.get<CompanyProfile>(cacheKey);
  if (cached) return { ok: true, data: cached };
  try {
    const raw = await getJson(`/stock/profile2?symbol=${encodeURIComponent(symbol)}`) as Record<string, unknown>;
    if (!raw || Object.keys(raw).length === 0) return { ok: false, error: "no profile data", source: "finnhub" };
    const profile: CompanyProfile = {
      symbol: String(raw.ticker ?? symbol),
      name: String(raw.name ?? ""),
      exchange: String(raw.exchange ?? ""),
      sector: String(raw.finnhubIndustry ?? ""),
      ipo: isoDate(raw.ipo),
      marketCap: Number(raw.marketCapitalization ?? 0) * 1_000_000,
      source: "finnhub",
    };
    profileCache.set(cacheKey, profile);
    return { ok: true, data: profile };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : "unknown error", source: "finnhub" };
  }
}

export async function getNews(symbol: string, count = 5): Promise<ProviderResult<NewsItem[]>> {
  const cacheKey = `fh:news:${symbol}:${count}`;
  const cached = newsCache.get<NewsItem[]>(cacheKey);
  if (cached) return { ok: true, data: cached };
  try {
    const raw = await getJson(`/company-news?symbol=${encodeURIComponent(symbol)}&from=${dateDaysAgo(7)}&to=${today()}`) as unknown[];
    if (!Array.isArray(raw)) return { ok: false, error: "unexpected response", source: "finnhub" };
    const items: NewsItem[] = (raw as Record<string, unknown>[]).slice(0, count).map((n) => ({
      timestamp: isoDate(n.datetime),
      headline: String(n.headline ?? ""),
      summary: String(n.summary ?? "").slice(0, 500),
      url: String(n.url ?? ""),
      source: String(n.source ?? "finnhub"),
      sentiment: parseSentiment(n.sentiment),
    }));
    newsCache.set(cacheKey, items);
    return { ok: true, data: items };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : "unknown error", source: "finnhub" };
  }
}

export async function getEarnings(symbol: string): Promise<ProviderResult<EarningsEvent[]>> {
  const cacheKey = `fh:earnings:${symbol}`;
  const cached = earningsCache.get<EarningsEvent[]>(cacheKey);
  if (cached) return { ok: true, data: cached };
  try {
    const raw = await getJson(`/calendar/earnings?symbol=${encodeURIComponent(symbol)}`) as Record<string, unknown>;
    const list = raw.earnings as Array<Record<string, unknown>> | undefined;
    if (!Array.isArray(list)) return { ok: false, error: "no earnings data", source: "finnhub" };
    const items: EarningsEvent[] = (list as Record<string, unknown>[]).slice(0, 8).map((e) => ({
      date: isoDate(e.date),
      quarter: Number(e.quarter ?? 0),
      year: Number(e.year ?? 0),
      epsEstimate: e.epsEstimate == null ? null : Number(e.epsEstimate),
      epsActual: e.epsActual == null ? null : Number(e.epsActual),
      revenueEstimate: e.revenueEstimate == null ? null : Number(e.revenueEstimate),
      revenueActual: e.revenueActual == null ? null : Number(e.revenueActual),
    }));
    earningsCache.set(cacheKey, items);
    return { ok: true, data: items };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : "unknown error", source: "finnhub" };
  }
}

function today(): string { return new Date().toISOString().slice(0, 10); }
function dateDaysAgo(days: number): string {
  const d = new Date(); d.setDate(d.getDate() - days); return d.toISOString().slice(0, 10);
}
function parseSentiment(raw: unknown): NewsItem["sentiment"] {
  if (typeof raw === "number") return raw >= 0.3 ? "positive" : raw <= -0.3 ? "negative" : "neutral";
  return "neutral";
}
