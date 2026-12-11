// Market crash rule: Rug Shield covers rugs, not market-wide crashes.
//
// The memecoin market's move since a cover was bought = the median price move of a fixed
// basket of big Solana memecoins (CoinGecko onchain prices). If the market is down, the
// cover's rug line moves down by the same amount: a coin only counts as rugged when it
// falls 80% MORE than the market. If the market is flat or up, nothing changes.
//
// The program doesn't need to know about this: the keeper sends a market-adjusted price
// (price ÷ market factor), and the program checks it against the usual 80% line.
import { cg, getPrice } from "./coingecko.mjs";

export const MARKET_BASKET = [
  { symbol: "BONK", mint: "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263" },
  { symbol: "WIF", mint: "EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm" },
  { symbol: "POPCAT", mint: "7GCihgDB8fe6KNjn2MYtkzZcRjQy3t9GHdC8uHYmW2hr" },
  { symbol: "FARTCOIN", mint: "9BB6NFEcjBCtnNLFko2FqVQBq8HHM13kCyYcdQbgpump" },
  { symbol: "PENGU", mint: "2zMMhcVQEXDtdE6vsFS7S7D5oUodfJHE8vd1gnBouauv" },
  { symbol: "TRUMP", mint: "6p6xgHyF7AeE6TZkSmFsko444wqoP15icUSqi2jfGiPN" },
];
const MIN_COINS = 3; // fewer usable coins than this = no adjustment (the trader gets the plain rule)

const median = (xs) => { const s = [...xs].sort((a, b) => a - b); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };

// The deepest pool per basket coin, looked up once per process.
const deepest = new Map();
async function deepestPool(mint) {
  if (deepest.has(mint)) return deepest.get(mint);
  const r = await cg(`/networks/solana/tokens/${mint}/pools?page=1`).catch(() => null);
  const pools = (r?.data || []).filter((p) => p.relationships?.base_token?.data?.id === `solana_${mint}`);
  pools.sort((a, b) => Number(b.attributes.reserve_in_usd || 0) - Number(a.attributes.reserve_in_usd || 0));
  const addr = pools[0]?.attributes?.address || null;
  if (addr) deepest.set(mint, addr);
  return addr;
}

// Hourly close at (or just before) a past time. Same hour → same answer, so it's cached.
const past = new Map();
async function priceAt(mint, ts) {
  const hour = Math.floor(ts / 3600) * 3600;
  const key = `${mint}:${hour}`;
  if (past.has(key)) return past.get(key);
  const pool = await deepestPool(mint);
  if (!pool) return null;
  const o = await cg(`/networks/solana/pools/${pool}/ohlcv/hour?aggregate=1&limit=3&before_timestamp=${hour + 3600}&currency=usd&token=base`).catch(() => null);
  const list = (o?.data?.attributes?.ohlcv_list || []).filter((c) => c[0] <= hour + 3600).sort((a, b) => b[0] - a[0]);
  const p = list.length ? Number(list[0][4]) : null;
  if (p > 0) past.set(key, p);
  return p > 0 ? p : null;
}

/**
 * How the memecoin market moved since `sinceTs`: { factor, move, coins }.
 * factor = min(1, median of now/then). 0.7 means the market is down 30%.
 */
export async function marketFactor(sinceTs) {
  const rows = await Promise.all(MARKET_BASKET.map(async (c) => {
    const [then, now] = await Promise.all([priceAt(c.mint, sinceTs), getPrice(c.mint).catch(() => null)]);
    return then > 0 && now > 0 ? { symbol: c.symbol, ratio: now / then } : null;
  }));
  const ok = rows.filter(Boolean);
  if (ok.length < MIN_COINS) return { factor: 1, move: null, coins: ok };
  const m = median(ok.map((r) => r.ratio));
  return { factor: Math.min(1, m), move: m - 1, coins: ok };
}

/** Price the program should judge: the coin's price with the market's fall taken out. */
export const marketAdjusted = (price, factor) => (factor > 0 ? price / factor : price);
