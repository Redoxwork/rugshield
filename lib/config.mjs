// Locked live numbers (see How It Works). Demo scripts override timings only.
import BN from "bn.js";
import { fromUsdc } from "./program.mjs";

export const LIVE_CONFIG = {
  basePremiumBps: 300,      // 3% base
  utilPremiumBps: 300,      // up to +3% as the pool fills
  riskPremiumBps: 100,      // +1% young or thin coins
  maxUtilBps: 9000,         // pool "full" at 90%
  payoutBps: 8000,          // pays 80% of insured value
  feeBps: 1000,             // 10% of premium
  reserveShareBps: 5000,    // half of fee to reserve
  coinCapBps: 1000,         // 10% of pool per coin
  triggerDropBps: 8000,     // down 80%
  maxCoverUsdc: fromUsdc(1000),
  coverSecs: new BN(7 * 24 * 3600),
  waitSecs: new BN(3600),
  sustainSecs: new BN(6 * 3600),
  backerLockSecs: new BN(7 * 24 * 3600), // deposits stay at least one cover period
};
