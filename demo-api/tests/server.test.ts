import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import type { Server } from "node:http";

process.env.NODE_ENV = "test";
const { app, normalizeCity, paymentRequired } = await import("../server.js");

let server: Server;
let baseUrl = "";

before(async () => {
  await new Promise<void>((resolve) => {
    server = app.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("test server did not bind a TCP port");
      baseUrl = `http://127.0.0.1:${address.port}`;
      resolve();
    });
  });
});

after(async () => {
  await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
});

describe("HTTP hardening", () => {
  it("trusts exactly one normalized reverse-proxy hop", () => {
    assert.equal(app.get("trust proxy"), 1);
  });

  it("serves the UI with strict security headers and no framework fingerprint", async () => {
    const response = await fetch(`${baseUrl}/`);
    const html = await response.text();

    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-security-policy") || "", /script-src 'self'/);
    assert.match(response.headers.get("content-security-policy") || "", /frame-ancestors 'none'/);
    assert.equal(response.headers.get("x-frame-options"), "DENY");
    assert.equal(response.headers.get("x-content-type-options"), "nosniff");
    assert.equal(response.headers.get("x-powered-by"), null);
    assert.match(html, /<label for="city">/);
    assert.match(html, /role="status" aria-live="polite"/);
    assert.doesNotMatch(html, /<script[^>]+https:\/\//);
    assert.doesNotMatch(html, /style="|onclick=/);
  });

  it("ignores spoofed X-Forwarded-For prefixes for rate-limit identity", async () => {
    const request = (prefix: string) => fetch(`${baseUrl}/weather`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Forwarded-For": `${prefix}, 203.0.113.9`,
      },
      body: JSON.stringify({ city: "Jakarta" }),
    });

    const first = await request("198.51.100.10");
    const second = await request("198.51.100.11");
    assert.equal(first.status, 402);
    assert.equal(second.status, 402);
    assert.equal(first.headers.get("ratelimit-remaining"), "29");
    assert.equal(second.headers.get("ratelimit-remaining"), "28");
  });

  it("returns JSON for malformed JSON", async () => {
    const response = await fetch(`${baseUrl}/weather`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{",
    });
    assert.equal(response.status, 400);
    assert.match(response.headers.get("content-type") || "", /application\/json/);
    assert.deepEqual(await response.json(), { x402Version: 2, error: "malformed JSON body" });
  });

  it("returns 405 and Allow for unsupported weather methods", async () => {
    const response = await fetch(`${baseUrl}/weather`);
    assert.equal(response.status, 405);
    assert.equal(response.headers.get("allow"), "POST");
  });
});

describe("canonical x402 challenge", () => {
  it("emits PAYMENT-REQUIRED with server-owned terms", async () => {
    const response = await fetch(`${baseUrl}/weather`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ city: "München" }),
    });
    assert.equal(response.status, 402);
    const header = response.headers.get("payment-required");
    assert.ok(header);
    const challenge = JSON.parse(Buffer.from(header, "base64").toString("utf8"));
    assert.equal(challenge.x402Version, 2);
    assert.equal(challenge.accepts.length, 1);
    assert.equal(challenge.accepts[0].amount, "500000");
    assert.equal(challenge.accepts[0].network, "eip155:46630");
    assert.equal(challenge.accepts[0].resource, undefined);
    assert.equal(challenge.resource.url.endsWith("/weather"), true);
  });

  it("rejects malformed payment payloads with JSON HTTP 400", async () => {
    const response = await fetch(`${baseUrl}/weather`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "PAYMENT-SIGNATURE": "not-base64" },
      body: JSON.stringify({ city: "Jakarta" }),
    });
    assert.equal(response.status, 400);
    assert.ok(response.headers.get("payment-required"));
    assert.match((await response.json()).error, /malformed PAYMENT-SIGNATURE/);
  });
});

describe("city policy", () => {
  it("accepts international city names", () => {
    assert.equal(normalizeCity(" São Paulo "), "São Paulo");
    assert.equal(normalizeCity("München"), "München");
    assert.equal(normalizeCity("東京"), "東京");
  });

  it("rejects controls, URL syntax, and empty input", () => {
    assert.equal(normalizeCity(""), null);
    assert.equal(normalizeCity("http://127.0.0.1"), null);
    assert.equal(normalizeCity("Jakarta\nHeader: value"), null);
    assert.equal(normalizeCity("x".repeat(65)), null);
  });

  it("keeps challenge generation deterministic", () => {
    const challenge = paymentRequired();
    assert.equal(challenge.accepts[0].amount, "500000");
    assert.equal(challenge.accepts[0].payTo, "0xb3D0265a0e9Ab5C4B39c5E7735958572BE16E985");
  });
});
