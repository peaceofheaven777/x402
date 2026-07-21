import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";

import { getQuote } from "../providers/twelve-data.js";

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe("Twelve Data quote normalization", () => {
  it("converts epoch-second quote timestamps to ISO 8601", async () => {
    globalThis.fetch = async () => new Response(JSON.stringify({
      symbol: "TSLA",
      close: "321.50",
      change: "1.25",
      percent_change: "0.39",
      volume: "12345",
      timestamp: 1784646000,
    }), { status: 200 });

    const result = await getQuote("TSLA");

    assert.equal(result.ok, true);
    if (result.ok) assert.equal(result.data.timestamp, new Date(1784646000 * 1000).toISOString());
  });

  it("passes through ISO 8601 timestamps unchanged", async () => {
    globalThis.fetch = async () => new Response(JSON.stringify({
      symbol: "AMD",
      close: "150.00",
      timestamp: "2026-07-21T15:00:00.000Z",
    }), { status: 200 });

    const result = await getQuote("AMD");

    assert.equal(result.ok, true);
    if (result.ok) assert.equal(result.data.timestamp, "2026-07-21T15:00:00.000Z");
  });
});
