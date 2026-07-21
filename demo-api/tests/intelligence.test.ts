import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { describe, it } from "node:test";
import { buildIntelligence, generateAiInsight, type IntelligenceProviders } from "../intelligence.js";
import type { Candle, CompanyProfile, MarketQuote, NewsItem, ProviderResult } from "../providers/stock-types.js";

const TEST_KEY = ["unit", "test", "credential"].join("-");

const candles: Candle[] = Array.from({ length: 80 }, (_, i) => {
  const close = 100 + i * .5;
  return { timestamp: new Date(Date.UTC(2026, 0, i + 1)).toISOString(), open: close - .2, high: close + 1, low: close - 1, close, volume: 1_000_000 + i * 1000 };
});
const quote: MarketQuote = { symbol: "NVDA", price: 139.5, change: 1.5, changePercent: 1.09, volume: 2_000_000, timestamp: "2026-07-21T15:00:00.000Z", source: "twelve_data" };
const profile: CompanyProfile = { symbol: "NVDA", name: "NVIDIA", exchange: "NASDAQ", sector: "Technology", ipo: "1999-01-22T00:00:00.000Z", marketCap: 1, source: "finnhub" };
const news: NewsItem[] = [{ timestamp: "2026-07-21T00:00:00.000Z", headline: "Test headline", summary: "Known fact", url: "https://example.test/news", source: "wire", sentiment: "neutral" }];
const ok = <T>(data: T): ProviderResult<T> => ({ ok: true, data });
const providers: IntelligenceProviders = { getQuote: async () => ok(quote), getCandles: async () => ok(candles), getProfile: async () => ok(profile), getNews: async () => ok(news) };

function keys(value: object) { return Object.keys(value).sort(); }

describe("tiered intelligence reports", () => {
  it("returns exact snapshot fields and stable identifiers", async () => {
    const report = await buildIntelligence("NVDA", "snapshot", { providers, now: () => new Date("2026-07-21T15:00:10.000Z") });
    assert.deepEqual(keys(report), ["asOf","dataQuality","disclaimer","freshness","inputHash","paid","provenance","quote","reportId","ticker"].sort());
    assert.equal(report.quote.price, 139.5);
    assert.equal(report.reportId, `hgr_${report.inputHash.slice(0, 16)}`);
    assert.equal(report.inputHash, createHash("sha256").update(JSON.stringify({ ticker: "NVDA", tier: "snapshot", quote })).digest("hex"));
    assert.deepEqual(report.provenance.map((p: { provider: string }) => p.provider), ["twelve_data"]);
  });

  it("adds deterministic analysis/profile only for analysis", async () => {
    const report = await buildIntelligence("NVDA", "analysis", { providers });
    assert.ok(report.indicators && report.risk && report.company);
    assert.equal("news" in report, false);
    assert.equal("aiInsight" in report, false);
    assert.equal(report.methodologyVersion, "hoodgate-stock-risk-v1");
  });

  it("adds news and validated AI only for insight", async () => {
    const llmFetch: typeof fetch = async () => new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ summary: "Based on supplied facts.", bullCase: "Trend remains bullish.", bearCase: "Volatility can rise.", keyRisks: ["Drawdown"], invalidationConditions: ["Trend turns bearish"], confidence: "medium" }) } }] }), { status: 200 });
    const report = await buildIntelligence("NVDA", "insight", { providers, llm: { apiKey: TEST_KEY, model: "mock", fetch: llmFetch } });
    assert.equal(report.news?.length, 1);
    assert.equal(report.aiInsight?.confidence, "medium");
    assert.equal(report.dataQuality, "full");
  });

  it("degrades safely when context or LLM is unavailable", async () => {
    const degraded: IntelligenceProviders = { ...providers, getProfile: async () => ({ ok: false, source: "finnhub", error: "down" }), getNews: async () => ({ ok: false, source: "finnhub", error: "down" }) };
    const report = await buildIntelligence("NVDA", "insight", { providers: degraded });
    assert.equal(report.dataQuality, "degraded");
    assert.equal(report.aiInsight, undefined);
    assert.deepEqual(report.unavailable, ["company", "news", "aiInsight"]);
  });

  it("aborts when primary data required by the tier fails", async () => {
    const broken = { ...providers, getCandles: async () => ({ ok: false, source: "twelve_data", error: "down" } as const) };
    await assert.rejects(buildIntelligence("NVDA", "analysis", { providers: broken }), /primary market data unavailable/);
  });
});

describe("strict JSON LLM guard", () => {
  it("rejects markdown, extra keys, wrong types, and unsupported confidence", async () => {
    const bad = [
      "```json\n{}\n```",
      JSON.stringify({ summary: "x", bullCase: "x", bearCase: "x", keyRisks: [], invalidationConditions: [], confidence: "high", extra: true }),
      JSON.stringify({ summary: "x", bullCase: "x", bearCase: "x", keyRisks: "x", invalidationConditions: [], confidence: "medium" }),
      JSON.stringify({ summary: "x", bullCase: "x", bearCase: "x", keyRisks: [], invalidationConditions: [], confidence: "certain" }),
    ];
    for (const content of bad) {
      const mock: typeof fetch = async () => new Response(JSON.stringify({ choices: [{ message: { content } }] }), { status: 200 });
      assert.equal(await generateAiInsight({ facts: {} }, { apiKey: TEST_KEY, model: "x", fetch: mock }), undefined);
    }
  });

  it("returns a typed insight for strict, valid JSON", async () => {
    const good = JSON.stringify({ summary: "s", bullCase: "b", bearCase: "z", keyRisks: ["r"], invalidationConditions: ["c"], confidence: "low" });
    const mock: typeof fetch = async () => new Response(JSON.stringify({ choices: [{ message: { content: good } }] }), { status: 200 });
    const insight = await generateAiInsight({ facts: {} }, { apiKey: TEST_KEY, model: "x", fetch: mock });
    assert.equal(insight?.confidence, "low");
    assert.deepEqual(insight?.keyRisks, ["r"]);
  });
});
