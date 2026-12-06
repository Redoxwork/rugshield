// CoinGecko onchain API helpers (Solana). Key stays server-side.
// CG_API_KEY + CG_PLAN=pro|demo -> CoinGecko API. With no key, falls back to
// GeckoTerminal's public API (CoinGecko's own onchain data, same shapes) for local dev.

const KEY = process.env.CG_API_KEY || "";
const PLAN = (process.env.CG_PLAN || "pro").toLowerCase();

function base() {
  if (!KEY) return { url: "https://api.geckoterminal.com/api/v2", headers: {} };
  if (PLAN === "demo")
    return { url: "https://api.coingecko.com/api/v3/onchain", headers: { "x-cg-demo-api-key": KEY } };
  return { url: "https://pro-api.coingecko.com/api/v3/onchain", headers: { "x-cg-pro-api-key": KEY } };
}

export async function cg(path, { retries = 2 } = {}) {
  const { url, headers } = base();
  for (let i = 0; ; i++) {
    const res = await fetch(url + path, { headers: { accept: "application/json", ...headers } });
    if (res.ok) return res.json();
    if (res.status === 404) return null;
    if (i >= retries) throw new Error(`CoinGecko ${res.status} on ${path}`);
    await new Promise((r) => setTimeout(r, 1500 * (i + 1)));
  }
}

// Locked eligibility rules (mirror the How It Works page).
export const RULES = {
  minAgeHours: 24,
  minLiquidityUsd: 25_000,
  maxTop10Pct: 50,
  riskyAgeDays: 7,
  riskyLiquidityUsd: 100_000,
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

export async function getPrice(mint) {
  const pools = await tokenPools(mint);
  return weightedPrice(pools);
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
  const change24h = num(pools[0].attributes.price_change_percentage?.h24);

  const checks = [
    { id: "age", label: `At least ${RULES.minAgeHours}h old`, pass: ageHours != null && ageHours >= RULES.minAgeHours, value: ageHours != null ? fmtAge(ageHours) : "unknown" },
    { id: "liq", label: `Liquidity at least $${(RULES.minLiquidityUsd / 1000).toFixed(0)}k`, pass: liquidity >= RULES.minLiquidityUsd, value: `$${Math.round(liquidity).toLocaleString("en-US")}` },
    { id: "holders", label: `Top 10 wallets hold ${RULES.maxTop10Pct}% or less`, pass: top10 != null && top10 <= RULES.maxTop10Pct, value: top10 != null ? `${top10.toFixed(1)}%` : "unknown" },
    { id: "mint", label: "Dev can't mint more", pass: info.mint_authority === "no", value: info.mint_authority ?? "unknown" },
    { id: "freeze", label: "Dev can't freeze wallets", pass: info.freeze_authority === "no", value: info.freeze_authority ?? "unknown" },
    { id: "honeypot", label: "Not flagged as a honeypot", pass: info.is_honeypot !== "yes", value: info.is_honeypot ?? "unknown" },
  ];
  const eligible = price > 0 && checks.every((c) => c.pass);
  const risky = (ageHours ?? 0) < RULES.riskyAgeDays * 24 || liquidity < RULES.riskyLiquidityUsd;

  return {
    found: true,
    mint,
    name: info.name,
    symbol: info.symbol,
    decimals: info.decimals,
    image: info.image_url && info.image_url !== "missing.png" ? info.image_url : null,
    price,
    liquidity,
    ageHours,
    top10,
    change24h,
    poolCount: pools.length,
    checks,
    eligible,
    risky,
  };
}

function fmtAge(h) {
  if (h < 48) return `${Math.floor(h)}h`;
  return `${Math.floor(h / 24)}d`;
}
