import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { listMarkets, normalizeSymbol } from "../markets.js";
import { analyzeCandles, type Candle, validateCandles } from "../stock-analysis.js";

function fixture(overrides?: (candle: Candle, index: number) => Candle): Candle[] {
  return Array.from({ length: 80 }, (_, index) => {
    const close = 100 + index * 0.5 + Math.sin(index / 3);
    const candle: Candle = {
      timestamp: new Date(Date.UTC(2026, 0, index + 1)).toISOString(),
      open: close - 0.25,
      high: close + 1,
      low: close - 1,
      close,
      volume: 1_000_000 + index * 1_000,
    };
    return overrides ? overrides(candle, index) : candle;
  });
}

describe("market registry", () => {
  it("whitelists the five initial Hoodgate markets", () => {
    assert.deepEqual(listMarkets().map((market) => market.symbol), ["NVDA", "AMD", "AAPL", "TSLA", "AMZN"]);
    assert.equal(normalizeSymbol(" nvda "), "NVDA");
    assert.equal(normalizeSymbol("MSFT"), null);
    assert.equal(normalizeSymbol(null), null);
  });
});

describe("deterministic stock analysis", () => {
  it("produces stable indicators and an explainable risk result", () => {
    const first = analyzeCandles(fixture());
    const second = analyzeCandles(fixture().reverse());

    assert.deepEqual(second, first);
    assert.equal(first.sampleSize, 80);
    assert.equal(first.indicators.trend, "bullish");
    assert.ok(first.indicators.ema20 > first.indicators.ema50);
    assert.ok(first.indicators.rsi14 >= 0 && first.indicators.rsi14 <= 100);
    assert.ok(first.risk.score >= 0 && first.risk.score <= 100);
    assert.equal(first.methodologyVersion, "hoodgate-stock-risk-v1");
    assert.ok(first.risk.reasons.length > 0);
  });

  it("flags bearish, volatile, high-volume conditions", () => {
    const candles = fixture((candle, index) => {
      if (index < 60) return candle;
      const close = Math.max(20, 130 - (index - 59) * 4);
      return {
        ...candle,
        open: close + 1,
        high: close + 8,
        low: Math.max(1, close - 8),
        close,
        volume: index === 79 ? 8_000_000 : 1_000_000,
      };
    });
    const result = analyzeCandles(candles);
    assert.equal(result.indicators.trend, "bearish");
    assert.ok(result.risk.flags.includes("bearish_trend"));
    assert.ok(result.risk.flags.includes("elevated_intraday_volatility"));
    assert.ok(result.risk.flags.includes("unusual_volume"));
  });

  it("rejects malformed or insufficient market data", () => {
    assert.throws(() => validateCandles(fixture().slice(0, 20)), /at least 51 candles/);
    const invalid = fixture();
    invalid[10] = { ...invalid[10], high: invalid[10].close - 1 };
    assert.throws(() => validateCandles(invalid), /OHLC bounds/);
  });
});
