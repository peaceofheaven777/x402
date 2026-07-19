import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

import { enforceServerPaymentRequirements } from "../payment-policy.js";

describe("browser wallet security", () => {
  it("does not ship a raw private key or instantiate a private-key wallet", () => {
    const client = readFileSync(new URL("../client.js", import.meta.url), "utf8");

    assert.doesNotMatch(client, /\b0x[0-9a-fA-F]{64}\b/);
    assert.doesNotMatch(client, /\bPRIVATE_KEY\b/);
    assert.doesNotMatch(client, /new\s+ethers\.Wallet\s*\(/);
    assert.match(client, /ethers\.BrowserProvider/);
    assert.match(client, /eth_requestAccounts/);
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
      resource: "https://hoodgate.net/weather",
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
});
