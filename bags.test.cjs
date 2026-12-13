/* Tests for the Jalur B Bags integration (read-only).
 * Run: node --test bags.test.cjs   (from ~/workspace/agent-id-hackathon/)
 * No network, no real API key: the Bags API is mocked with the response
 * shapes from https://docs.bags.fm (token-launch, lifetime-fees, quote).
 * A fake key ("TEST_FAKE_KEY") is used only to prove the header is forwarded.
 */
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const bags = require("./frontend/bags.js");
const proxy = require("./netlify/functions/bags.js");

const WSOL = "So11111111111111111111111111111111111111112";
const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";

const MOCK_LAUNCH = {
  success: true,
  response: {
    name: "Mock Token", symbol: "MOCK", description: "Mock launch for tests.",
    image: "https://example.invalid/mock.png", tokenMint: "BagsMock111111111111111111111111111111111",
    status: "LAUNCHED", createdAt: "2026-01-01T00:00:00Z",
    launchWallet: "LaunchWallet1111111111111111111111111111111",
    creatorFeeBps: 100, quoteMint: WSOL, website: "https://example.invalid",
  },
};

test("isMint validates base58 mints", () => {
  assert.equal(bags.isMint(WSOL), true);
  assert.equal(bags.isMint(USDC), true);
  assert.equal(bags.isMint("0x7dead81bf3dc2e0c90535b2d0c51b043ac3f0460"), false); // hex, not base58
  assert.equal(bags.isMint("too-short"), false);
  assert.equal(bags.isMint(""), false);
  assert.equal(bags.isMint("0OIl"), false); // ambiguous base58 chars excluded
});

test("lamportsToSol converts bigint strings exactly", () => {
  assert.equal(bags.lamportsToSol("1000000000"), "1");
  assert.equal(bags.lamportsToSol("123456789"), "0.123456789");
  assert.equal(bags.lamportsToSol("0"), "0");
  assert.equal(bags.lamportsToSol("2500000000000"), "2500");
});

test("formatTokenAmount uses known decimals, raw otherwise", () => {
  assert.equal(bags.formatTokenAmount("1000000000", WSOL), "1");
  assert.equal(bags.formatTokenAmount("2500000", USDC), "2.5");
  assert.equal(bags.formatTokenAmount("12345", "UnknownMint11111111111111111111111111"), "12345");
});

test("bagsEndpoint uses the documented paths (fees is /token-launch/lifetime-fees)", () => {
  assert.deepEqual(bags.bagsEndpoint("token-launch", { tokenMint: WSOL }),
    { path: "/token-launch", query: { tokenMint: WSOL } });
  assert.deepEqual(bags.bagsEndpoint("fees", { tokenMint: WSOL }),
    { path: "/token-launch/lifetime-fees", query: { tokenMint: WSOL } });
  assert.deepEqual(bags.bagsEndpoint("quote", { inputMint: WSOL, outputMint: USDC, amount: "1000000000" }),
    { path: "/trade/quote", query: { inputMint: WSOL, outputMint: USDC, amount: "1000000000", slippageMode: "auto" } });
  assert.throws(() => bags.bagsEndpoint("launch", {}), /unknown Bags action/);
});

test("classifyBagsError maps 401/404/429 to actionable messages", () => {
  assert.match(bags.classifyBagsError(401, { error: "API key is required. Please provide x-api-key header." }), /401/);
  assert.match(bags.classifyBagsError(404, {}), /Not found on Bags/);
  assert.match(bags.classifyBagsError(429, {}), /Rate-limited/);
  assert.match(bags.classifyBagsError(500, { error: "boom" }), /boom/);
});

test("renderTokenLaunchHtml escapes HTML and shows key fields", () => {
  const html = bags.renderTokenLaunchHtml({ ...MOCK_LAUNCH.response, name: "<script>alert(1)</script>" });
  assert.doesNotMatch(html, /<script>alert/);
  assert.match(html, /MOCK/);
  assert.match(html, /bags\.fm\/token\//);
});

test("proxy handler: no BAGS_API_KEY -> 503, never calls upstream", async () => {
  delete process.env.BAGS_API_KEY;
  let called = false;
  const origFetch = global.fetch;
  global.fetch = async () => { called = true; throw new Error("must not be called"); };
  try {
    const res = await proxy.handler({ queryStringParameters: { action: "token-launch", tokenMint: WSOL } });
    assert.equal(res.statusCode, 503);
    assert.match(res.body, /BAGS_API_KEY is not configured/);
    assert.equal(called, false);
  } finally { global.fetch = origFetch; }
});

test("proxy handler: fake key is forwarded, upstream JSON passed through with status", async () => {
  process.env.BAGS_API_KEY = "TEST_FAKE_KEY";
  const seen = {};
  const origFetch = global.fetch;
  global.fetch = async (url, opts) => {
    seen.url = url; seen.headers = opts.headers;
    return { status: 200, text: async () => JSON.stringify(MOCK_LAUNCH) };
  };
  try {
    const res = await proxy.handler({ queryStringParameters: { action: "token-launch", tokenMint: WSOL } });
    assert.equal(res.statusCode, 200);
    assert.equal(JSON.parse(res.body).response.symbol, "MOCK");
    assert.equal(seen.headers["x-api-key"], "TEST_FAKE_KEY");
    assert.match(seen.url, /public-api-v2\.bags\.fm\/api\/v1\/token-launch\?tokenMint=/);
  } finally { global.fetch = origFetch; delete process.env.BAGS_API_KEY; }
});

test("proxy handler: bad mint / unknown action -> 400, no upstream call", async () => {
  process.env.BAGS_API_KEY = "TEST_FAKE_KEY";
  let called = false;
  const origFetch = global.fetch;
  global.fetch = async () => { called = true; throw new Error("must not be called"); };
  try {
    const bad = await proxy.handler({ queryStringParameters: { action: "fees", tokenMint: "nope" } });
    assert.equal(bad.statusCode, 400);
    const unknown = await proxy.handler({ queryStringParameters: { action: "launch", tokenMint: WSOL } });
    assert.equal(unknown.statusCode, 400);
    assert.equal(called, false);
  } finally { global.fetch = origFetch; delete process.env.BAGS_API_KEY; }
});

test("client: proxy returns JSON -> used directly, no key needed", async () => {
  const fetchImpl = async () => ({
    ok: true, status: 200,
    text: async () => JSON.stringify(MOCK_LAUNCH),
  });
  const out = await bags.bagsTokenLaunch(WSOL, { fetchImpl });
  assert.equal(out.symbol, "MOCK");
});

test("client: proxy missing (HTML 404) + no key -> clear 'not configured' error, no crash", async () => {
  const fetchImpl = async () => ({
    ok: false, status: 404,
    text: async () => "<!DOCTYPE html><html><body>404</body></html>",
  });
  await assert.rejects(
    () => bags.bagsTokenLaunch(WSOL, { fetchImpl, apiKey: "" }),
    /not configured/i
  );
});

test("client: proxy missing + runtime key -> direct call with x-api-key header", async () => {
  const calls = [];
  const fetchImpl = async (url, opts) => {
    calls.push({ url, opts });
    if (url.startsWith("/.netlify")) {
      return { ok: false, status: 404, text: async () => "<html>404</html>" };
    }
    return { ok: true, status: 200, text: async () => JSON.stringify({ success: true, response: "123456789" }) };
  };
  const fees = await bags.bagsLifetimeFees(WSOL, { fetchImpl, apiKey: "TEST_FAKE_KEY" });
  assert.equal(fees, "123456789");
  assert.equal(bags.lamportsToSol(fees), "0.123456789");
  const direct = calls.find((c) => c.url.includes("public-api-v2"));
  assert.ok(direct, "direct Bags call was made");
  assert.equal(direct.opts.headers["x-api-key"], "TEST_FAKE_KEY");
  assert.match(direct.url, /token-launch\/lifetime-fees\?tokenMint=/);
});

test("client: proxy returns upstream 401 -> authoritative error, no direct retry", async () => {
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    return {
      ok: false, status: 401,
      text: async () => JSON.stringify({ success: false, error: "API key is required. Please provide x-api-key header." }),
    };
  };
  await assert.rejects(
    () => bags.bagsTokenLaunch(WSOL, { fetchImpl, apiKey: "TEST_FAKE_KEY" }),
    /401/
  );
  assert.equal(calls.length, 1, "must not retry direct after an authoritative proxy 401");
});

test("client: quote parses docs-shaped response", async () => {
  const mockQuote = {
    success: true,
    response: {
      requestId: "r1", inAmount: "1000000000", inputMint: WSOL,
      outAmount: "150000000", outputMint: USDC, minOutAmount: "148500000",
      priceImpactPct: "0.12", slippageBps: 100,
      routePlan: [{ venue: "DAMM v2", inAmount: "1000000000", outAmount: "150000000" }],
      platformFee: { amount: "1000000", feeBps: 100 },
    },
  };
  const fetchImpl = async () => ({ ok: true, status: 200, text: async () => JSON.stringify(mockQuote) });
  const q = await bags.bagsTradeQuote(WSOL, USDC, "1000000000", { fetchImpl });
  assert.equal(q.outAmount, "150000000");
  const html = bags.renderQuoteHtml(q, WSOL, USDC);
  assert.match(html, /150/); // 150 USDC after 6-decimal formatting
  assert.match(html, /DAMM v2/);
});
