// Locked live numbers (see How It Works). Demo scripts override timings only.
import BN from "bn.js";
import { fromUsdc } from "./program.mjs";

export const LIVE_CONFIG = {
  minPremiumBps: 200,       // 2% floor
  maxPremiumBps: 3000,      // 30% cap
  marginBps: 13000,         // premium = rug rate × payout × 1.3
  utilPremiumBps: 300,      // up to +3% as the pool fills
  maxUtilBps: 9000,         // pool "full" at 90%
  payoutBps: 8000,          // pays 80% of insured value
  feeBps: 1000,             // 10% of premium
  reserveShareBps: 5000,    // half of fee to reserve
  coinCapBps: 1000,         // 10% of pool per coin
  triggerDropBps: 8000,     // down 80%
  maxCoverUsdc: fromUsdc(1000),
  coverSecs: new BN(7 * 24 * 3600),
  waitSecs: new BN(3600),
  sustainSecs: new BN(24 * 3600), // a crash must hold a full day: Solana coins often dump and bounce
  backerLockSecs: new BN(7 * 24 * 3600), // deposits stay at least one cover period
};

// Risk tiers, judged at quote time from CoinGecko pool data. The backtest measures
// each tier the same way at the historical entry point, so live and measured tiers match.
export const TIERS = [
  { id: 0, name: "Established", rule: "30+ days old, $250k+ daily volume", minAgeDays: 30, minVol: 250_000 },
  { id: 1, name: "Solid", rule: "7+ days old, $50k+ daily volume", minAgeDays: 7, minVol: 50_000 },
  { id: 2, name: "Young", rule: "under 7 days old or under $50k daily volume", minAgeDays: 0, minVol: 0, either: true },
  { id: 3, name: "Fresh", rule: "under 7 days old and under $50k daily volume", minAgeDays: 0, minVol: 0 },
];
export function classifyTier(ageDays, vol24) {
  if (ageDays >= 30 && vol24 >= 250_000) return 0;
  if (ageDays >= 7 && vol24 >= 50_000) return 1;
  if (ageDays >= 7 || vol24 >= 50_000) return 2;
  return 3;
}

// Conservative starting rates (7-day rug %, in bps) until the CoinGecko backtest runs.
export const PROVISIONAL_RUG_RATES = [300, 600, 1200, 2000];
