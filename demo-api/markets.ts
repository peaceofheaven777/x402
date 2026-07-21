export const SUPPORTED_MARKETS = {
  NVDA: { symbol: "NVDA", name: "NVIDIA Corporation", exchange: "NASDAQ", sector: "Technology", timezone: "America/New_York" },
  AMD: { symbol: "AMD", name: "Advanced Micro Devices, Inc.", exchange: "NASDAQ", sector: "Technology", timezone: "America/New_York" },
  AAPL: { symbol: "AAPL", name: "Apple Inc.", exchange: "NASDAQ", sector: "Technology", timezone: "America/New_York" },
  TSLA: { symbol: "TSLA", name: "Tesla, Inc.", exchange: "NASDAQ", sector: "Consumer Cyclical", timezone: "America/New_York" },
  AMZN: { symbol: "AMZN", name: "Amazon.com, Inc.", exchange: "NASDAQ", sector: "Consumer Cyclical", timezone: "America/New_York" },
} as const;

export type SupportedSymbol = keyof typeof SUPPORTED_MARKETS;
export type MarketDefinition = (typeof SUPPORTED_MARKETS)[SupportedSymbol];

export function normalizeSymbol(input: unknown): SupportedSymbol | null {
  if (typeof input !== "string") return null;
  const symbol = input.trim().toUpperCase();
  return Object.prototype.hasOwnProperty.call(SUPPORTED_MARKETS, symbol)
    ? symbol as SupportedSymbol
    : null;
}

export function listMarkets(): MarketDefinition[] {
  return Object.values(SUPPORTED_MARKETS);
}
