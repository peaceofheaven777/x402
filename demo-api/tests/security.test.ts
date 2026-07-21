import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

import { enforceServerPaymentRequirements } from "../payment-policy.js";

const browser = readFileSync(new URL("../browser.ts", import.meta.url), "utf8");
const server = readFileSync(new URL("../server.ts", import.meta.url), "utf8");
const css = readFileSync(new URL("../site.css", import.meta.url), "utf8");
const nginx = readFileSync(new URL("../../deploy/nginx/hoodgate.conf", import.meta.url), "utf8");
const proxyEnv = readFileSync(new URL("../../deploy/systemd/demo-api.env.example", import.meta.url), "utf8");

describe("browser wallet security", () => {
  it("uses an injected wallet without shipping private-key material", () => {
    assert.doesNotMatch(browser, /\b0x[0-9a-fA-F]{64}\b/);
    assert.doesNotMatch(browser, /\bPRIVATE_KEY\b/);
    assert.doesNotMatch(browser, /privateKeyToAccount|new\s+Wallet\s*\(/);
    assert.match(browser, /eth_requestAccounts/);
    assert.match(browser, /createWalletClient/);
    assert.match(browser, /signTypedData/);
  });

  it("validates every fixed payment term before requesting a signature", () => {
    assert.match(browser, /requirements\.scheme === "exact"/);
    assert.match(browser, /requirements\.network === NETWORK/);
    assert.match(browser, /requirements\.amount === expectedAmount/);
    assert.match(browser, /const expectedAmount = TIER_ATOMIC\[tier\]/);
    assert.match(browser, /getAddress\(requirements\.asset\) === USDG/);
    assert.match(browser, /getAddress\(requirements\.payTo\) === PAYEE/);
    assert.match(browser, /DOMAIN_SEPARATOR/);
  });

  it("supports in-page test-token onboarding and a canonical payment response", () => {
    assert.match(browser, /functionName: "mint"/);
    assert.match(browser, /payment-response/);
    assert.match(browser, /extensions: \{\}/);
  });

  it("gates wallet balance using the currently selected report tier", () => {
    assert.doesNotMatch(browser, /let PRICE_ATOMIC/);
    assert.match(browser, /selectedTierAmount\(\)/);
    assert.match(browser, /addEventListener\("change",/);
  });
});

describe("server-owned payment requirements", () => {
  it("ignores attacker-controlled accepted fields", () => {
    const canonical = {
      scheme: "exact",
      network: "eip155:46630",
      amount: "500000",
      asset: "0xdDC7e17D6c06F8c5126b65fc9164481D87e6edE4",
      payTo: "0xb3D0265a0e9Ab5C4B39c5E7735958572BE16E985",
      maxTimeoutSeconds: 60,
    };
    const maliciousAccepted = {
      ...canonical,
      amount: "1",
      payTo: "0x000000000000000000000000000000000000dEaD",
      resource: "https://attacker.example/free",
    };

    const selected = enforceServerPaymentRequirements(canonical, maliciousAccepted);

    assert.deepEqual(selected, canonical);
    assert.notEqual(selected.payTo, maliciousAccepted.payTo);
    assert.notEqual(selected.amount, maliciousAccepted.amount);
  });

  it("keeps v2 resource metadata out of accepts entries", () => {
    const requirementsBody = server.slice(0, server.indexOf("function paymentRequired"));
    assert.doesNotMatch(requirementsBody, /resource:|description:|mimeType:/);
    assert.match(server, /serviceName: "hoodgate stock intelligence"/);
  });
});

describe("web security and accessibility", () => {
  it("serves a strict self-hosted content policy", () => {
    assert.match(server, /script-src 'self'/);
    assert.match(server, /style-src 'self'/);
    assert.match(server, /frame-ancestors 'none'/);
    assert.match(server, /app\.disable\("x-powered-by"\)/);
    assert.doesNotMatch(server, /cdn\.jsdelivr|fonts\.googleapis|unsafe-inline/);
  });

  it("normalizes Cloudflare identity before the one-hop Express trust boundary", () => {
    assert.match(server, /TRUST_PROXY_HOPS \|\| "1"/);
    assert.match(proxyEnv, /^TRUST_PROXY_HOPS=1$/m);
    assert.match(nginx, /hoodgate-cloudflare-realip\.conf/);
    assert.match(nginx, /proxy_set_header X-Forwarded-For \$remote_addr;/);
    assert.doesNotMatch(nginx, /proxy_add_x_forwarded_for/);
  });

  it("has labeled forms and live status regions", () => {
    assert.match(server, /<label for="ticker">/);
    assert.match(server, /<label for="tier">/);
    assert.match(server, /role="status" aria-live="polite"/);
    assert.match(server, /role="log" aria-live="polite"/);
    assert.match(server, /class="skip-link"/);
    assert.match(css, /prefers-reduced-motion/);
  });
});
