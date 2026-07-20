import express, { type NextFunction, type Request, type Response } from "express";
import path from "node:path";
import { enforceServerPaymentRequirements } from "./payment-policy.js";

const PORT = Number.parseInt(process.env.PORT || "3005", 10);
const HOST = process.env.HOST || "127.0.0.1";
const FACILITATOR = process.env.FACILITATOR_URL || "http://localhost:3001";
const RESOURCE_URL_BASE = process.env.PUBLIC_URL || `http://localhost:${PORT}`;
const USDG_ADDRESS = process.env.MOCK_USDG_ADDRESS || "0xdDC7e17D6c06F8c5126b65fc9164481D87e6edE4";
const FACILITATOR_ADDRESS = process.env.FACILITATOR_ADDRESS || "0xb3D0265a0e9Ab5C4B39c5E7735958572BE16E985";
const PRICE_ATOMIC = "500000";
const PRICE_DISPLAY = "0.5 MockUSDG";
const NETWORK = "eip155:46630";
const WTTR_TIMEOUT_MS = Number.parseInt(process.env.WTTR_TIMEOUT_MS || "5000", 10);
const FACILITATOR_VERIFY_TIMEOUT_MS = Number.parseInt(process.env.FACILITATOR_VERIFY_TIMEOUT_MS || "10000", 10);
const FACILITATOR_SETTLE_TIMEOUT_MS = Number.parseInt(process.env.FACILITATOR_SETTLE_TIMEOUT_MS || "25000", 10);
const RATE_LIMIT_WINDOW_MS = Number.parseInt(process.env.RATE_LIMIT_WINDOW_MS || "60000", 10);
const RATE_LIMIT_MAX = Number.parseInt(process.env.RATE_LIMIT_MAX || "30", 10);
const TRUST_PROXY_HOPS = Number.parseInt(process.env.TRUST_PROXY_HOPS || "1", 10);
const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;

if (!ADDRESS_RE.test(USDG_ADDRESS)) throw new Error("MOCK_USDG_ADDRESS must be a valid EVM address");
if (!ADDRESS_RE.test(FACILITATOR_ADDRESS)) throw new Error("FACILITATOR_ADDRESS must be a valid EVM address");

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
function weatherRateLimit(req: Request, res: Response, next: NextFunction) {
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

function paymentRequirements() {
  return {
    scheme: "exact",
    network: NETWORK,
    amount: PRICE_ATOMIC,
    asset: USDG_ADDRESS,
    payTo: FACILITATOR_ADDRESS,
    maxTimeoutSeconds: 60,
    extra: { name: "USDG", version: "2" },
  };
}

function paymentRequired(error = "PAYMENT-SIGNATURE header is required") {
  return {
    x402Version: 2,
    error,
    resource: {
      url: `${RESOURCE_URL_BASE}/weather`,
      description: "Real-time weather data for a given city",
      mimeType: "application/json",
      serviceName: "hoodgate weather demo",
      tags: ["weather", "testnet"],
    },
    accepts: [paymentRequirements()],
    extensions: {},
  };
}

function setPaymentRequiredHeader(res: Response, error?: string) {
  const challenge = paymentRequired(error);
  res.setHeader("PAYMENT-REQUIRED", Buffer.from(JSON.stringify(challenge)).toString("base64"));
  return challenge;
}

function send402(res: Response, error?: string) {
  const challenge = setPaymentRequiredHeader(res, error);
  return res.status(402).json(challenge);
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

async function fetchWeather(city: string): Promise<Record<string, unknown>> {
  const response = await fetch(`https://wttr.in/${encodeURIComponent(city)}?format=j1`, {
    headers: { "User-Agent": "hoodgate/0.2 (+https://hoodgate.net)" },
    signal: AbortSignal.timeout(WTTR_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`wttr.in returned ${response.status}`);
  const data = await response.json() as any;
  const current = data.current_condition?.[0];
  const area = data.nearest_area?.[0];
  if (!current || !area) throw new Error("wttr.in returned an unexpected response");
  return {
    city: area.areaName?.[0]?.value ?? city,
    country: area.country?.[0]?.value ?? "",
    temp_c: current.temp_C,
    temp_f: current.temp_F,
    condition: current.weatherDesc?.[0]?.value ?? "",
    humidity: current.humidity,
    wind: `${current.winddir16Point} ${current.windspeedMiles}mph`,
    feels_like: current.FeelsLikeF,
    source: "wttr.in",
  };
}

const CITY_RE = /^[\p{L}\p{M}\p{N} .,'’\-]{1,64}$/u;
function normalizeCity(input: unknown): string | null {
  if (input === undefined) return "New York";
  if (typeof input !== "string") return null;
  const city = input.trim();
  return city && CITY_RE.test(city) ? city : null;
}

app.post("/weather", weatherRateLimit, async (req, res) => {
  const city = normalizeCity(req.body?.city);
  if (!city) {
    return res.status(400).json({
      x402Version: 2,
      error: "invalid city: use 1–64 letters, numbers, spaces, periods, commas, apostrophes, or hyphens",
    });
  }

  const payHeader = (req.headers["payment-signature"] || req.headers["x-payment"]) as string | undefined;
  if (!payHeader) return send402(res);

  let paymentPayload: any;
  try {
    paymentPayload = JSON.parse(Buffer.from(payHeader, "base64").toString("utf8"));
  } catch {
    setPaymentRequiredHeader(res, "malformed PAYMENT-SIGNATURE header");
    return res.status(400).json({ x402Version: 2, error: "malformed PAYMENT-SIGNATURE header" });
  }

  if (paymentPayload?.x402Version !== 2 || typeof paymentPayload?.payload !== "object") {
    setPaymentRequiredHeader(res, "invalid x402 v2 payment payload");
    return res.status(400).json({ x402Version: 2, error: "invalid x402 v2 payment payload" });
  }

  const requirements = enforceServerPaymentRequirements(paymentRequirements(), paymentPayload.accepted);
  const facilitatorBody = { x402Version: 2, paymentPayload, paymentRequirements: requirements };

  let verification: any;
  try {
    verification = await callFacilitator("verify", facilitatorBody);
  } catch (error) {
    const detail = error instanceof Error ? error.message : "unknown error";
    return res.status(502).json({ x402Version: 2, error: "facilitator verification unavailable", detail });
  }
  if (!verification.isValid) {
    return send402(res, `Payment verification failed: ${verification.invalidReason || "unknown"}`);
  }

  let weather: Record<string, unknown>;
  try {
    weather = await fetchWeather(city);
  } catch (error) {
    console.error("fetchWeather failed before settlement:", error instanceof Error ? error.message : error);
    return res.status(502).json({
      x402Version: 2,
      error: "weather provider unavailable; payment was not settled and is safe to retry",
    });
  }

  let settlement: any;
  try {
    settlement = await callFacilitator("settle", facilitatorBody);
  } catch (error) {
    const detail = error instanceof Error ? error.message : "unknown error";
    const failed = { success: false, transaction: "", network: requirements.network, errorReason: detail };
    setPaymentResponse(res, failed);
    setPaymentRequiredHeader(res, "settlement service unavailable");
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
    setPaymentRequiredHeader(res, `Settlement failed: ${settlementResponse.errorReason || "unknown"}`);
    return res.status(402).json({
      x402Version: 2,
      error: `Settlement failed: ${settlementResponse.errorReason || "unknown"}`,
      accepts: [paymentRequirements()],
    });
  }

  return res.json({ ...weather, paid: PRICE_DISPLAY, settlement: settlementResponse });
});

app.all("/weather", (_req, res) => {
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

function pageHtml() {
  const asset = USDG_ADDRESS;
  const payee = FACILITATOR_ADDRESS;
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="description" content="Run a real x402 v2 payment on Robinhood Chain testnet: mint MockUSDG, sign an EIP-3009 authorization, settle on-chain, and receive live weather data.">
  <meta name="theme-color" content="#070b12">
  <meta property="og:title" content="hoodgate · x402 testnet demo">
  <meta property="og:description" content="A working HTTP 402 payment flow with browser-wallet signing and on-chain settlement.">
  <meta property="og:type" content="website">
  <meta property="og:url" content="https://hoodgate.net/">
  <link rel="icon" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 32 32'%3E%3Crect width='32' height='32' rx='8' fill='%2300c805'/%3E%3Cpath d='M9 27s16-10 18-21c0 0-2-3-4-3s-4 3-7 8S8 24 7 26s1 3 2 1Z' fill='%23070b12'/%3E%3C/svg%3E">
  <link rel="stylesheet" href="/site.css?v=20260720-1">
  <title>hoodgate · x402 testnet demo</title>
</head>
<body data-asset="${asset}" data-payee="${payee}">
  <a class="skip-link" href="#demo">Skip to live demo</a>
  <div class="notice"><strong>PUBLIC TESTNET</strong><span>Real signatures and settlement. MockUSDG has no monetary value.</span><a href="https://explorer.testnet.chain.robinhood.com" target="_blank" rel="noopener noreferrer">Explorer</a></div>
  <nav aria-label="Main navigation">
    <a class="brand" href="/" aria-label="hoodgate home"><span class="brand-mark" aria-hidden="true">H</span><span>hoodgate</span></a>
    <div class="nav-facts" aria-label="Demo facts"><span>RH Testnet</span><span>Chain 46630</span><span>0.5 MockUSDG</span></div>
    <a class="nav-link" href="https://github.com/peaceofheaven777/x402" target="_blank" rel="noopener noreferrer">Source</a>
  </nav>

  <main>
    <section class="hero" aria-labelledby="hero-title">
      <div class="hero-copy">
        <p class="eyebrow">HTTP 402 · EIP-3009 · EIP-712</p>
        <h1 id="hero-title">Pay per request.<br><span>Get real data.</span></h1>
        <p class="hero-lede">Experience the complete x402 v2 flow in your browser. Mint free test tokens, authorize exactly 0.5 MockUSDG, and inspect the on-chain settlement.</p>
        <div class="hero-actions"><a class="button primary" href="#demo">Run live demo</a><a class="button secondary" href="#protocol">View protocol</a></div>
        <p class="assurance">The page never asks for or stores a private key. Your wallet signs one fixed-purpose authorization; the facilitator pays settlement gas.</p>
      </div>
      <aside class="hero-proof" aria-label="Live deployment facts">
        <div class="proof-status"><span class="status-dot" aria-hidden="true"></span><strong>LIVE TESTNET DEMO</strong></div>
        <dl>
          <div><dt>Protocol</dt><dd>x402 v2</dd></div>
          <div><dt>Network</dt><dd>eip155:46630</dd></div>
          <div><dt>Asset</dt><dd>MockUSDG</dd></div>
          <div><dt>Settlement</dt><dd>On-chain</dd></div>
        </dl>
        <a href="https://explorer.testnet.chain.robinhood.com/address/${asset}" target="_blank" rel="noopener noreferrer">Inspect token contract</a>
      </aside>
    </section>

    <section class="demo-shell" id="demo" aria-labelledby="demo-title">
      <div class="section-heading">
        <div><p class="eyebrow">Live payment lab</p><h2 id="demo-title">Ready your wallet, then open the gate</h2></div>
        <span class="testnet-pill">No real funds</span>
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

      <form id="payment-form" novalidate>
        <label for="city">City for live weather data</label>
        <div class="payment-row"><input id="city" name="city" value="Jakarta" maxlength="64" autocomplete="off" inputmode="text" aria-describedby="city-help"><button class="button primary" id="fetch" type="submit">Execute 0.5 MockUSDG payment</button></div>
        <p id="city-help">Try Jakarta, São Paulo, München, or 東京.</p>
      </form>

      <div class="signing-summary" id="signing-summary" hidden>
        <h3>Wallet signature request</h3>
        <dl><div><dt>Amount</dt><dd>0.5 MockUSDG</dd></div><div><dt>Network</dt><dd>Robinhood Chain Testnet</dd></div><div><dt>Recipient</dt><dd id="summary-payee"></dd></div><div><dt>Gas</dt><dd>Facilitator sponsored</dd></div></dl>
      </div>

      <ol class="pipeline" aria-label="Payment progress">
        <li id="s1"><span>1</span><strong>402 challenge</strong><small>Server terms</small></li>
        <li id="s2"><span>2</span><strong>Sign</strong><small>Wallet authorization</small></li>
        <li id="s3"><span>3</span><strong>Settle</strong><small>On-chain transfer</small></li>
        <li id="s4"><span>4</span><strong>Deliver</strong><small>Weather response</small></li>
      </ol>

      <div class="gate" id="gate" data-state="idle" aria-hidden="true"><div class="gate-label" id="gate-status">GATE LOCKED</div><div class="gate-door left"></div><div class="gate-door right"></div></div>

      <div class="status-panel" id="status-panel" role="status" aria-live="polite" aria-atomic="true"><strong id="status-title">Ready</strong><p id="status-message">Connect your wallet to begin.</p></div>
      <div class="terminal" aria-label="Payment event log"><div class="terminal-head"><span>hoodgate runtime</span><button id="clear-log" type="button">Clear</button></div><div class="terminal-body" id="term" role="log" aria-live="polite" aria-relevant="additions"><p><span>[READY]</span> Testnet demo initialized.</p></div></div>

      <section class="result" id="result" hidden tabindex="-1" aria-labelledby="result-title">
        <div class="result-header"><div><p class="eyebrow">Access granted</p><h3 id="result-title">Weather delivered after settlement</h3></div><button class="small-button" id="reset-demo" type="button">Try another city</button></div>
        <div class="result-grid">
          <article class="weather-card"><p class="location" id="r-loc"></p><p class="temperature"><span id="r-temp"></span><sup>°F</sup></p><p class="condition" id="r-desc"></p><dl><div><dt>Humidity</dt><dd id="r-hum"></dd></div><div><dt>Wind</dt><dd id="r-wind"></dd></div><div><dt>Feels like</dt><dd id="r-feels"></dd></div><div><dt>Source</dt><dd id="r-src"></dd></div></dl></article>
          <article class="settlement-card" id="tx-card"><h4>ON-CHAIN SETTLEMENT</h4><dl><div><dt>Transaction</dt><dd><a id="r-tx-link" target="_blank" rel="noopener noreferrer"><span id="r-tx"></span></a></dd></div><div><dt>From</dt><dd id="r-from"></dd></div><div><dt>To</dt><dd id="r-to"></dd></div><div><dt>Amount</dt><dd id="r-amt"></dd></div><div><dt>Network</dt><dd id="r-net"></dd></div></dl></article>
        </div>
      </section>
    </section>

    <section class="protocol" id="protocol" aria-labelledby="protocol-title">
      <div class="section-heading"><div><p class="eyebrow">Developer proof</p><h2 id="protocol-title">Three headers. One paid response.</h2></div><a href="https://docs.x402.org" target="_blank" rel="noopener noreferrer">Read x402 docs</a></div>
      <div class="protocol-grid">
        <article><span>SERVER → CLIENT</span><h3>PAYMENT-REQUIRED</h3><p>A base64 x402 v2 challenge fixes the amount, asset, network, recipient, and timeout.</p></article>
        <article><span>CLIENT → SERVER</span><h3>PAYMENT-SIGNATURE</h3><p>The browser submits an EIP-3009 authorization signed by the connected wallet.</p></article>
        <article><span>SERVER → CLIENT</span><h3>PAYMENT-RESPONSE</h3><p>The server returns the settlement result with the paid weather payload.</p></article>
      </div>
      <div class="code-block"><div><span>Challenge the endpoint</span><button type="button" data-copy="curl -i -X POST https://hoodgate.net/weather -H &quot;content-type: application/json&quot; -d '{&quot;city&quot;:&quot;Jakarta&quot;}'">Copy</button></div><pre><code>curl -i -X POST https://hoodgate.net/weather \\
  -H "content-type: application/json" \\
  -d '{"city":"Jakarta"}'

HTTP/2 402
payment-required: &lt;base64 x402 v2 challenge&gt;</code></pre></div>
    </section>

    <section class="trust" aria-labelledby="trust-title">
      <p class="eyebrow">Why this is safe to inspect</p><h2 id="trust-title">Server-owned terms. Wallet-native consent.</h2>
      <div class="trust-grid"><article><h3>Fixed authorization</h3><p>The signature covers one amount, one token, one recipient, one nonce, and a short expiry.</p></article><article><h3>Goods before charge</h3><p>Weather is fetched before settlement. If the provider fails, the authorization remains unused.</p></article><article><h3>Verifiable outcome</h3><p>Successful responses include the transaction hash, payer, recipient, amount, and network.</p></article></div>
      <div class="contract-row"><div><span>MockUSDG</span><code>${asset}</code><button type="button" data-copy="${asset}">Copy</button></div><div><span>Facilitator payee</span><code>${payee}</code><button type="button" data-copy="${payee}">Copy</button></div></div>
    </section>

    <section class="faq" aria-labelledby="faq-title"><p class="eyebrow">Questions</p><h2 id="faq-title">Before you sign</h2>
      <details open><summary>Do I need real money?</summary><p>No. MockUSDG and Robinhood testnet ETH have no monetary value. This demo never asks for mainnet funds.</p></details>
      <details><summary>Why does minting need test ETH?</summary><p>Minting prepares your test wallet through an ordinary on-chain transaction. Once funded, the actual x402 payment only needs an off-chain signature; the facilitator pays its gas.</p></details>
      <details><summary>Can hoodgate move other funds?</summary><p>No. The EIP-3009 authorization binds the exact amount, token, recipient, validity window, and nonce displayed before signing.</p></details>
      <details><summary>What happens when a service fails?</summary><p>The resource server fetches weather before settlement. An upstream failure does not consume the authorization or charge the wallet.</p></details>
    </section>
  </main>

  <footer><div><a class="brand" href="/"><span class="brand-mark" aria-hidden="true">H</span><span>hoodgate</span></a><p>Public x402 v2 testnet demo on Robinhood Chain.</p></div><nav aria-label="Footer links"><a href="https://github.com/peaceofheaven777/x402" target="_blank" rel="noopener noreferrer">Source</a><a href="https://docs.x402.org" target="_blank" rel="noopener noreferrer">x402 docs</a><a href="https://docs.robinhood.com/chain/" target="_blank" rel="noopener noreferrer">Chain docs</a><a href="https://eips.ethereum.org/EIPS/eip-3009" target="_blank" rel="noopener noreferrer">EIP-3009</a></nav></footer>
  <script src="/client.js?v=20260720-1" defer></script>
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

export { app, normalizeCity, paymentRequired, paymentRequirements };
export default app;
