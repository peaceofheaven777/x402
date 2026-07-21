import express, { type NextFunction, type Request, type Response } from "express";
import path from "node:path";
import { enforceServerPaymentRequirements } from "./payment-policy.js";
import { listMarkets, normalizeSymbol, type SupportedSymbol } from "./markets.js";
import { buildIntelligence, type IntelligenceTier, type LlmOptions } from "./intelligence.js";

const PORT = Number.parseInt(process.env.PORT || "3005", 10);
const HOST = process.env.HOST || "127.0.0.1";
const FACILITATOR = process.env.FACILITATOR_URL || "http://localhost:3001";
const RESOURCE_URL_BASE = process.env.PUBLIC_URL || `http://localhost:${PORT}`;
const USDG_ADDRESS = process.env.MOCK_USDG_ADDRESS || "0xdDC7e17D6c06F8c5126b65fc9164481D87e6edE4";
const FACILITATOR_ADDRESS = process.env.FACILITATOR_ADDRESS || "0xb3D0265a0e9Ab5C4B39c5E7735958572BE16E985";
const NETWORK = "eip155:46630";
const FACILITATOR_VERIFY_TIMEOUT_MS = Number.parseInt(process.env.FACILITATOR_VERIFY_TIMEOUT_MS || "10000", 10);
const FACILITATOR_SETTLE_TIMEOUT_MS = Number.parseInt(process.env.FACILITATOR_SETTLE_TIMEOUT_MS || "25000", 10);
const RATE_LIMIT_WINDOW_MS = Number.parseInt(process.env.RATE_LIMIT_WINDOW_MS || "60000", 10);
const RATE_LIMIT_MAX = Number.parseInt(process.env.RATE_LIMIT_MAX || "30", 10);
const TRUST_PROXY_HOPS = Number.parseInt(process.env.TRUST_PROXY_HOPS || "1", 10);
const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
const ASSET_VERSION = "20260722-2";

if (!ADDRESS_RE.test(USDG_ADDRESS)) throw new Error("MOCK_USDG_ADDRESS must be a valid EVM address");
if (!ADDRESS_RE.test(FACILITATOR_ADDRESS)) throw new Error("FACILITATOR_ADDRESS must be a valid EVM address");

const TIERS: readonly IntelligenceTier[] = ["snapshot", "analysis", "insight"];
const TIER_ATOMIC: Record<IntelligenceTier, string> = { snapshot: "10000", analysis: "50000", insight: "100000" };
const TIER_DISPLAY: Record<IntelligenceTier, string> = { snapshot: "0.01 MockUSDG", analysis: "0.05 MockUSDG", insight: "0.10 MockUSDG" };
const TIER_LABEL: Record<IntelligenceTier, string> = { snapshot: "Snapshot — live quote", analysis: "Analysis — quote + risk model", insight: "Insight — analysis + news + AI" };

function llmOptions(): LlmOptions | undefined {
  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey) return undefined;
  return { apiKey, model: process.env.OPENAI_MODEL || "gpt-4o-mini", baseUrl: process.env.OPENAI_BASE_URL || undefined };
}

const app = express();
app.disable("x-powered-by");
app.set("trust proxy", TRUST_PROXY_HOPS);

const securityHeaders = (_req: Request, res: Response, next: NextFunction) => {
  res.setHeader("Content-Security-Policy", [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self'",
    "img-src 'self' data:",
    "font-src 'self'",
    "connect-src 'self' https://rpc.testnet.chain.robinhood.com",
    "object-src 'none'",
    "base-uri 'none'",
    "frame-ancestors 'none'",
    "form-action 'self'",
    "upgrade-insecure-requests",
  ].join("; "));
  res.setHeader("Strict-Transport-Security", "max-age=63072000; includeSubDomains; preload");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=(), payment=()");
  res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
  res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
  next();
};
app.use(securityHeaders);

app.use(express.json({ limit: "16kb", type: "application/json" }));

interface RateEntry { count: number; resetAt: number }
const rateEntries = new Map<string, RateEntry>();
function apiRateLimit(req: Request, res: Response, next: NextFunction) {
  const now = Date.now();
  const key = req.ip || req.socket.remoteAddress || "unknown";
  const prior = rateEntries.get(key);
  const entry = !prior || prior.resetAt <= now
    ? { count: 1, resetAt: now + RATE_LIMIT_WINDOW_MS }
    : { count: prior.count + 1, resetAt: prior.resetAt };
  rateEntries.set(key, entry);
  res.setHeader("RateLimit-Limit", String(RATE_LIMIT_MAX));
  res.setHeader("RateLimit-Remaining", String(Math.max(0, RATE_LIMIT_MAX - entry.count)));
  res.setHeader("RateLimit-Reset", String(Math.max(1, Math.ceil((entry.resetAt - now) / 1000))));
  if (entry.count > RATE_LIMIT_MAX) {
    res.setHeader("Retry-After", String(Math.max(1, Math.ceil((entry.resetAt - now) / 1000))));
    return res.status(429).json({ x402Version: 2, error: "too many requests; retry after the current rate-limit window" });
  }
  next();
}
const rateSweep = setInterval(() => {
  const now = Date.now();
  for (const [key, entry] of rateEntries) if (entry.resetAt <= now) rateEntries.delete(key);
}, RATE_LIMIT_WINDOW_MS);
rateSweep.unref();

function paymentRequirements(tier: IntelligenceTier) {
  return {
    scheme: "exact",
    network: NETWORK,
    amount: TIER_ATOMIC[tier],
    asset: USDG_ADDRESS,
    payTo: FACILITATOR_ADDRESS,
    maxTimeoutSeconds: 60,
    extra: { name: "USDG", version: "2" },
  };
}

function paymentRequired(tier: IntelligenceTier, error = "PAYMENT-SIGNATURE header is required") {
  return {
    x402Version: 2,
    error,
    resource: {
      url: `${RESOURCE_URL_BASE}/api/v1/intelligence`,
      description: `Stock ${tier} intelligence report`,
      mimeType: "application/json",
      serviceName: "hoodgate stock intelligence",
      tags: ["stocks", "intelligence", tier],
    },
    accepts: [paymentRequirements(tier)],
    extensions: {},
  };
}

function setPaymentRequiredHeader(res: Response, tier: IntelligenceTier, error?: string) {
  const challenge = paymentRequired(tier, error);
  res.setHeader("PAYMENT-REQUIRED", Buffer.from(JSON.stringify(challenge)).toString("base64"));
  return challenge;
}

function setPaymentResponse(res: Response, settlement: Record<string, unknown>) {
  const encoded = Buffer.from(JSON.stringify(settlement)).toString("base64");
  res.setHeader("PAYMENT-RESPONSE", encoded);
  res.setHeader("X-PAYMENT-RESPONSE", encoded);
}

async function callFacilitator(endpoint: "verify" | "settle", body: unknown) {
  const timeout = endpoint === "verify" ? FACILITATOR_VERIFY_TIMEOUT_MS : FACILITATOR_SETTLE_TIMEOUT_MS;
  const response = await fetch(`${FACILITATOR}/${endpoint}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeout),
  });
  const data = await response.json() as Record<string, unknown>;
  if (!response.ok && response.status >= 500) throw new Error(`facilitator ${endpoint} returned ${response.status}`);
  return data;
}

function normalizeTier(input: unknown): IntelligenceTier | null {
  return typeof input === "string" && (TIERS as readonly string[]).includes(input) ? input as IntelligenceTier : null;
}

app.get("/api/v1/markets", (_req, res) => {
  const markets = listMarkets().map((m) => ({ symbol: m.symbol, name: m.name, exchange: m.exchange, sector: m.sector }));
  res.setHeader("Cache-Control", "no-cache, must-revalidate");
  return res.json({ markets });
});

app.get("/api/v1/markets/:ticker", (req, res) => {
  const symbol = normalizeSymbol(req.params.ticker);
  if (!symbol) return res.status(404).json({ error: "unsupported ticker" });
  const market = listMarkets().find((m) => m.symbol === symbol);
  res.setHeader("Cache-Control", "no-cache, must-revalidate");
  return res.json({ market });
});

app.post("/api/v1/intelligence", apiRateLimit, async (req, res) => {
  const tier = normalizeTier(req.body?.tier);
  if (!tier) return res.status(400).json({ x402Version: 2, error: "invalid or missing tier; use snapshot, analysis, or insight" });
  const symbol = normalizeSymbol(req.body?.ticker) as SupportedSymbol | null;
  if (!symbol) return res.status(400).json({ x402Version: 2, error: "invalid or unsupported ticker" });

  const payHeader = (req.headers["payment-signature"] || req.headers["x-payment"]) as string | undefined;
  if (!payHeader) {
    setPaymentRequiredHeader(res, tier);
    return res.status(402).json(paymentRequired(tier));
  }

  let paymentPayload: any;
  try {
    paymentPayload = JSON.parse(Buffer.from(payHeader, "base64").toString("utf8"));
  } catch {
    setPaymentRequiredHeader(res, tier, "malformed PAYMENT-SIGNATURE header");
    return res.status(400).json({ x402Version: 2, error: "malformed PAYMENT-SIGNATURE header" });
  }
  if (paymentPayload?.x402Version !== 2 || typeof paymentPayload?.payload !== "object") {
    setPaymentRequiredHeader(res, tier, "invalid x402 v2 payment payload");
    return res.status(400).json({ x402Version: 2, error: "invalid x402 v2 payment payload" });
  }

  const requirements = enforceServerPaymentRequirements(paymentRequirements(tier), paymentPayload.accepted);
  const facilitatorBody = { x402Version: 2, paymentPayload, paymentRequirements: requirements };

  let verification: any;
  try {
    verification = await callFacilitator("verify", facilitatorBody);
  } catch (error) {
    const detail = error instanceof Error ? error.message : "unknown error";
    return res.status(502).json({ x402Version: 2, error: "facilitator verification unavailable", detail });
  }
  if (!verification.isValid) {
    return send402Settlement(res, tier, `Payment verification failed: ${verification.invalidReason || "unknown"}`);
  }

  // Goods-before-charge: build the full report (data + optional AI) before settling.
  let report: Record<string, unknown>;
  try {
    report = await buildIntelligence(symbol, tier, { llm: llmOptions() }) as unknown as Record<string, unknown>;
  } catch (error) {
    const detail = error instanceof Error ? error.message : "unknown error";
    return res.status(502).json({ x402Version: 2, error: "market data unavailable; payment was not settled and is safe to retry", detail });
  }

  let settlement: any;
  try {
    settlement = await callFacilitator("settle", facilitatorBody);
  } catch (error) {
    const detail = error instanceof Error ? error.message : "unknown error";
    setPaymentResponse(res, { success: false, transaction: "", network: requirements.network, errorReason: detail });
    setPaymentRequiredHeader(res, tier, "settlement service unavailable");
    return res.status(502).json({ x402Version: 2, error: "settlement service unavailable", detail });
  }

  const settlementResponse = {
    success: Boolean(settlement.success),
    transaction: settlement.transaction || "",
    network: settlement.network || requirements.network,
    payer: settlement.payer,
    errorReason: settlement.errorReason,
  };
  setPaymentResponse(res, settlementResponse);

  if (!settlementResponse.success) {
    setPaymentRequiredHeader(res, tier, `Settlement failed: ${settlementResponse.errorReason || "unknown"}`);
    return res.status(402).json({ x402Version: 2, error: `Settlement failed: ${settlementResponse.errorReason || "unknown"}`, accepts: [paymentRequirements(tier)] });
  }

  report.paid = TIER_DISPLAY[tier];
  report.settlement = settlementResponse;
  return res.json(report);
});

function send402Settlement(res: Response, tier: IntelligenceTier, error: string) {
  setPaymentRequiredHeader(res, tier, error);
  return res.status(402).json(paymentRequired(tier, error));
}

app.all("/api/v1/intelligence", (_req, res) => {
  res.setHeader("Allow", "POST");
  return res.status(405).json({ error: "method not allowed; use POST" });
});

const staticDir = path.join(process.cwd(), "dist");
function sendStaticAsset(file: "client.js" | "site.css", contentType: string) {
  return (_req: Request, res: Response) => {
    res.setHeader("Cache-Control", "no-cache, must-revalidate");
    res.type(contentType).sendFile(path.join(staticDir, file));
  };
}
app.get("/client.js", sendStaticAsset("client.js", "application/javascript"));
app.get("/site.css", sendStaticAsset("site.css", "text/css"));

const FAVICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="12" fill="#e8e8e3"/><path d="M13 45V19h8v9h22v-9h8v26h-8v-10H21v10z" fill="#080807"/><path d="M25 23l7-7 7 7" fill="none" stroke="#71865f" stroke-width="4"/></svg>`;
const OG_SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="630" viewBox="0 0 1200 630"><rect width="1200" height="630" fill="#080807"/><path d="M0 105H1200M0 210H1200M0 315H1200M0 420H1200M0 525H1200M200 0V630M400 0V630M600 0V630M800 0V630M1000 0V630" stroke="#e8e8e3" stroke-opacity=".045"/><g transform="translate(76 68)"><rect width="58" height="58" fill="#e8e8e3"/><path d="M12 43V15h7v10h20V15h7v28h-7V32H19v11z" fill="#080807"/><path d="M23 20l6-6 6 6" fill="none" stroke="#71865f" stroke-width="3"/></g><text x="154" y="108" fill="#e8e8e3" font-family="Arial,sans-serif" font-size="34" font-weight="600">hoodgate</text><text x="78" y="278" fill="#e8e8e3" font-family="Arial,sans-serif" font-size="86" font-weight="500" letter-spacing="-4">Signal, not subscription.</text><text x="82" y="340" fill="#a6a29d" font-family="monospace" font-size="22" letter-spacing="3">X402 V2 STOCK INTELLIGENCE GATEWAY</text><path d="M82 472L193 444 298 458 411 405 524 426 637 362 750 380 863 309 976 326 1117 242" fill="none" stroke="#9fb98a" stroke-width="4"/><g stroke="#a6a29d" stroke-width="3"><path d="M193 402v84m-9-56h18v31h-18zM411 365v78m-9-49h18v31h-18zM637 320v79m-9-51h18v32h-18zM863 269v78m-9-47h18v29h-18zM1070 226v72m-9-48h18v31h-18z"/></g><text x="82" y="572" fill="#817b74" font-family="monospace" font-size="18">ROBINHOOD CHAIN TESTNET  /  MOCKUSDG  /  PAY PER REPORT</text></svg>`;
function sendSvg(source: string) {
  return (_req: Request, res: Response) => {
    res.setHeader("Cache-Control", "public, max-age=86400");
    res.type("image/svg+xml").send(source);
  };
}
app.get("/favicon.svg", sendSvg(FAVICON_SVG));
app.get("/og.svg", sendSvg(OG_SVG));

function marketOptions() {
  return listMarkets().map((m) => `<option value="${m.symbol}">${m.symbol} · ${m.name}</option>`).join("");
}
function tierOptions() {
  return TIERS.map((t) => `<option value="${t}"${t === "analysis" ? " selected" : ""}>${TIER_LABEL[t]} · ${TIER_DISPLAY[t]}</option>`).join("");
}
function marketListRows() {
  const markets = listMarkets();
  const total = String(markets.length).padStart(2, "0");
  return markets.map((m, i) => {
    const idx = String(i + 1).padStart(2, "0");
    return `<li><span class="mk-index">${idx} / ${total}</span>${marketLogo(m.symbol)}<div class="mk-name"><b>${m.symbol}</b><em>${m.name}</em></div><span class="mk-meta">${m.sector} · <span class="mk-live">LIVE</span></span></li>`;
  }).join("");
}

function marketLogo(symbol: SupportedSymbol): string {
  const paths: Record<SupportedSymbol, string> = {
    NVDA: `<path d="M7 21c5-8 14-11 22-6-5 0-9 2-11 6 3-2 7-2 10 1-5 6-15 6-21-1m11 0c2 1 3 3 2 5-2 1-5 0-5-2 0-1 1-2 3-3"/>`,
    AMD: `<path d="M8 9h10l4 4h-7v7l-4-4v-3H8zm13 12h7V11h-7l4 4v2z"/>`,
    AAPL: `<path d="M22 17c0-4 3-6 5-7-2-3-5-3-7-2-2 1-3 1-5 0-3-1-7 1-8 5-2 5 1 12 4 16 2 3 4 3 7 1 2-1 4-1 6 0 3 1 5 0 7-3-3-1-5-4-5-7m-2-12c0-3 2-5 5-6 0 3-2 5-5 6"/>`,
    TSLA: `<path d="M6 9c8-3 20-3 28 0l-2 5c-4-1-7-2-10-2v20l-2 3-2-3V12c-3 0-6 1-10 2zm7 7c2-1 4-1 5-1m4 0c2 0 4 0 5 1"/>`,
    AMZN: `<path d="M9 25c6 4 15 5 22 0M25 23l6 2-3 5M15 21c0-5 1-9 6-9 4 0 6 2 6 6v5h-5v-2c-2 3-7 3-7-1 0-4 4-5 7-5"/>`,
  };
  return `<svg class="mk-logo" viewBox="0 0 40 40" aria-label="${symbol} original mark" role="img" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="square" stroke-linejoin="round">${paths[symbol]}</svg>`;
}

const ICON_SPRITE = `<svg class="svg-sprite" width="0" height="0" aria-hidden="true" focusable="false"><defs><symbol id="i-arrow-e" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M4 12h14M12 6l6 6-6 6"/></symbol><symbol id="i-arrow-se" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M7 7l10 10M17 9v8H9"/></symbol><symbol id="i-arrow-ne" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M7 17L17 7M9 7h8v8"/></symbol><symbol id="i-close" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M5 5l14 14M19 5L5 19"/></symbol><symbol id="i-wallet" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6"><path d="M4 7h15v12H4zM4 7l3-3h10v3m-3 5h7v4h-7z"/></symbol></defs></svg>`;
const BRAND_MARK = `<svg class="brand-svg" viewBox="0 0 36 36" aria-hidden="true"><path d="M7 27V9h5v6h12V9h5v18h-5v-7H12v7z"/><path d="M14 12l4-4 4 4"/></svg>`;
function icon(id: string, cls: string): string {
  return `<svg class="icon ${cls}" aria-hidden="true" focusable="false"><use href="#${id}"/></svg>`;
}

function pageHtml() {
  const asset = USDG_ADDRESS;
  const payee = FACILITATOR_ADDRESS;
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="description" content="Pay-per-report stock intelligence over x402 v2 on Robinhood Chain testnet: mint MockUSDG, sign an EIP-3009 authorization, settle on-chain, and receive a provenance-tagged quote, risk model, and AI insight.">
  <meta name="theme-color" content="#05070a">
  <meta property="og:title" content="hoodgate · x402 stock intelligence gateway">
  <meta property="og:description" content="A working HTTP 402 payment flow gating tiered equity intelligence: quote, deterministic risk model, and guarded AI insight.">
  <meta property="og:type" content="website">
  <meta property="og:url" content="https://hoodgate.net/">
  <meta property="og:image" content="${RESOURCE_URL_BASE}/og.svg?v=${ASSET_VERSION}">
  <meta property="og:image:type" content="image/svg+xml">
  <meta property="og:image:width" content="1200">
  <meta property="og:image:height" content="630">
  <meta property="og:image:alt" content="hoodgate — x402 v2 stock intelligence gateway on Robinhood Chain testnet">
  <meta name="twitter:card" content="summary_large_image">
  <meta name="twitter:title" content="hoodgate · x402 stock intelligence gateway">
  <meta name="twitter:description" content="Pay-per-report equity intelligence behind a machine-native HTTP 402 payment gate.">
  <meta name="twitter:image" content="${RESOURCE_URL_BASE}/og.svg?v=${ASSET_VERSION}">
  <link rel="icon" type="image/svg+xml" href="/favicon.svg?v=${ASSET_VERSION}">
  <link rel="stylesheet" href="/site.css?v=${ASSET_VERSION}">
  <title>hoodgate · x402 stock intelligence gateway</title>
</head>
<body data-asset="${asset}" data-payee="${payee}">
  ${ICON_SPRITE}
  <a class="skip-link" href="#demo">Skip to live terminal</a>
  <div class="notice"><strong><i></i> SYSTEM ONLINE</strong><span>Robinhood Chain Testnet · MockUSDG · Market intelligence only</span><a href="https://explorer.testnet.chain.robinhood.com" target="_blank" rel="noopener noreferrer">View explorer ${icon("i-arrow-ne", "icon-ne")}</a></div>
  <nav aria-label="Main navigation">
    <a class="brand" href="/" aria-label="hoodgate home"><span class="brand-mark" aria-hidden="true">${BRAND_MARK}</span><span>hoodgate<small>INTELLIGENCE GATEWAY</small></span></a>
    <div class="nav-facts" aria-label="Gateway facts"><span><b>NETWORK</b> RH TESTNET</span><span><b>CHAIN</b> 46630</span><span><b>PROTOCOL</b> x402 v2</span></div>

  </nav>

  <div class="market-tape" aria-label="Supported markets">
    <div class="tape-track">
      <div class="tape-group"><span><b>NVDA</b><em>AI COMPUTE</em><i>LIVE</i></span><span><b>AMD</b><em>SEMICONDUCTORS</em><i>LIVE</i></span><span><b>AAPL</b><em>CONSUMER TECH</em><i>LIVE</i></span><span><b>TSLA</b><em>AUTOMOTIVE</em><i>LIVE</i></span><span><b>AMZN</b><em>CLOUD + RETAIL</em><i>LIVE</i></span><span class="tape-protocol"><b>HTTP 402</b><em>PAY-PER-REQUEST</em><i>READY</i></span></div>
      <div class="tape-group" aria-hidden="true"><span><b>NVDA</b><em>AI COMPUTE</em><i>LIVE</i></span><span><b>AMD</b><em>SEMICONDUCTORS</em><i>LIVE</i></span><span><b>AAPL</b><em>CONSUMER TECH</em><i>LIVE</i></span><span><b>TSLA</b><em>AUTOMOTIVE</em><i>LIVE</i></span><span><b>AMZN</b><em>CLOUD + RETAIL</em><i>LIVE</i></span><span class="tape-protocol"><b>HTTP 402</b><em>PAY-PER-REQUEST</em><i>READY</i></span></div>
    </div>
  </div>

  <main>
    <section class="hero" aria-labelledby="hero-title">
      <div class="hero-copy">
        <p class="eyebrow"><span>01</span> STOCK INTELLIGENCE / ON DEMAND</p>
        <h1 id="hero-title">Signal, not<br><span>subscription.</span></h1>
        <p class="hero-lede">Institutional-style equity context behind a machine-native payment gate. Select a market, authorize the exact fee, and receive a traceable report — one request at a time.</p>
        <div class="hero-actions"><a class="button primary" href="#demo">LAUNCH TERMINAL ${icon("i-arrow-se", "icon-se")}</a><button class="button secondary wallet-cta" id="wallet-cta" type="button">CONNECT WALLET</button><a class="button secondary" href="#protocol">EXPLORE x402</a></div>
        <div class="hero-metrics" aria-label="Service metrics"><div><strong data-countup="5" data-pad="2">05</strong><span>CURATED<br>MARKETS</span></div><div><strong data-countup="3" data-pad="2">03</strong><span>INTELLIGENCE<br>TIERS</span></div><div><strong data-countup="60" data-prefix="&lt;" data-suffix="s">&lt;60s</strong><span>PAYMENT<br>WINDOW</span></div></div>
      </div>
      <aside class="hero-proof" aria-label="Live deployment facts">
        <div class="proof-top"><span>GATEWAY / 001</span><span>LIVE FEED</span></div>
        <figure class="market-viz" aria-labelledby="market-viz-caption">
          <svg viewBox="0 0 320 190" role="img" aria-label="Static session preview combining candlesticks and a trend line">
            <g class="chart-grid"><path d="M18 30H302M18 72H302M18 114H302M18 156H302M64 18V166M110 18V166M156 18V166M202 18V166M248 18V166"/></g>
            <g class="candles"><path d="M38 53V117M34 68h8v31h-8zM68 43v60M64 55h8v31h-8zM98 66v66M94 81h8v33h-8zM128 54v58M124 64h8v31h-8zM158 40v69M154 52h8v37h-8zM188 28v70M184 39h8v34h-8zM218 39v62M214 53h8v29h-8zM248 25v70M244 39h8v35h-8zM278 18v58M274 30h8v31h-8z"/></g>
            <path class="trend-area" d="M18 139L48 126 78 132 108 109 138 116 168 82 198 91 228 57 258 66 302 31V166H18Z"/>
            <path class="trend-line" d="M18 139L48 126 78 132 108 109 138 116 168 82 198 91 228 57 258 66 302 31"/>
            <g class="trend-points"><circle cx="108" cy="109" r="2.5"/><circle cx="168" cy="82" r="2.5"/><circle cx="228" cy="57" r="2.5"/><circle cx="302" cy="31" r="3"/></g>
          </svg>
          <figcaption id="market-viz-caption"><span>SESSION PREVIEW</span><span>STATIC SAMPLE / NOT A QUOTE</span></figcaption>
        </figure>
        <div class="proof-status"><span class="status-dot" aria-hidden="true"></span><strong>PAYMENT RAIL OPERATIONAL</strong></div>
        <dl>
          <div><dt>PROTOCOL</dt><dd>x402 / v2</dd></div>
          <div><dt>NETWORK</dt><dd>eip155:46630</dd></div>
          <div><dt>SETTLEMENT ASSET</dt><dd>MockUSDG</dd></div>
          <div><dt>FINALITY</dt><dd>ON-CHAIN</dd></div>
        </dl>
        <a href="https://explorer.testnet.chain.robinhood.com/address/${asset}" target="_blank" rel="noopener noreferrer">INSPECT CONTRACT ${icon("i-arrow-ne", "icon-ne")}</a>
      </aside>
    </section>

    <section class="manifesto" aria-labelledby="manifesto-title" data-reveal>
      <p class="eyebrow"><span>02</span> THE ACCESS GAP</p>
      <div class="manifesto-grid">
        <h2 id="manifesto-title" data-reveal-mask>Good intelligence should arrive when you need it — not live behind another monthly plan.</h2>
        <p>Most market tools ask for commitment before they prove their value. Hoodgate reverses that contract: choose the exact depth you need, authorize the exact fee you see, and receive one provenance-tagged report. Nothing renews. Nothing is hidden.</p>
      </div>
    </section>

    <section class="market-index" aria-labelledby="market-index-title" data-reveal>
      <div class="market-index-head"><p class="eyebrow"><span>03</span> COVERED MARKETS</p><h2 id="market-index-title" data-reveal-mask>Five signals.<br>One gateway.</h2></div>
      <ol class="market-list">${marketListRows()}</ol>
    </section>

    <section class="demo-shell" id="demo" aria-labelledby="demo-title" data-reveal>
      <div class="section-heading">
        <div><p class="eyebrow"><span>04</span> EXECUTION CONSOLE</p><h2 id="demo-title" data-reveal-mask>Intelligence terminal</h2><p>Configure the request. The server challenges. Your wallet authorizes. The facilitator settles.</p></div>
        <span class="testnet-pill"><i></i> TESTNET ENVIRONMENT</span>
      </div>

      <div class="readiness" aria-label="Wallet readiness">
        <article class="readiness-card" id="wallet-card" data-state="pending">
          <span class="step-index">01</span><div><h3>Connect wallet</h3><p id="wallet-detail">No wallet connected</p></div>
          <button class="small-button" id="connect-wallet" type="button">Connect</button>
        </article>
        <article class="readiness-card" id="network-card" data-state="pending">
          <span class="step-index">02</span><div><h3>Testnet network</h3><p id="network-detail">Robinhood Chain · 46630</p></div>
          <button class="small-button" id="switch-network" type="button" disabled>Switch</button>
        </article>
        <article class="readiness-card" id="token-card" data-state="pending">
          <span class="step-index">03</span><div><h3>MockUSDG balance</h3><p id="token-detail">Connect to check balance</p></div>
          <button class="small-button" id="mint-token" type="button" disabled>Mint 10</button>
        </article>
      </div>
      <p class="mint-note">Minting free MockUSDG is an on-chain setup transaction and needs a small amount of test ETH. <a href="https://faucet.testnet.chain.robinhood.com" target="_blank" rel="noopener noreferrer">Get test ETH from the official faucet</a>. The x402 payment itself is gasless for you.</p>

      <div class="terminal-layout">
      <div class="execution-column">
      <form id="report-form" novalidate>
        <div class="form-kicker"><span>REQUEST CONFIGURATION</span><span>EXACT PAYMENT</span></div>
        <div class="form-grid">
          <div><label for="ticker">Instrument</label><select id="ticker" name="ticker" aria-describedby="form-help">${marketOptions()}</select></div>
          <div><label for="tier">Report tier</label><select id="tier" name="tier">${tierOptions()}</select></div>
        </div>
        <button class="button primary" id="fetch" type="submit">REQUEST INTELLIGENCE ${icon("i-arrow-e", "icon-e")}</button>
        <p id="form-help">Five whitelisted large-cap instruments. Each tier authorizes an exact, server-owned fee.</p>
      </form>

      <div class="signing-summary" id="signing-summary" hidden>
        <h3>Wallet signature request</h3>
        <dl><div><dt>Amount</dt><dd id="summary-amount"></dd></div><div><dt>Network</dt><dd>Robinhood Chain Testnet</dd></div><div><dt>Recipient</dt><dd id="summary-payee"></dd></div><div><dt>Gas</dt><dd>Facilitator sponsored</dd></div></dl>
      </div>

      <ol class="pipeline" aria-label="Payment progress">
        <li id="s1"><span>1</span><strong>402 challenge</strong><small>Server terms</small></li>
        <li id="s2"><span>2</span><strong>Sign</strong><small>Wallet authorization</small></li>
        <li id="s3"><span>3</span><strong>Settle</strong><small>On-chain transfer</small></li>
        <li id="s4"><span>4</span><strong>Deliver</strong><small>Intelligence report</small></li>
      </ol>

      <div class="gate" id="gate" data-state="idle" aria-hidden="true"><div class="gate-label" id="gate-status">GATE LOCKED</div><div class="gate-door left"></div><div class="gate-door right"></div></div>

      <div class="status-panel" id="status-panel" role="status" aria-live="polite" aria-atomic="true"><strong id="status-title">Ready</strong><p id="status-message">Connect your wallet to begin.</p></div>
      </div>
      <div class="terminal" aria-label="Payment event log"><div class="terminal-head"><span>hoodgate runtime</span><button id="clear-log" type="button">Clear</button></div><div class="terminal-body" id="term" role="log" aria-live="polite" aria-relevant="additions"><p><span>[READY]</span> Intelligence gateway initialized.</p></div></div>
      </div>

      <section class="result" id="result" hidden tabindex="-1" aria-labelledby="result-title">
        <div class="result-header"><div><p class="eyebrow">Access granted</p><h3 id="result-title">Report delivered after settlement</h3></div><button class="small-button" id="reset-demo" type="button">Run another report</button></div>
        <div class="report-head">
          <div class="quote-card"><p class="location" id="r-symbol"></p><p class="quote-price"><span id="r-price"></span></p><p class="quote-change" id="r-change"></p><dl><div><dt>Volume</dt><dd id="r-volume"></dd></div><div><dt>As of</dt><dd id="r-asof"></dd></div><div><dt>Source</dt><dd id="r-source"></dd></div><div><dt>Data quality</dt><dd id="r-quality"></dd></div></dl></div>
          <article class="settlement-card" id="tx-card"><h4>ON-CHAIN SETTLEMENT</h4><dl><div><dt>Transaction</dt><dd><a id="r-tx-link" target="_blank" rel="noopener noreferrer"><span id="r-tx"></span></a></dd></div><div><dt>From</dt><dd id="r-from"></dd></div><div><dt>To</dt><dd id="r-to"></dd></div><div><dt>Amount</dt><dd id="r-amt"></dd></div><div><dt>Network</dt><dd id="r-net"></dd></div></dl></article>
        </div>
        <div class="report-body">
          <article class="panel" id="risk-panel" hidden><h4>RISK MODEL</h4><p class="risk-headline"><span class="risk-badge" id="r-risk-level"></span><span id="r-risk-score"></span></p><dl id="r-indicators"></dl><ul class="flags" id="r-flags"></ul><p class="method" id="r-method"></p></article>
          <article class="panel" id="company-panel" hidden><h4>COMPANY</h4><dl id="r-company"></dl></article>
          <article class="panel" id="news-panel" hidden><h4>RECENT NEWS</h4><ul class="news" id="r-news"></ul></article>
          <article class="panel" id="ai-panel" hidden><h4>AI INSIGHT <span class="ai-confidence" id="r-ai-confidence"></span></h4><p id="r-ai-summary"></p><div class="ai-cases"><div><strong>Bull case</strong><p id="r-ai-bull"></p></div><div><strong>Bear case</strong><p id="r-ai-bear"></p></div></div><div class="ai-lists"><div><strong>Key risks</strong><ul id="r-ai-risks"></ul></div><div><strong>Invalidation</strong><ul id="r-ai-invalidation"></ul></div></div></article>
          <article class="panel" id="provenance-panel"><h4>PROVENANCE &amp; INTEGRITY</h4><dl id="r-provenance"></dl><p class="disclaimer" id="r-disclaimer"></p></article>
        </div>
      </section>
    </section>

    <section class="protocol" id="protocol" aria-labelledby="protocol-title" data-reveal>
      <div class="section-heading"><div><p class="eyebrow">Developer proof</p><h2 id="protocol-title">Three headers. One paid report.</h2></div><a href="https://docs.x402.org" target="_blank" rel="noopener noreferrer">Read x402 docs</a></div>
      <div class="protocol-grid">
        <article><span>SERVER ${icon("i-arrow-e", "icon-flow")} CLIENT</span><h3>PAYMENT-REQUIRED</h3><p>A base64 x402 v2 challenge fixes the amount, asset, network, recipient, and timeout for the selected tier.</p></article>
        <article><span>CLIENT ${icon("i-arrow-e", "icon-flow")} SERVER</span><h3>PAYMENT-SIGNATURE</h3><p>The browser submits an EIP-3009 authorization signed by the connected wallet.</p></article>
        <article><span>SERVER ${icon("i-arrow-e", "icon-flow")} CLIENT</span><h3>PAYMENT-RESPONSE</h3><p>The server returns the settlement result with the provenance-tagged intelligence report.</p></article>
      </div>
      <div class="code-block">
        <div class="code-titlebar">
          <span class="code-dots" aria-hidden="true"><i></i><i></i><i></i></span>
          <span class="code-file">challenge.sh</span>
          <button type="button" data-copy="curl -i -X POST https://hoodgate.net/api/v1/intelligence -H &quot;content-type: application/json&quot; -d '{&quot;ticker&quot;:&quot;NVDA&quot;,&quot;tier&quot;:&quot;analysis&quot;}'">Copy</button>
        </div>
        <div class="code-scroll"><pre class="code-editor"><code><span class="ln"></span><span class="cl"><span class="tok-fn">curl</span> <span class="tok-flag">-i</span> <span class="tok-flag">-X</span> POST <span class="tok-str">https://hoodgate.net/api/v1/intelligence</span> \</span>
<span class="ln"></span><span class="cl">  <span class="tok-flag">-H</span> <span class="tok-str">"content-type: application/json"</span> \</span>
<span class="ln"></span><span class="cl">  <span class="tok-flag">-d</span> <span class="tok-str">'{"ticker":"NVDA","tier":"analysis"}'</span></span>
<span class="ln"></span><span class="cl"> </span>
<span class="ln"></span><span class="cl"><span class="tok-kw">HTTP/2</span> <span class="tok-num">402</span></span>
<span class="ln"></span><span class="cl"><span class="tok-prop">payment-required:</span> <span class="tok-cmt">&lt;base64 x402 v2 challenge&gt;</span></span></code></pre></div>
      </div>
    </section>

    <section class="trust" aria-labelledby="trust-title" data-reveal data-reveal-delay="1">
      <p class="eyebrow">Why this is safe to inspect</p><h2 id="trust-title">Server-owned terms. Wallet-native consent.</h2>
      <div class="trust-grid"><article><h3>Fixed authorization</h3><p>The signature covers one amount, one token, one recipient, one nonce, and a short expiry.</p></article><article><h3>Goods before charge</h3><p>The report is generated before settlement. If a data provider fails, the authorization remains unused.</p></article><article><h3>Provenance &amp; integrity</h3><p>Every report carries its source datasets, freshness, a deterministic input hash, and a stable report ID.</p></article></div>
      <div class="contract-row"><div><span>MockUSDG</span><code>${asset}</code><button type="button" data-copy="${asset}">Copy</button></div><div><span>Facilitator payee</span><code>${payee}</code><button type="button" data-copy="${payee}">Copy</button></div></div>
    </section>

    <section class="faq" aria-labelledby="faq-title" data-reveal><p class="eyebrow">Questions</p><h2 id="faq-title" data-reveal-mask>Before you sign</h2>
      <details open><summary>Do I need real money?</summary><p>No. MockUSDG and Robinhood testnet ETH have no monetary value. This gateway never asks for mainnet funds.</p></details>
      <details><summary>Is the AI insight reliable?</summary><p>The AI tier is constrained to strict JSON built only from the supplied facts, capped at low or medium confidence, and omitted entirely if it fails validation. It is informational, not investment advice.</p></details>
      <details><summary>Can hoodgate move other funds?</summary><p>No. The EIP-3009 authorization binds the exact amount, token, recipient, validity window, and nonce displayed before signing.</p></details>
      <details><summary>What happens when a provider fails?</summary><p>The report is built before settlement. If required market data is unavailable the authorization is not consumed; optional context degrades gracefully and is marked unavailable.</p></details>
    </section>
  </main>

  <footer><div><a class="brand" href="/"><span class="brand-mark" aria-hidden="true">${BRAND_MARK}</span><span>hoodgate</span></a><p>Public x402 v2 stock intelligence gateway on Robinhood Chain testnet.</p></div><nav aria-label="Footer links"><a href="https://docs.x402.org" target="_blank" rel="noopener noreferrer">x402 docs</a><a href="https://docs.robinhood.com/chain/" target="_blank" rel="noopener noreferrer">Chain docs</a><a href="https://eips.ethereum.org/EIPS/eip-3009" target="_blank" rel="noopener noreferrer">EIP-3009</a></nav></footer>
  <div class="wallet-modal" id="wallet-modal" hidden>
    <div class="wallet-backdrop" id="wallet-backdrop" data-close="1"></div>
    <div class="wallet-dialog" role="dialog" aria-modal="true" aria-labelledby="wallet-modal-title" aria-describedby="wallet-modal-desc">
      <div class="wallet-dialog-head">
        <div><p class="eyebrow"><span>05</span> WALLET</p><h2 id="wallet-modal-title">Connect a wallet</h2></div>
        <button class="wallet-close" id="wallet-close" type="button" aria-label="Close wallet dialog">${icon("i-close", "icon-close")}</button>
      </div>
      <p id="wallet-modal-desc" class="wallet-desc">This browser flow authorizes payments through your injected EVM provider. Only detected providers can connect — nothing else is simulated.</p>
      <ul class="wallet-options" id="wallet-options" aria-label="Available wallets">
        <li><button type="button" class="wallet-option" data-wallet="injected"><span class="wallet-glyph" aria-hidden="true">${icon("i-wallet", "icon-wallet")}</span><span class="wallet-copy"><b>Injected / MetaMask</b><em id="wallet-injected-detail">Detecting provider…</em></span><span class="wallet-state" id="wallet-injected-state">…</span></button></li>
        <li><button type="button" class="wallet-option" data-wallet="coinbase" disabled><span class="wallet-glyph" aria-hidden="true">${icon("i-wallet", "icon-wallet")}</span><span class="wallet-copy"><b>Coinbase Wallet</b><em>Dedicated connector not enabled in this browser build</em></span><span class="wallet-state">Unavailable</span></button></li>
        <li><button type="button" class="wallet-option" data-wallet="walletconnect" disabled><span class="wallet-glyph" aria-hidden="true">${icon("i-wallet", "icon-wallet")}</span><span class="wallet-copy"><b>WalletConnect</b><em>Relay transport not bundled in this browser build</em></span><span class="wallet-state">Unavailable</span></button></li>
      </ul>
      <p class="wallet-foot">Injected connections use <code>window.ethereum</code> only. Unavailable options are labeled and never fake a connection.</p>
    </div>
  </div>
  <script src="/client.js?v=${ASSET_VERSION}" defer></script>
</body>
</html>`;
}

app.get("/", (_req, res) => {
  res.setHeader("Cache-Control", "no-cache, must-revalidate");
  res.type("html").send(pageHtml());
});

app.get("/health", (_req, res) => {
  res.setHeader("Cache-Control", "no-store");
  res.json({ status: "ok" });
});

app.use((error: unknown, _req: Request, res: Response, next: NextFunction) => {
  if (error instanceof SyntaxError && "body" in error) {
    return res.status(400).json({ x402Version: 2, error: "malformed JSON body" });
  }
  return next(error);
});

if (process.env.NODE_ENV !== "test") {
  app.listen(PORT, HOST, () => console.log(`hoodgate demo listening on ${HOST}:${PORT}`));
}

export { app, normalizeTier, paymentRequired, paymentRequirements };
export default app;
