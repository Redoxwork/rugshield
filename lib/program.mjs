// Shared Rug Shield program client (Node: keeper, API functions, scripts; browser: app).
import * as anchorNs from "@anchor-lang/core";
import BN from "bn.js";
const anchor = anchorNs.default ?? anchorNs;
const { AnchorProvider, Program } = anchor;
export { anchor };
import { PublicKey } from "@solana/web3.js";
import idl from "./idl.json" with { type: "json" };

export { idl, BN };
export const PROGRAM_ID = new PublicKey(idl.address);
export const USDC_DECIMALS = 6;
export const MIRROR_DECIMALS = 6;
export const STATUS = ["active", "paid", "expired"];

// v2 = loophole-patched pool; every PDA is prefixed with the seed version.
export const SEED_VERSION = "v3";
const pda = (...seeds) => PublicKey.findProgramAddressSync([Buffer.from(SEED_VERSION), ...seeds], PROGRAM_ID)[0];
export const poolPda = () => pda(Buffer.from("pool"));
export const usdcMintPda = () => pda(Buffer.from("usdc"));
export const vaultPda = () => pda(Buffer.from("vault"));
export const mirrorPda = (mainnetMint) => pda(Buffer.from("mirror"), new PublicKey(mainnetMint).toBuffer());
export const coinPda = (mainnetMint) => pda(Buffer.from("coin"), new PublicKey(mainnetMint).toBuffer());
export const positionPda = (owner) => pda(Buffer.from("position"), new PublicKey(owner).toBuffer());
export const holderPda = (owner, mainnetMint) => pda(Buffer.from("holder"), new PublicKey(owner).toBuffer(), new PublicKey(mainnetMint).toBuffer());
export const coverPda = (id) => {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(BigInt(id));
  return pda(Buffer.from("cover"), b);
};

export function getProgram(connection, wallet) {
  const provider = new AnchorProvider(connection, wallet, { commitment: "confirmed" });
  return new Program(idl, provider);
}

/** Read-only program (no signer needed). */
export function readProgram(connection) {
  const dummy = {
    publicKey: PublicKey.default,
    signTransaction: async (t) => t,
    signAllTransactions: async (t) => t,
  };
  return getProgram(connection, dummy);
}

export const toUsdc = (bn) => Number(bn.toString()) / 10 ** USDC_DECIMALS;
export const fromUsdc = (n) => new BN(Math.round(n * 10 ** USDC_DECIMALS).toString());

export function decodePool(p) {
  const cfg = p.cfg;
  const backer = toUsdc(p.backerAssets);
  const reserve = toUsdc(p.reserve);
  const locked = toUsdc(p.locked);
  const pending = toUsdc(p.pendingPayout);
  const capacity = backer + reserve;
  return {
    admin: p.admin.toBase58(),
    keeper: p.keeper.toBase58(),
    usdcMint: p.usdcMint.toBase58(),
    backerAssets: backer,
    reserve,
    treasury: toUsdc(p.treasury),
    locked,
    capacity,
    free: Math.max(0, Math.min(capacity - locked, backer)),
    pendingPayout: pending,
    exitAssets: Math.max(0, backer - Math.max(0, pending - reserve)),
    utilization: capacity > 0 ? locked / capacity : 0,
    totalShares: Number(p.totalShares.toString()),
    coverCount: Number(p.coverCount.toString()),
    activeCovers: Number(p.activeCovers.toString()),
    totalPremiums: toUsdc(p.totalPremiums),
    totalPaid: toUsdc(p.totalPaid),
    rugsPaid: Number(p.rugsPaid.toString()),
    rugRateBps: [...p.rugRateBps],
    tierPremiumBps: [...p.tierPremiumBps],
    rateSamples: [...p.rateSamples],
    ratesTs: Number(p.ratesTs.toString()),
    cfg: {
      minPremiumBps: cfg.minPremiumBps,
      maxPremiumBps: cfg.maxPremiumBps,
      marginBps: cfg.marginBps,
      utilPremiumBps: cfg.utilPremiumBps,
      maxUtilBps: cfg.maxUtilBps,
      payoutBps: cfg.payoutBps,
      feeBps: cfg.feeBps,
      reserveShareBps: cfg.reserveShareBps,
      coinCapBps: cfg.coinCapBps,
      triggerDropBps: cfg.triggerDropBps,
      maxCoverUsdc: toUsdc(cfg.maxCoverUsdc),
      coverSecs: Number(cfg.coverSecs.toString()),
      waitSecs: Number(cfg.waitSecs.toString()),
      sustainSecs: Number(cfg.sustainSecs.toString()),
      backerLockSecs: Number(cfg.backerLockSecs.toString()),
    },
  };
}

export function decodeCover(pubkey, c) {
  return {
    address: pubkey.toBase58(),
    id: Number(c.id.toString()),
    owner: c.owner.toBase58(),
    mainnetMint: c.mainnetMint.toBase58(),
    mirrorMint: c.mirrorMint.toBase58(),
    tokenAmount: Number(c.tokenAmount.toString()) / 10 ** MIRROR_DECIMALS,
    insuredValue: toUsdc(c.insuredValue),
    payout: toUsdc(c.payout),
    premium: toUsdc(c.premium),
    premiumBps: c.premiumBps,
    tier: c.tier,
    startPrice: c.startPrice,
    lastPrice: c.lastPrice,
    boughtTs: Number(c.boughtTs.toString()),
    startTs: Number(c.startTs.toString()),
    endTs: Number(c.endTs.toString()),
    belowSince: Number(c.belowSince.toString()),
    triggerDropBps: c.triggerDropBps,
    sustainSecs: Number(c.sustainSecs.toString()),
    paid: toUsdc(c.paid),
    status: STATUS[c.status] || "unknown",
  };
}

/**
 * Same premium maths as the program, so the UI can preview it.
 * Returns null when the cover can't be sold (pool full / coin cap / too big).
 */
export function previewPremium(pool, coinLocked, insuredValue, tier, walletInsured = 0) {
  const c = pool.cfg;
  if (insuredValue <= 0) return null;
  if (walletInsured + insuredValue > c.maxCoverUsdc) return { error: `Max $${c.maxCoverUsdc} of cover per wallet per coin (you have $${walletInsured})` };
  const payout = (insuredValue * c.payoutBps) / 10_000;
  const capacity = pool.capacity;
  if (capacity <= 0) return { error: "Pool is empty" };
  if (insuredValue > c.maxCoverUsdc) return { error: `Max cover is $${c.maxCoverUsdc}` };
  const utilAfterBps = Math.floor(((pool.locked + payout) * 10_000) / capacity);
  if (utilAfterBps > c.maxUtilBps) return { error: "Pool is full right now" };
  const coinCap = (capacity * c.coinCapBps) / 10_000;
  if (coinLocked + payout > coinCap) return { error: "This coin has hit its cover cap" };
  const ramp = Math.floor((c.utilPremiumBps * utilAfterBps) / c.maxUtilBps);
  const premiumBps = pool.tierPremiumBps[tier] + ramp;
  return { payout, premiumBps, premium: (insuredValue * premiumBps) / 10_000, utilAfterBps };
}

/** All covers, read by PDA (cheap getMultipleAccounts instead of getProgramAccounts). */
export async function fetchAllCovers(program, coverCount) {
  const out = [];
  for (let i = 0; i < coverCount; i += 100) {
    const keys = [];
    for (let j = i; j < Math.min(coverCount, i + 100); j++) keys.push(coverPda(j));
    const accs = await program.account.cover.fetchMultiple(keys);
    accs.forEach((a, k) => a && out.push(decodeCover(keys[k], a)));
  }
  return out;
}
