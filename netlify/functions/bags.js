/* Netlify Function: Bags API proxy for Agent Quests (Jalur B, read-only).
 *
 * The browser calls /.netlify/functions/bags?action=token-launch|fees|quote&...
 * This function reads BAGS_API_KEY from the Netlify site environment
 * (Site settings -> Environment variables) and forwards the request to
 * https://public-api-v2.bags.fm/api/v1 with the `x-api-key` header.
 * The key is NEVER sent to the browser and NEVER committed to the repo.
 *
 * Allow-listed actions only (all read-only GETs):
 *   token-launch -> GET /token-launch?tokenMint=...
 *   fees         -> GET /token-launch/lifetime-fees?tokenMint=...
 *   quote        -> GET /trade/quote?inputMint&outputMint&amount&slippageMode=auto
 *
 * No token launch, no swap execution, no claim, no spending — this proxy
 * only forwards read-only queries.
 *
 * Deploying: this file lives in netlify/functions/ at the repo root.
 * The manual `deploy-dir` helper only uploads static files, so a function
 * is NOT deployed by that path. Enable it by either:
 *   a) linking the repo to the Netlify site (git deploy honours netlify.toml),
 *   b) `netlify deploy --functions netlify/functions` from the repo root
 *      with the Netlify CLI (needs a Netlify login / token), or
 *   c) setting the site's Functions directory to `netlify/functions` in the
 *      Netlify dashboard and triggering a deploy from the repo.
 * Until then the frontend falls back to a runtime-pasted key (in-memory
 * only) or shows a clear "not configured" message — see frontend/bags.js.
 */
"use strict";

const BAGS_API_BASE = "https://public-api-v2.bags.fm/api/v1";
const MINT_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

function json(statusCode, body) {
  return {
    statusCode,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
    body: JSON.stringify(body),
  };
}

function endpoints(action, q) {
  if (action === "token-launch") {
    if (!MINT_RE.test(q.tokenMint || "")) return { error: "tokenMint must be a valid base58 Solana mint (32-44 chars)." };
    return { path: "/token-launch", query: { tokenMint: q.tokenMint } };
  }
  if (action === "fees") {
    if (!MINT_RE.test(q.tokenMint || "")) return { error: "tokenMint must be a valid base58 Solana mint (32-44 chars)." };
    return { path: "/token-launch/lifetime-fees", query: { tokenMint: q.tokenMint } };
  }
  if (action === "quote") {
    if (!MINT_RE.test(q.inputMint || "") || !MINT_RE.test(q.outputMint || "")) {
      return { error: "inputMint and outputMint must be valid base58 Solana mints (32-44 chars)." };
    }
    if (!/^\d+$/.test(q.amount || "") || BigInt(q.amount) <= 0n) {
      return { error: "amount must be a positive integer in the input token's smallest unit." };
    }
    return {
      path: "/trade/quote",
      query: { inputMint: q.inputMint, outputMint: q.outputMint, amount: q.amount, slippageMode: "auto" },
    };
  }
  return { error: "unknown action — use token-launch, fees, or quote." };
}

async function handler(event) {
  const apiKey = process.env.BAGS_API_KEY;
  if (!apiKey) {
    return json(503, {
      success: false,
      error: "BAGS_API_KEY is not configured on this Netlify site. Set it in Site settings -> Environment variables, then redeploy.",
    });
  }
  const q = event.queryStringParameters || {};
  const ep = endpoints(q.action, q);
  if (ep.error) return json(400, { success: false, error: ep.error });

  const url = `${BAGS_API_BASE}${ep.path}?` + Object.entries(ep.query)
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join("&");
  try {
    const res = await fetch(url, { headers: { "x-api-key": apiKey } });
    const text = await res.text();
    let body = null;
    try { body = JSON.parse(text); } catch (_) { body = null; }
    if (body === null) {
      return json(502, { success: false, error: `Bags API returned a non-JSON response (HTTP ${res.status}).` });
    }
    // Pass the upstream status through so the frontend can classify 401/404/429.
    return json(res.status, body);
  } catch (e) {
    return json(502, { success: false, error: `Could not reach the Bags API: ${e.message}` });
  }
}

module.exports = { handler };
