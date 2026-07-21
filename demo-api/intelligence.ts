import { createHash } from "node:crypto";
import { analyzeCandles } from "./stock-analysis.js";
import * as stockProviders from "./providers/index.js";
import type { Candle, CompanyProfile, MarketQuote, NewsItem, ProviderResult } from "./providers/stock-types.js";
import type { SupportedSymbol } from "./markets.js";

export type IntelligenceTier = "snapshot" | "analysis" | "insight";
export interface IntelligenceProviders {
  getQuote(symbol: string): Promise<ProviderResult<MarketQuote>>;
  getCandles(symbol: string, interval?: "1h" | "1day"): Promise<ProviderResult<Candle[]>>;
  getProfile(symbol: string): Promise<ProviderResult<CompanyProfile>>;
  getNews(symbol: string, count?: number): Promise<ProviderResult<NewsItem[]>>;
}
export interface AiInsight { summary: string; bullCase: string; bearCase: string; keyRisks: string[]; invalidationConditions: string[]; confidence: "low" | "medium"; }
export interface LlmOptions { apiKey: string; model: string; fetch?: typeof fetch; baseUrl?: string; }
export interface Provenance { provider: string; datasets: string[]; asOf: string; }
export interface IntelligenceReport {
  ticker: SupportedSymbol; asOf: string; quote: MarketQuote; paid: string; dataQuality: "full" | "degraded";
  freshness: { generatedAt: string; quoteAgeSeconds: number; stale: boolean };
  provenance: Provenance[]; inputHash: string; reportId: string; disclaimer: string;
  indicators?: ReturnType<typeof analyzeCandles>["indicators"];
  risk?: ReturnType<typeof analyzeCandles>["risk"];
  sampleSize?: number; methodologyVersion?: string; company?: CompanyProfile; news?: NewsItem[]; aiInsight?: AiInsight; unavailable?: string[];
}

const prices: Record<IntelligenceTier, string> = { snapshot: "0.01 MockUSDG", analysis: "0.05 MockUSDG", insight: "0.10 MockUSDG" };
const aiKeys = ["summary", "bullCase", "bearCase", "keyRisks", "invalidationConditions", "confidence"].sort();

export async function generateAiInsight(input: unknown, options: LlmOptions): Promise<AiInsight | undefined> {
  try {
    const response = await (options.fetch ?? fetch)(`${options.baseUrl ?? "https://api.openai.com/v1"}/chat/completions`, {
      method: "POST", signal: AbortSignal.timeout(10_000),
      headers: { "content-type": "application/json", authorization: `Bearer ${options.apiKey}` },
      body: JSON.stringify({ model: options.model, temperature: 0, response_format: { type: "json_object" }, messages: [
        { role: "system", content: "Return one strict JSON object with exactly: summary, bullCase, bearCase, keyRisks, invalidationConditions, confidence. Use only supplied facts. confidence is low or medium; never high. No markdown." },
        { role: "user", content: JSON.stringify(input) },
      ] }),
    });
    if (!response.ok) return undefined;
    const outer = await response.json() as any;
    const content = outer?.choices?.[0]?.message?.content;
    if (typeof content !== "string" || content.trim() !== content || content.startsWith("```")) return undefined;
    const value = JSON.parse(content) as Record<string, unknown>;
    if (!value || Array.isArray(value) || Object.keys(value).sort().join() !== aiKeys.join()) return undefined;
    if (!["summary", "bullCase", "bearCase"].every((key) => typeof value[key] === "string" && (value[key] as string).length <= 2000)) return undefined;
    if (!["keyRisks", "invalidationConditions"].every((key) => Array.isArray(value[key]) && (value[key] as unknown[]).every((item) => typeof item === "string"))) return undefined;
    if (value.confidence !== "low" && value.confidence !== "medium") return undefined;
    return value as unknown as AiInsight;
  } catch { return undefined; }
}

export async function buildIntelligence(symbol: SupportedSymbol, tier: IntelligenceTier, options: { providers?: IntelligenceProviders; llm?: LlmOptions; now?: () => Date } = {}): Promise<IntelligenceReport> {
  const providers = options.providers ?? stockProviders;
  const needAnalysis = tier !== "snapshot";
  const [quoteResult, candlesResult, profileResult, newsResult] = await Promise.all([
    providers.getQuote(symbol),
    needAnalysis ? providers.getCandles(symbol, "1day") : Promise.resolve(null),
    needAnalysis ? providers.getProfile(symbol) : Promise.resolve(null),
    tier === "insight" ? providers.getNews(symbol, 5) : Promise.resolve(null),
  ]);
  if (!quoteResult.ok || (needAnalysis && (!candlesResult || !candlesResult.ok))) throw new Error("primary market data unavailable");
  const quote = quoteResult.data;
  const input: Record<string, unknown> = { ticker: symbol, tier, quote };
  let analysis: ReturnType<typeof analyzeCandles> | undefined;
  if (candlesResult?.ok) { analysis = analyzeCandles(candlesResult.data); input.candles = candlesResult.data; }
  if (profileResult?.ok) input.company = profileResult.data;
  if (newsResult?.ok) input.news = newsResult.data;
  const inputHash = createHash("sha256").update(JSON.stringify(input)).digest("hex");
  const generatedAt = (options.now?.() ?? new Date()).toISOString();
  const quoteAgeSeconds = Math.max(0, Math.floor((Date.parse(generatedAt) - Date.parse(quote.timestamp)) / 1000));
  const unavailable: string[] = [];
  if (needAnalysis && !profileResult?.ok) unavailable.push("company");
  if (tier === "insight" && !newsResult?.ok) unavailable.push("news");
  let aiInsight: AiInsight | undefined;
  if (tier === "insight" && newsResult?.ok && options.llm) aiInsight = await generateAiInsight({ facts: input }, options.llm);
  if (tier === "insight" && !aiInsight) unavailable.push("aiInsight");
  const provenance: Provenance[] = [{ provider: "twelve_data", datasets: needAnalysis ? ["quote", "daily_candles"] : ["quote"], asOf: quote.timestamp }];
  if (profileResult?.ok || newsResult?.ok) provenance.push({ provider: "finnhub", datasets: [...(profileResult?.ok ? ["company_profile"] : []), ...(newsResult?.ok ? ["company_news"] : [])], asOf: generatedAt });
  const report: IntelligenceReport = { ticker: symbol, asOf: quote.timestamp, quote, paid: prices[tier], dataQuality: unavailable.length ? "degraded" : "full", freshness: { generatedAt, quoteAgeSeconds, stale: quoteAgeSeconds > 900 }, provenance, inputHash, reportId: `hgr_${inputHash.slice(0, 16)}`, disclaimer: "Informational analysis only. Not investment advice." };
  if (analysis) Object.assign(report, { indicators: analysis.indicators, risk: analysis.risk, sampleSize: analysis.sampleSize, methodologyVersion: analysis.methodologyVersion });
  if (profileResult?.ok) report.company = profileResult.data;
  if (newsResult?.ok) report.news = newsResult.data;
  if (aiInsight) report.aiInsight = aiInsight;
  if (unavailable.length) report.unavailable = unavailable;
  return report;
}
