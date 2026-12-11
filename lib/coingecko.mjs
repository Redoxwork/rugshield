// CoinGecko onchain API helpers (Solana). Key stays server-side.
import { classifyTier, TIERS } from "./config.mjs";
// CG_API_KEY -> CoinGecko API. Works with a Pro/Analyst key or a free Demo key: the plan is
// detected on the first call (or forced with CG_PLAN=pro|demo). With no key, falls back to
// GeckoTerminal's public API (CoinGecko's own onchain data, same shapes) for local dev.

const KEY = process.env.CG_API_KEY || "";
const FORCED = (process.env.CG_PLAN || "").toLowerCase();
let PLAN = FORCED || "pro";
export const cgPlan = () => (KEY ? PLAN : "public");

function base() { return baseFor(PLAN); }
function baseFor(plan) {
  if (!KEY) return { url: "https://api.geckoterminal.com/api/v2", headers: {} };
  if (plan === "demo")
    return { url: "https://api.coingecko.com/api/v3/onchain", headers: { "x-cg-demo-api-key": KEY } };
  return { url: "https://pro-api.coingecko.com/api/v3/onchain", headers: { "x-cg-pro-api-key": KEY } };
}

// Short in-memory cache: the Insure screen, quote and keeper often ask for the same coin
// within seconds. Keeps us well inside CoinGecko rate limits.
const cache = new Map();
// How long each kind of data stays fresh enough: token info (holders, authorities)
// barely moves; prices need to be recent.
function ttl(path) {
  if (path.includes("/info")) return 10 * 60_000;
  if (path.includes("/ohlcv/")) return 5 * 60_000;
  if (path.includes("/megafilter")) return 10 * 60_000;
  return 30_000;
}

export async function cg(path, opts = {}) {
  const hit = cache.get(path);
  if (hit && Date.now() - hit.t < ttl(path)) return hit.v;
  const v = await cgFetch(path, opts);
  cache.set(path, { t: Date.now(), v });
  if (cache.size > 500) cache.delete(cache.keys().next().value);
  return v;
}

async function cgFetch(path, { retries = 3 } = {}) {
  const usedPlan = PLAN;
  const { url, headers } = baseFor(usedPlan);
  for (let i = 0; ; i++) {
    const res = await fetch(url + path, { headers: { accept: "application/json", ...headers } });
    if (res.ok) return res.json();
    if (res.status === 404) return null;
    // A Demo key is refused by the Pro host (and the other way round): switch once and retry.
    if (KEY && !FORCED && (res.status === 400 || res.status === 401) && i === 0) {
      // Try the other host. Set the plan explicitly (no toggling), so parallel calls can't flip it back.
      const other = usedPlan === "pro" ? "demo" : "pro";
      const b = baseFor(other);
      const retry = await fetch(b.url + path, { headers: { accept: "application/json", ...b.headers } });
      if (retry.ok) { PLAN = other; return retry.json(); }
      if (retry.status === 404) { PLAN = other; return null; }
    }
    if (i >= retries) throw new Error(`CoinGecko ${res.status} on ${path}`);
    // On a rate limit, serve slightly stale data rather than failing the page.
    const stale = cache.get(path);
    if (res.status === 429 && stale) return stale.v;
    await new Promise((r) => setTimeout(r, 1200 * (i + 1)));
  }
}

// Locked eligibility rules (mirror the How It Works page).
export const RULES = {
  minAgeHours: 24,
  minLiquidityUsd: 25_000,
  maxTop10Pct: 50,
  riskyAgeDays: 7,
  riskyLiquidityUsd: 100_000,
  maxPump6hPct: 100,          // can't insure a coin that just doubled (pump-then-claim)
  rugLiquidityUsd: 1_000,     // all pools drained below this = liquidity pulled = price 0
};

const num = (x) => (x == null ? null : Number(x));

/** Liquidity-weighted price across the coin's top pools (resists one rigged pool). */
export function weightedPrice(pools) {
  const usable = pools
    .map((p) => ({ price: num(p.attributes.token_price_usd ?? p.attributes.base_token_price_usd), liq: num(p.attributes.reserve_in_usd) || 0 }))
    .filter((p) => p.price > 0 && p.liq > 0)
    .sort((a, b) => b.liq - a.liq)
    .slice(0, 5);
  if (!usable.length) return null;
  const total = usable.reduce((s, p) => s + p.liq, 0);
  return usable.reduce((s, p) => s + p.price * (p.liq / total), 0);
}

async function tokenPools(mint) {
  const r = await cg(`/networks/solana/tokens/${mint}/pools?page=1`);
  // Only pools where this coin is the base token, so the price is *its* price.
  return (r?.data || []).filter((p) => p.relationships?.base_token?.data?.id === `solana_${mint}`);
}

/**
 * Keeper price. If the coin's pools have been drained (the classic "pull liquidity" rug),
 * CoinGecko's pool price can freeze or vanish, so we treat it as $0. A missing response
 * (API error) returns null instead, and the keeper just skips that round.
 */
export async function getPrice(mint) {
  const r = await cg(`/networks/solana/tokens/${mint}/pools?page=1`);
  if (r == null) return null;
  const pools = (r.data || []).filter((p) => p.relationships?.base_token?.data?.id === `solana_${mint}`);
  const liquidity = pools.reduce((s, p) => s + (num(p.attributes.reserve_in_usd) || 0), 0);
  if (liquidity < RULES.rugLiquidityUsd) return 0;
  return weightedPrice(pools);
}

/** Average hourly close of the deepest pool over the last 6h (pump-resistant reference). */
async function avgPrice6h(pools) {
  const top = [...pools].sort((a, b) => (num(b.attributes.reserve_in_usd) || 0) - (num(a.attributes.reserve_in_usd) || 0))[0];
  if (!top) return null;
  const o = await cg(`/networks/solana/pools/${top.attributes.address}/ohlcv/hour?aggregate=1&limit=6&currency=usd&token=base`).catch(() => null);
  const closes = (o?.data?.attributes?.ohlcv_list || []).map((c) => Number(c[4])).filter((x) => x > 0);
  if (!closes.length) return null;
  return closes.reduce((a, b) => a + b, 0) / closes.length;
}

/** Full coin check used on the Insure screen and before co-signing a cover. */
export async function checkCoin(mint) {
  const [infoRes, pools] = await Promise.all([
    cg(`/networks/solana/tokens/${mint}/info`),
    tokenPools(mint),
  ]);
  if (!infoRes || !pools.length) return { found: false };
  const info = infoRes.data.attributes;

  const price = weightedPrice(pools);
  const liquidity = pools.reduce((s, p) => s + (num(p.attributes.reserve_in_usd) || 0), 0);
  const firstPool = pools
    .map((p) => Date.parse(p.attributes.pool_created_at))
    .filter(Boolean)
    .sort((a, b) => a - b)[0];
  const ageHours = firstPool ? (Date.now() - firstPool) / 3.6e6 : null;
  const top10 = num(info.holders?.distribution_percentage?.top_10);
  const deepest = [...pools].sort((a, b) => (num(b.attributes.reserve_in_usd) || 0) - (num(a.attributes.reserve_in_usd) || 0))[0];
  const change24h = num(deepest.attributes.price_change_percentage?.h24);
  const change6h = num(deepest.attributes.price_change_percentage?.h6);
  // Cover starts from the LOWER of the live price and the 6h average,
  // so pumping a coin right before buying cover doesn't pay off.
  const avg6h = await avgPrice6h(pools);
  const startPrice = price > 0 ? Math.min(price, avg6h || price) : null;

  const checks = [
    { id: "age", label: `At least ${RULES.minAgeHours}h old`, pass: ageHours != null && ageHours >= RULES.minAgeHours, value: ageHours != null ? fmtAge(ageHours) : "unknown" },
    { id: "liq", label: `Liquidity at least $${(RULES.minLiquidityUsd / 1000).toFixed(0)}k`, pass: liquidity >= RULES.minLiquidityUsd, value: `$${Math.round(liquidity).toLocaleString("en-US")}` },
    { id: "holders", label: `Top 10 wallets hold ${RULES.maxTop10Pct}% or less`, pass: top10 != null && top10 <= RULES.maxTop10Pct, value: top10 != null ? `${top10.toFixed(1)}%` : "unknown" },
    { id: "mint", label: "Dev can't mint more", pass: info.mint_authority === "no", value: info.mint_authority ?? "unknown" },
    { id: "freeze", label: "Dev can't freeze wallets", pass: info.freeze_authority === "no", value: info.freeze_authority ?? "unknown" },
    { id: "honeypot", label: "Not flagged as a honeypot", pass: info.is_honeypot !== "yes", value: info.is_honeypot ?? "unknown" },
    { id: "pump", label: `Not up ${RULES.maxPump6hPct}%+ in the last 6h`, pass: !(change6h > RULES.maxPump6hPct), value: change6h != null ? `${change6h > 0 ? "+" : ""}${change6h.toFixed(0)}%` : "n/a" },
  ];
  const eligible = price > 0 && checks.every((c) => c.pass);
  const vol24 = num(deepest.attributes.volume_usd?.h24) || 0;
  const tier = classifyTier((ageHours ?? 0) / 24, vol24);

  return {
    found: true,
    mint,
    name: info.name,
    symbol: info.symbol,
    decimals: info.decimals,
    image: info.image_url && info.image_url !== "missing.png" ? info.image_url : null,
    price,
    startPrice,
    avg6h,
    developer: info.developer_address || null,
    liquidity,
    ageHours,
    top10,
    change24h,
    poolCount: pools.length,
    vol24,
    checks,
    eligible,
    tier,
    tierName: TIERS[tier].name,
  };
}

function fmtAge(h) {
  if (h < 48) return `${Math.floor(h)}h`;
  return `${Math.floor(h / 24)}d`;
}

/** Small live quote for the price tape: symbol, liquidity-weighted price, 24h change of deepest pool. */
export async function tapeQuote(mint) {
  const pools = await tokenPools(mint);
  if (!pools.length) return null;
  const deepest = [...pools].sort((a, b) => (num(b.attributes.reserve_in_usd) || 0) - (num(a.attributes.reserve_in_usd) || 0))[0];
  return {
    mint,
    symbol: (deepest.attributes.name || "").split(" / ")[0].replace(/^\$/, ""),
    price: weightedPrice(pools),
    change24h: num(deepest.attributes.price_change_percentage?.h24),
  };
}
