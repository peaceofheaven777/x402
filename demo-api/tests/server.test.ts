import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import type { Server } from "node:http";
process.env.NODE_ENV = "test";
const { app, normalizeTier, paymentRequired } = await import("../server.js");
let server: Server; let baseUrl = "";
before(async () => { await new Promise<void>((resolve) => { server = app.listen(0, "127.0.0.1", () => { const address = server.address(); if (!address || typeof address === "string") throw new Error("bind failed"); baseUrl = `http://127.0.0.1:${address.port}`; resolve(); }); }); });
after(async () => { await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())); });
const post = (body: unknown, headers: Record<string,string> = {}) => fetch(`${baseUrl}/api/v1/intelligence`, { method: "POST", headers: { "Content-Type":"application/json", ...headers }, body: JSON.stringify(body) });

describe("HTTP hardening and stock UI", () => {
  it("trusts one proxy hop and serves CSP-safe accessible stock UI", async () => { assert.equal(app.get("trust proxy"), 1); const response = await fetch(`${baseUrl}/`); const html = await response.text(); assert.equal(response.status,200); assert.match(response.headers.get("content-security-policy")||"",/script-src 'self'/); assert.equal(response.headers.get("x-frame-options"),"DENY"); assert.equal(response.headers.get("x-powered-by"),null); assert.match(html,/<label for="ticker">/); assert.match(html,/role="status" aria-live="polite"/); assert.match(html,/stock intelligence gateway/i); assert.doesNotMatch(html,/weather|city|wttr/i); assert.doesNotMatch(html,/style="|onclick=/); });
  it("rate limits by normalized proxy identity", async () => { const request=(prefix:string)=>fetch(`${baseUrl}/api/v1/intelligence`,{method:"POST",headers:{"Content-Type":"application/json","X-Forwarded-For":`${prefix}, 203.0.113.9`},body:JSON.stringify({ticker:"NVDA",tier:"snapshot"})}); const a=await request("198.51.100.10"), b=await request("198.51.100.11"); assert.equal(a.status,402); assert.equal(b.status,402); assert.equal(a.headers.get("ratelimit-remaining"),"29"); assert.equal(b.headers.get("ratelimit-remaining"),"28"); });
  it("returns JSON for malformed JSON", async () => { const response=await fetch(`${baseUrl}/api/v1/intelligence`,{method:"POST",headers:{"Content-Type":"application/json"},body:"{"}); assert.equal(response.status,400); assert.deepEqual(await response.json(),{x402Version:2,error:"malformed JSON body"}); });
  it("returns 405 and Allow for unsupported methods", async () => { const response=await fetch(`${baseUrl}/api/v1/intelligence`); assert.equal(response.status,405); assert.equal(response.headers.get("allow"),"POST"); });
});

describe("canonical tiered x402 challenge", () => {
  for (const [tier, amount] of [["snapshot","10000"],["analysis","50000"],["insight","100000"]] as const) it(`${tier} uses ${amount}`, async()=>{ const response=await post({ticker:"nvda",tier}); assert.equal(response.status,402); const header=response.headers.get("payment-required"); assert.ok(header); const c=JSON.parse(Buffer.from(header,"base64").toString("utf8")); assert.equal(c.x402Version,2); assert.equal(c.accepts[0].amount,amount); assert.equal(c.accepts[0].network,"eip155:46630"); assert.equal(c.accepts[0].resource,undefined); assert.equal(c.resource.url.endsWith("/api/v1/intelligence"),true); });
  it("rejects malformed payloads", async()=>{ const response=await post({ticker:"NVDA",tier:"snapshot"},{"PAYMENT-SIGNATURE":"not-base64"}); assert.equal(response.status,400); assert.ok(response.headers.get("payment-required")); assert.match((await response.json()).error,/malformed PAYMENT-SIGNATURE/); });
  it("rejects unsupported symbols and tiers before payment", async()=>{ assert.equal((await post({ticker:"GME",tier:"snapshot"})).status,400); assert.equal((await post({ticker:"NVDA",tier:"premium"})).status,400); });
  it("keeps deterministic server-owned terms",()=>{ assert.equal(normalizeTier("analysis"),"analysis"); assert.equal(normalizeTier("bad"),null); const c=paymentRequired("insight"); assert.equal(c.accepts[0].amount,"100000"); assert.equal(c.accepts[0].payTo,"0xb3D0265a0e9Ab5C4B39c5E7735958572BE16E985"); });
});
