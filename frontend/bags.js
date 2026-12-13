/* Agent Quests — Bags API panel (Jalur B, read-only).
 *
 * The Bags Hackathon rule "use the Bags API" is satisfied by calling the
 * Bags public API (https://public-api-v2.bags.fm/api/v1) from this page:
 *   GET /token-launch?tokenMint=...          — token launch record
 *   GET /token-launch/lifetime-fees?tokenMint=... — lifetime fees (lamports, string)
 *   GET /trade/quote?inputMint&outputMint&amount — swap quote (read-only)
 * All three require an `x-api-key` header and return 401 without one
 * (verified live 4 Dec 2026 — no public unauthenticated endpoint exists).
 *
 * THE API KEY MUST NEVER BE IN THIS FILE, in app.js, or in the repo.
 * Key handling, in order of preference:
 *   1. Netlify Function proxy `/.netlify/functions/bags` — the function
 *      (netlify/functions/bags.js in the repo) reads BAGS_API_KEY from the
 *      Netlify site environment and forwards the request. The browser
 *      never sees the key. This is the production path once the function
 *      is deployed (see README "Bags integration").
 *   2. A key pasted by the visitor into the password field on this page.
 *      It lives only in memory for this tab (never localStorage, never
 *      sent anywhere except directly to public-api-v2.bags.fm), and only
 *      as a fallback when the proxy is not deployed / not configured.
 *   3. Neither: the panel shows a clear "not configured" message and the
 *      rest of the page keeps working. Nothing here ever crashes the page.
 *
 * No dependencies, no build step. Pure helpers are exported for Node
 * testing (same pattern as app.js); all DOM wiring is guarded by
 * `typeof document !== "undefined"`.
 */
"use strict";

const BAGS = {
  API_BASE: "https://public-api-v2.bags.fm/api/v1",
  PROXY_PATH: "/.netlify/functions/bags",
  // Well-known Solana mints used as form defaults (not Bags tokens).
  WSOL_MINT: "So11111111111111111111111111111111111111112",
  USDC_MINT: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
  // Decimals for the two well-known mints only; anything else is shown raw.
  KNOWN_DECIMALS: {
    So11111111111111111111111111111111111111112: 9,
    EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v: 6,
  },
  RATE_LIMIT_PER_HOUR: 5000,
};

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

// Base58, 32–44 chars — the shape of a Solana mint / public key.
const isMint = (s) => /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(String(s || "").trim());

const trimMint = (s) => String(s || "").trim();

function lamportsToSol(lamports) {
  // Input is a decimal string (may exceed Number.MAX_SAFE_INTEGER).
  try {
    const v = BigInt(String(lamports));
    const whole = v / 1000000000n;
    const frac = (v % 1000000000n).toString().padStart(9, "0").replace(/0+$/, "");
    return frac ? `${whole}.${frac}` : `${whole}`;
  } catch (_) {
    return String(lamports);
  }
}

// Format a raw token amount using known decimals, else return the raw string.
function formatTokenAmount(raw, mint) {
  const decimals = BAGS.KNOWN_DECIMALS[mint];
  if (decimals === undefined || raw === undefined || raw === null) return String(raw ?? "");
  try {
    const v = BigInt(String(raw));
    const div = 10n ** BigInt(decimals);
    const whole = v / div;
    const frac = (v % div).toString().padStart(decimals, "0").replace(/0+$/, "");
    return frac ? `${whole}.${frac}` : `${whole}`;
  } catch (_) {
    return String(raw);
  }
}

function escapeHtml(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

// Map an upstream failure to a human-readable message. `body` is the parsed
// JSON error payload when available ({ success:false, error:"..." }).
function classifyBagsError(status, body) {
  const upstream = body && typeof body.error === "string" ? body.error : "";
  if (status === 401 || /api key is required/i.test(upstream) || /invalid api key/i.test(upstream)) {
    return "Bags API key missing or invalid (HTTP 401). Configure BAGS_API_KEY in the Netlify site environment, or paste a key in the field above — it stays in this tab only.";
  }
  if (status === 404) {
    return "Not found on Bags (HTTP 404) — this mint is not a Bags token launch, or the pair has no quote route.";
  }
  if (status === 429) {
    return `Rate-limited by the Bags API (HTTP 429). Limit is ${BAGS.RATE_LIMIT_PER_HOUR.toLocaleString("en-US")} requests/hour per key — wait a bit and retry.`;
  }
  if (upstream) return `Bags API error (HTTP ${status}): ${upstream}`;
  if (status) return `Bags API request failed (HTTP ${status}).`;
  return "Could not reach the Bags API — check your connection and retry.";
}

// ---------------------------------------------------------------------------
// Transport — proxy first, direct-with-key as fallback
// ---------------------------------------------------------------------------

// Endpoint map: action -> { path, params }
function bagsEndpoint(action, params) {
  if (action === "token-launch") {
    return { path: "/token-launch", query: { tokenMint: params.tokenMint } };
  }
  if (action === "fees") {
    // NOTE: the docs path is /token-launch/lifetime-fees (not /token/<mint>/...,
    // which 404s — verified live 4 Dec 2026).
    return { path: "/token-launch/lifetime-fees", query: { tokenMint: params.tokenMint } };
  }
  if (action === "quote") {
    return {
      path: "/trade/quote",
      query: {
        inputMint: params.inputMint,
        outputMint: params.outputMint,
        amount: String(params.amount),
        slippageMode: "auto",
      },
    };
  }
  throw new Error(`unknown Bags action: ${action}`);
}

function buildQuery(query) {
  return Object.entries(query)
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
    .join("&");
}

// One Bags read. Returns the parsed `response` payload on success.
// Throws an Error with a human-readable message otherwise.
// opts: { fetchImpl, proxyPath, apiKey } — fetchImpl defaults to global fetch.
async function bagsRequest(action, params, opts = {}) {
  const fetchImpl = opts.fetchImpl || (typeof fetch !== "undefined" ? fetch : null);
  if (!fetchImpl) throw new Error("fetch is not available in this environment.");
  const ep = bagsEndpoint(action, params);
  const qs = buildQuery(ep.query);
  const proxyPath = opts.proxyPath || BAGS.PROXY_PATH;

  // 1. Try the Netlify Function proxy (key stays server-side).
  let proxyMissing = false;
  try {
    const res = await fetchImpl(`${proxyPath}?action=${encodeURIComponent(action)}&${qs}`);
    const text = await res.text();
    let body = null;
    try { body = JSON.parse(text); } catch (_) { body = null; }
    if (body === null) {
      // Not JSON (e.g. Netlify's static 404 page) — the function is not deployed.
      proxyMissing = true;
    } else if (res.ok && body && body.success) {
      return body.response;
    } else if (res.status === 503 && body && /not configured/i.test(body.error || "")) {
      // Function is deployed but BAGS_API_KEY is not set on the site.
      proxyMissing = true;
    } else {
      // The proxy answered authoritatively (upstream 401/404/429/200-with-error).
      throw new Error(classifyBagsError(res.status, body));
    }
  } catch (e) {
    // A thrown classifyBagsError is authoritative — rethrow it unchanged.
    if (e && typeof e.message === "string" && /^(Bags API|Not found|Rate-limited)/.test(e.message)) throw e;
    // Network failure talking to the proxy (or proxyMissing flag set above):
    // fall through to the direct path / no-key error below.
    if (!proxyMissing && e && e.message && !/fetch/i.test(e.message)) throw e;
    proxyMissing = true;
  }

  // 2. Fallback: direct call, only with a key supplied at runtime (in-memory).
  const apiKey = (opts.apiKey || "").trim();
  if (!apiKey) {
    throw new Error(
      "Bags API is not configured: the Netlify proxy is not deployed/configured and no API key was entered. " +
      "Set BAGS_API_KEY in the Netlify site environment (see README), or paste a key above — it stays in this tab only."
    );
  }
  const res = await fetchImpl(`${BAGS.API_BASE}${ep.path}?${qs}`, {
    headers: { "x-api-key": apiKey },
  });
  const text = await res.text();
  let body = null;
  try { body = JSON.parse(text); } catch (_) { body = null; }
  if (res.ok && body && body.success) return body.response;
  throw new Error(classifyBagsError(res.status, body));
}

// Convenience wrappers (same opts shape as bagsRequest).
const bagsTokenLaunch = (tokenMint, opts) => bagsRequest("token-launch", { tokenMint }, opts);
const bagsLifetimeFees = (tokenMint, opts) => bagsRequest("fees", { tokenMint }, opts);
const bagsTradeQuote = (inputMint, outputMint, amount, opts) =>
  bagsRequest("quote", { inputMint, outputMint, amount }, opts);

// ---------------------------------------------------------------------------
// Rendering (pure string builders — no DOM access, unit-testable)
// ---------------------------------------------------------------------------

function renderTokenLaunchHtml(t) {
  if (!t || typeof t !== "object") return `<p class="muted">No token data returned.</p>`;
  const rows = [
    ["Name", t.name],
    ["Symbol", t.symbol],
    ["Status", t.status],
    ["Mint", t.tokenMint],
    ["Description", t.description],
    ["Created", t.createdAt],
    ["Launch wallet", t.launchWallet],
    ["Creator fee", t.creatorFeeBps !== undefined ? `${t.creatorFeeBps} bps` : undefined],
    ["Quote mint", t.quoteMint],
    ["Website", t.website],
    ["Twitter / X", t.twitter],
    ["Telegram", t.telegram],
  ].filter(([, v]) => v !== undefined && v !== null && v !== "");
  const img = t.image
    ? `<img class="bags-token-img" src="${escapeHtml(t.image)}" alt="Token image for ${escapeHtml(t.name || t.symbol || "token")}" loading="lazy">`
    : "";
  return `${img}<dl class="bags-kv">${rows.map(([k, v]) =>
    `<dt>${escapeHtml(k)}</dt><dd>${escapeHtml(v)}</dd>`).join("")}</dl>` +
    `<p class="muted"><a href="https://bags.fm/token/${escapeHtml(t.tokenMint || "")}">View on bags.fm</a></p>`;
}

function renderQuoteHtml(q, inputMint, outputMint) {
  if (!q || typeof q !== "object") return `<p class="muted">No quote returned.</p>`;
  const inAmt = formatTokenAmount(q.inAmount, inputMint);
  const outAmt = formatTokenAmount(q.outAmount, outputMint);
  const venues = Array.isArray(q.routePlan)
    ? [...new Set(q.routePlan.map((r) => r.venue).filter(Boolean))].join(", ")
    : "";
  const rows = [
    ["You pay (in)", `${inAmt}`],
    ["You receive (out)", `${outAmt}`],
    ["Minimum out", q.minOutAmount !== undefined ? formatTokenAmount(q.minOutAmount, outputMint) : undefined],
    ["Price impact", q.priceImpactPct !== undefined ? `${q.priceImpactPct}%` : undefined],
    ["Slippage", q.slippageBps !== undefined ? `${q.slippageBps} bps` : undefined],
    ["Route", venues || undefined],
    ["Platform fee", q.platformFee && q.platformFee.amount !== undefined
      ? `${q.platformFee.amount} (${q.platformFee.feeBps ?? "?"} bps)` : undefined],
  ].filter(([, v]) => v !== undefined && v !== null && v !== "");
  return `<dl class="bags-kv">${rows.map(([k, v]) =>
    `<dt>${escapeHtml(k)}</dt><dd>${escapeHtml(v)}</dd>`).join("")}</dl>` +
    `<p class="muted">Quote only — no swap is executed from this page.</p>`;
}

// ---------------------------------------------------------------------------
// DOM — guarded so this file can be loaded in Node for testing
// ---------------------------------------------------------------------------

if (typeof document !== "undefined") {
  const $ = (id) => document.getElementById(id);
  let runtimeApiKey = ""; // in-memory only; never persisted, never in the bundle

  function setStatus(msg, isError) {
    const el = $("bags-status");
    if (!el) return;
    el.textContent = msg;
    el.className = isError ? "error" : "muted";
  }

  function requestOpts() {
    return { apiKey: runtimeApiKey };
  }

  // Probe the proxy once at load so the panel can say which path it will use.
  async function probeProxy() {
    try {
      const res = await fetch(`${BAGS.PROXY_PATH}?action=token-launch&tokenMint=${BAGS.WSOL_MINT}`);
      const text = await res.text();
      let body = null;
      try { body = JSON.parse(text); } catch (_) { body = null; }
      if (body !== null && res.status === 503 && /not configured/i.test(body.error || "")) {
        setStatus("Bags proxy is deployed but BAGS_API_KEY is not set on Netlify yet — paste a key above to query directly, or ask the site owner to set the env var.");
        return "unconfigured";
      }
      if (body !== null) {
        setStatus("Bags proxy ready — queries go through the Netlify Function (no key needed in your browser).");
        return "ready";
      }
      setStatus("Bags proxy is not deployed on this site yet — paste an API key above to query the Bags API directly (key stays in this tab only).");
      return "missing";
    } catch (_) {
      setStatus("Could not reach the Bags proxy — paste an API key above to query the Bags API directly (key stays in this tab only).");
      return "missing";
    }
  }

  async function doTokenLookup() {
    const mint = trimMint($("bags-mint").value);
    const out = $("bags-token-result");
    const feesOut = $("bags-fees-result");
    if (!isMint(mint)) {
      out.innerHTML = `<p class="error">Enter a valid Solana token mint (base58, 32–44 characters). Copy it from the token page on bags.fm.</p>`;
      return;
    }
    out.innerHTML = `<p class="muted">Loading token data from the Bags API…</p>`;
    feesOut.innerHTML = "";
    try {
      const [launch, fees] = await Promise.all([
        bagsTokenLaunch(mint, requestOpts()),
        bagsLifetimeFees(mint, requestOpts()).catch((e) => ({ __error: e.message })),
      ]);
      out.innerHTML = renderTokenLaunchHtml(launch);
      if (fees && fees.__error) {
        feesOut.innerHTML = `<p class="error">Lifetime fees unavailable: ${escapeHtml(fees.__error)}</p>`;
      } else {
        // Lifetime fees arrive as a lamports string, e.g. "123456789".
        feesOut.innerHTML = `<p><strong>Lifetime fees:</strong> ${escapeHtml(lamportsToSol(fees))} SOL ` +
          `<span class="muted">(${escapeHtml(String(fees))} lamports, as reported by the Bags API)</span></p>`;
      }
      setStatus("Token data loaded from the Bags API.");
    } catch (e) {
      out.innerHTML = `<p class="error">${escapeHtml(e.message)}</p>`;
      setStatus("", false);
    }
  }

  async function doQuote() {
    const inputMint = trimMint($("bags-quote-in").value);
    const outputMint = trimMint($("bags-quote-out").value);
    const amountRaw = trimMint($("bags-quote-amount").value);
    const out = $("bags-quote-result");
    if (!isMint(inputMint) || !isMint(outputMint)) {
      out.innerHTML = `<p class="error">Both mints must be valid base58 Solana mints (32–44 characters).</p>`;
      return;
    }
    if (!/^\d+$/.test(amountRaw) || BigInt(amountRaw) <= 0n) {
      out.innerHTML = `<p class="error">Amount must be a positive integer in the input token's smallest unit (lamports for SOL — 1 SOL = 1,000,000,000).</p>`;
      return;
    }
    out.innerHTML = `<p class="muted">Getting a quote from the Bags API…</p>`;
    try {
      const q = await bagsTradeQuote(inputMint, outputMint, amountRaw, requestOpts());
      out.innerHTML = renderQuoteHtml(q, inputMint, outputMint);
      setStatus("Quote loaded from the Bags API.");
    } catch (e) {
      out.innerHTML = `<p class="error">${escapeHtml(e.message)}</p>`;
      setStatus("", false);
    }
  }

  document.addEventListener("DOMContentLoaded", () => {
    if (!$("bags-token-form")) return; // panel not present on this page
    $("bags-quote-in").value = BAGS.WSOL_MINT;
    $("bags-quote-out").value = BAGS.USDC_MINT;
    $("bags-quote-amount").value = "1000000000"; // 1 SOL in lamports
    $("bags-key").addEventListener("input", (e) => {
      runtimeApiKey = e.target.value.trim();
    });
    $("bags-token-form").addEventListener("submit", (e) => {
      e.preventDefault();
      doTokenLookup();
    });
    $("bags-quote-form").addEventListener("submit", (e) => {
      e.preventDefault();
      doQuote();
    });
    $("bags-sol-preset").addEventListener("click", () => {
      $("bags-quote-in").value = BAGS.WSOL_MINT;
      $("bags-quote-out").value = BAGS.USDC_MINT;
      $("bags-quote-amount").value = "1000000000";
    });
    probeProxy();
  });
}

if (typeof module !== "undefined" && module.exports) {
  module.exports = {
    BAGS, isMint, trimMint, lamportsToSol, formatTokenAmount,
    classifyBagsError, bagsEndpoint, buildQuery, bagsRequest,
    bagsTokenLaunch, bagsLifetimeFees, bagsTradeQuote,
    renderTokenLaunchHtml, renderQuoteHtml,
  };
}
