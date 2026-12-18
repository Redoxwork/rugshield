// Measure real 7-day rug rates per risk tier from CoinGecko onchain data, and (with --write)
// publish them onchain so premiums re-sync. Runs weekly via GitHub Actions.
//
// Method: sample Solana pools of many ages with Megafilter (dead pools included). For each pool,
// replay "buy cover" at several pool ages (1, 3, 7, 14, 30, 60 days). At each entry:
//   tier  = same rule the live app uses (pool age + 24h volume before entry)
//   rug   = after a 1h wait, the price stays ≥80% below entry for 24h, starting within 7 days
//           (or trading stops entirely while below the line = liquidity pulled)
// Rates are smoothed toward a conservative prior so thin tiers can't get cheap by luck.
//
// Needs a CoinGecko Analyst key: CG_API_KEY=... node scripts/backtest.mjs [--write]
import fs from "node:fs";
import { cg } from "../lib/coingecko.mjs";
import { TIERS, classifyTier, PROVISIONAL_RUG_RATES, LIVE_CONFIG } from "../lib/config.mjs";

const WRITE = process.argv.includes("--write");
const H = 3600;
const DROP = 0.8, SUSTAIN = 24 * H, WAIT = H, COVER = 7 * 24 * H;
const ENTRY_AGES_D = [1, 3, 7, 14, 30, 60];
const PRIOR_WEIGHT = 20; // prior counts as 20 coins at the provisional rate
const MIN_VOL24 = 5_000; // ignore entries with basically no trading (not coverable anyway)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const PACE = Number(process.env.BT_PACE_MS || 150);

if (!process.env.CG_API_KEY) {
  console.error("Set CG_API_KEY (CoinGecko Analyst key). Megafilter is a paid endpoint.");
  process.exit(1);
}

// 1. Sample pools across age bands (so every tier gets entries), dead pools included.
// Newest-first pages catch dead and quiet pools; volume-sorted pages on the older bands add the
// liquid coins the Established/Solid tiers need (those were empty with newest-first alone).
async function samplePools() {
  const bands = [[8, 15], [15, 31], [31, 61], [61, 120]];
  const pages = Number(process.env.BT_PAGES || 8);
  const volPages = Number(process.env.BT_VOL_PAGES || 4);
  const pools = new Map();
  const pass = async (minD, maxD, sort, n) => {
    for (let page = 1; page <= n; page++) {
      const q = new URLSearchParams({
        networks: "solana",
        pool_created_hour_min: String(minD * 24),
        pool_created_hour_max: String(maxD * 24),
        sort,
        page: String(page),
      });
      const r = await cg(`/pools/megafilter?${q}`).catch((e) => (console.error(e.message), null));
      await sleep(PACE);
      const data = r?.data || [];
      for (const p of data) pools.set(p.attributes.address, p);
      if (data.length < 20) break;
    }
  };
  for (const [minD, maxD] of bands) {
    await pass(minD, maxD, "pool_created_at_desc", pages);
    if (minD >= 31) await pass(minD, maxD, "h24_volume_usd_desc", volPages);
  }
  return [...pools.values()];
}

// 2. Replay one entry.
function replay(candles, entryT) {
  const before = candles.filter((c) => c.t > entryT - 24 * H && c.t <= entryT);
  const entry = before[before.length - 1];
  if (!entry || !(entry.c > 0)) return null;
  const vol24 = before.reduce((s, c) => s + c.v, 0);
  const line = entry.c * (1 - DROP);
  const start = entryT + WAIT, end = entryT + WAIT + COVER;
  let belowSince = null, minP = entry.c;
  for (const c of candles) {
    if (c.t <= start || c.t > end + SUSTAIN) continue; // a drop that starts in the week may finish confirming after it
    minP = Math.min(minP, c.c);
    if (c.c <= line) {
      if (belowSince == null && c.t > end) continue; // drops starting after the week don't count
      belowSince ??= c.t;
      if (c.t - belowSince >= SUSTAIN) return { vol24, rug: true, drop: minP / entry.c - 1 };
    } else belowSince = null;
  }
  // Trading stopped while below the line (no candles = nobody can sell) → rug.
  if (belowSince != null && end + SUSTAIN - belowSince >= SUSTAIN) return { vol24, rug: true, drop: minP / entry.c - 1 };
  return { vol24, rug: false, drop: minP / entry.c - 1 };
}

const now = Math.floor(Date.now() / 1000);
const pools = await samplePools();
console.log(`sampled ${pools.length} Solana pools`);
if (!pools.length) {
  // Megafilter is Analyst-only: a Demo key gets nothing here. Keep the current rates.
  // Megafilter is Analyst-only. With a free Demo key, skip cleanly so the
  // weekly job doesn't show as failed; the current onchain rates stay as they are.
  console.log("::notice::No pools sampled (Megafilter needs the CoinGecko Analyst key). Skipped, current rates unchanged.");
  process.exit(0);
}

const stats = TIERS.map(() => ({ n: 0, rugs: 0 }));
const skipped = { tooRecent: 0, noCandles: 0, noEntryPrice: 0, lowVolume: 0 };
const examples = [];
for (const p of pools) {
  const a = p.attributes;
  const created = Math.floor(Date.parse(a.pool_created_at) / 1000);
  for (const d of ENTRY_AGES_D) {
    const entryT = created + d * 24 * H;
    if (entryT + WAIT + COVER + SUSTAIN > now) { skipped.tooRecent++; continue; }
    const before = entryT + WAIT + COVER + SUSTAIN + H;
    const o = await cg(`/networks/solana/pools/${a.address}/ohlcv/hour?aggregate=1&limit=230&before_timestamp=${before}&currency=usd&token=base`).catch(() => null);
    await sleep(PACE);
    const candles = (o?.data?.attributes?.ohlcv_list || []).map((c) => ({ t: c[0], c: Number(c[4]), v: Number(c[5]) })).sort((x, y) => x.t - y.t);
    if (candles.length < 3) { skipped.noCandles++; continue; }
    const r = replay(candles, entryT);
    if (!r) { skipped.noEntryPrice++; continue; }
    if (r.vol24 < MIN_VOL24) { skipped.lowVolume++; continue; }
    const tier = classifyTier(d, r.vol24);
    stats[tier].n++;
    if (r.rug) {
      stats[tier].rugs++;
      if (examples.length < 8) examples.push({ name: a.name, tier: TIERS[tier].name, ageDays: d, drop: `${(r.drop * 100).toFixed(0)}%` });
    }
  }
  process.stdout.write(".");
}

// 3. Smooth, price, report.
const payout = LIVE_CONFIG.payoutBps / 10_000, margin = LIVE_CONFIG.marginBps / 10_000;
const priced = (rate) => Math.min(LIVE_CONFIG.maxPremiumBps, Math.max(LIVE_CONFIG.minPremiumBps, Math.floor(rate * payout * margin * 10_000))) / 10_000;
const smoothed = TIERS.map((t, i) => {
  const { n, rugs } = stats[i];
  const prior = PROVISIONAL_RUG_RATES[i] / 10_000;
  return (rugs + PRIOR_WEIGHT * prior) / (n + PRIOR_WEIGHT);
});
// Tiers are ordered safest → riskiest. A riskier tier never prices below a safer one: if a thin
// sample says otherwise (e.g. Fresh had no rugs by luck), it takes the safer tier's rate.
for (let i = 1; i < smoothed.length; i++) smoothed[i] = Math.max(smoothed[i], smoothed[i - 1]);
const tiers = TIERS.map((t, i) => {
  const { n, rugs } = stats[i];
  return { tier: i, name: t.name, rule: t.rule, n, rugs, raw: n ? rugs / n : null, rate: smoothed[i], premium: priced(smoothed[i]) };
});
const out = {
  at: new Date().toISOString(),
  pools: pools.length,
  entries: stats.reduce((s, x) => s + x.n, 0),
  rugs: stats.reduce((s, x) => s + x.rugs, 0),
  skipped,
  tiers,
  examples,
  formula: "premium = rug rate × 80% payout × 1.3 margin (2% floor, 30% cap)",
  note: "Solana pools 8–120 days old from CoinGecko Megafilter, dead pools included. Cover replayed at pool ages 1–60 days with hourly OHLCV. Rates smoothed toward a conservative prior; a riskier tier never prices below a safer one.",
};
fs.writeFileSync(new URL("../web/public/backtest.json", import.meta.url), JSON.stringify(out, null, 2));
console.log("\nskipped entries:", skipped);
console.table(tiers.map((t) => ({ tier: t.name, coins: t.n, rugs: t.rugs, raw: t.raw == null ? "-" : (t.raw * 100).toFixed(1) + "%", rate: (t.rate * 100).toFixed(1) + "%", premium: (t.premium * 100).toFixed(2) + "%" })));

// 4. Publish onchain: the program re-derives premiums from these rates with the same formula.
if (WRITE) {
  const { ctx } = await import("../lib/server.mjs");
  const { poolPda } = await import("../lib/program.mjs");
  const { program, keeper } = ctx();
  const rates = tiers.map((t) => Math.round(t.rate * 10_000));
  const samples = tiers.map((t) => t.n);
  const sig = await program.methods.setRugRates(rates, samples).accounts({ authority: keeper.publicKey, pool: poolPda() }).rpc();
  console.log("rates published onchain:", sig);
}
