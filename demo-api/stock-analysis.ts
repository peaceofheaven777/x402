export interface Candle {
  timestamp: string;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

export interface AnalysisIndicators {
  returnPercent: number;
  ema20: number;
  ema50: number;
  rsi14: number;
  atr14: number;
  atrPercent: number;
  realizedVolatility20: number;
  drawdownFrom20DayHighPercent: number;
  relativeVolume20: number;
  support20: number;
  resistance20: number;
  trend: "bullish" | "bearish" | "neutral";
}

export interface RiskAssessment {
  score: number;
  level: "low" | "moderate" | "high" | "extreme";
  components: {
    volatility: number;
    drawdown: number;
    trend: number;
    volume: number;
  };
  flags: string[];
  reasons: string[];
}

export interface StockAnalysis {
  asOf: string;
  sampleSize: number;
  indicators: AnalysisIndicators;
  risk: RiskAssessment;
  methodologyVersion: "hoodgate-stock-risk-v1";
}

function finite(value: number, label: string): number {
  if (!Number.isFinite(value)) throw new Error(`${label} must be finite`);
  return value;
}

function round(value: number, digits = 4): number {
  return Number(value.toFixed(digits));
}

export function validateCandles(input: readonly Candle[]): Candle[] {
  if (input.length < 51) throw new Error("at least 51 candles are required");
  const seen = new Set<number>();
  const candles = input.map((candle, index) => {
    const timestamp = Date.parse(candle.timestamp);
    if (!Number.isFinite(timestamp)) throw new Error(`candle ${index} has an invalid timestamp`);
    if (seen.has(timestamp)) throw new Error(`candle ${index} has a duplicate timestamp`);
    seen.add(timestamp);
    const open = finite(candle.open, `candle ${index} open`);
    const high = finite(candle.high, `candle ${index} high`);
    const low = finite(candle.low, `candle ${index} low`);
    const close = finite(candle.close, `candle ${index} close`);
    const volume = finite(candle.volume, `candle ${index} volume`);
    if (open <= 0 || high <= 0 || low <= 0 || close <= 0 || volume < 0) {
      throw new Error(`candle ${index} contains an invalid non-positive market value`);
    }
    if (high < Math.max(open, close) || low > Math.min(open, close) || high < low) {
      throw new Error(`candle ${index} violates OHLC bounds`);
    }
    return { timestamp: new Date(timestamp).toISOString(), open, high, low, close, volume };
  });
  candles.sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));
  return candles;
}

export function exponentialMovingAverage(values: readonly number[], period: number): number {
  if (!Number.isInteger(period) || period < 2 || values.length < period) throw new Error("invalid EMA period or sample size");
  let ema = values.slice(0, period).reduce((sum, value) => sum + value, 0) / period;
  const multiplier = 2 / (period + 1);
  for (const value of values.slice(period)) ema = (value - ema) * multiplier + ema;
  return ema;
}

export function relativeStrengthIndex(values: readonly number[], period = 14): number {
  if (values.length <= period) throw new Error("insufficient values for RSI");
  let gains = 0;
  let losses = 0;
  for (let index = 1; index <= period; index += 1) {
    const change = values[index] - values[index - 1];
    gains += Math.max(change, 0);
    losses += Math.max(-change, 0);
  }
  let averageGain = gains / period;
  let averageLoss = losses / period;
  for (let index = period + 1; index < values.length; index += 1) {
    const change = values[index] - values[index - 1];
    averageGain = (averageGain * (period - 1) + Math.max(change, 0)) / period;
    averageLoss = (averageLoss * (period - 1) + Math.max(-change, 0)) / period;
  }
  if (averageLoss === 0) return averageGain === 0 ? 50 : 100;
  return 100 - 100 / (1 + averageGain / averageLoss);
}

export function averageTrueRange(candles: readonly Candle[], period = 14): number {
  if (candles.length <= period) throw new Error("insufficient candles for ATR");
  const ranges: number[] = [];
  for (let index = 1; index < candles.length; index += 1) {
    const current = candles[index];
    const previousClose = candles[index - 1].close;
    ranges.push(Math.max(current.high - current.low, Math.abs(current.high - previousClose), Math.abs(current.low - previousClose)));
  }
  let atr = ranges.slice(0, period).reduce((sum, value) => sum + value, 0) / period;
  for (const range of ranges.slice(period)) atr = (atr * (period - 1) + range) / period;
  return atr;
}

function realizedVolatility(closes: readonly number[], period = 20): number {
  const sample = closes.slice(-(period + 1));
  const returns = sample.slice(1).map((close, index) => Math.log(close / sample[index]));
  const mean = returns.reduce((sum, value) => sum + value, 0) / returns.length;
  const variance = returns.reduce((sum, value) => sum + (value - mean) ** 2, 0) / Math.max(1, returns.length - 1);
  return Math.sqrt(variance) * Math.sqrt(252) * 100;
}

function clampScore(value: number): number {
  return Math.round(Math.max(0, Math.min(100, value)));
}

export function analyzeCandles(input: readonly Candle[]): StockAnalysis {
  const candles = validateCandles(input);
  const closes = candles.map((candle) => candle.close);
  const latest = candles.at(-1)!;
  const previous = candles.at(-2)!;
  const recent20 = candles.slice(-20);
  const ema20 = exponentialMovingAverage(closes, 20);
  const ema50 = exponentialMovingAverage(closes, 50);
  const rsi14 = relativeStrengthIndex(closes, 14);
  const atr14 = averageTrueRange(candles, 14);
  const atrPercent = atr14 / latest.close * 100;
  const volatility = realizedVolatility(closes, 20);
  const high20 = Math.max(...recent20.map((candle) => candle.high));
  const support20 = Math.min(...recent20.map((candle) => candle.low));
  const averageVolume20 = recent20.reduce((sum, candle) => sum + candle.volume, 0) / recent20.length;
  const relativeVolume20 = averageVolume20 === 0 ? 0 : latest.volume / averageVolume20;
  const drawdown = (high20 - latest.close) / high20 * 100;
  const trend = latest.close > ema20 && ema20 > ema50
    ? "bullish"
    : latest.close < ema20 && ema20 < ema50 ? "bearish" : "neutral";

  const volatilityRisk = clampScore(atrPercent * 12 + volatility * 0.7);
  const drawdownRisk = clampScore(drawdown * 5);
  const trendRisk = trend === "bearish" ? 75 : trend === "neutral" ? 45 : 20;
  const volumeRisk = clampScore(Math.max(0, relativeVolume20 - 1) * 45);
  const score = clampScore(volatilityRisk * 0.4 + drawdownRisk * 0.25 + trendRisk * 0.25 + volumeRisk * 0.1);
  const flags: string[] = [];
  const reasons: string[] = [];
  if (atrPercent >= 4) { flags.push("elevated_intraday_volatility"); reasons.push("ATR is at least 4% of the latest close"); }
  if (volatility >= 60) { flags.push("elevated_realized_volatility"); reasons.push("Annualized 20-session realized volatility is at least 60%"); }
  if (drawdown >= 10) { flags.push("significant_drawdown"); reasons.push("Price is at least 10% below its 20-session high"); }
  if (trend === "bearish") { flags.push("bearish_trend"); reasons.push("Price is below EMA20 and EMA20 is below EMA50"); }
  if (relativeVolume20 >= 2) { flags.push("unusual_volume"); reasons.push("Latest volume is at least twice its 20-session average"); }
  if (flags.length === 0) reasons.push("No configured version-one risk threshold was breached");

  return {
    asOf: latest.timestamp,
    sampleSize: candles.length,
    indicators: {
      returnPercent: round((latest.close / previous.close - 1) * 100),
      ema20: round(ema20),
      ema50: round(ema50),
      rsi14: round(rsi14),
      atr14: round(atr14),
      atrPercent: round(atrPercent),
      realizedVolatility20: round(volatility),
      drawdownFrom20DayHighPercent: round(drawdown),
      relativeVolume20: round(relativeVolume20),
      support20: round(support20),
      resistance20: round(high20),
      trend,
    },
    risk: {
      score,
      level: score >= 80 ? "extreme" : score >= 60 ? "high" : score >= 35 ? "moderate" : "low",
      components: { volatility: volatilityRisk, drawdown: drawdownRisk, trend: trendRisk, volume: volumeRisk },
      flags,
      reasons,
    },
    methodologyVersion: "hoodgate-stock-risk-v1",
  };
}
