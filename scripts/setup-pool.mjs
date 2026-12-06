// One-time devnet setup: init the pool and seed it with backer USDC.
// Usage: node scripts/setup-pool.mjs [seedUsdc]
import fs from "node:fs";
import os from "node:os";
import { Connection, Keypair, PublicKey, Transaction, ComputeBudgetProgram } from "@solana/web3.js";
import { anchor } from "../lib/program.mjs";
const { Wallet } = anchor;
import { getAssociatedTokenAddressSync } from "@solana/spl-token";
import { LIVE_CONFIG, PROVISIONAL_RUG_RATES } from "../lib/config.mjs";
import { getProgram, poolPda, usdcMintPda, vaultPda, positionPda, BN, fromUsdc, decodePool } from "../lib/program.mjs";

const RPC = process.env.RPC_URL || "https://api.devnet.solana.com";
const load = (p) => Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(p, "utf8"))));
const admin = load(process.env.ADMIN_KEYPAIR || `${os.homedir()}/.config/solana/id.json`);
const keeper = load(process.env.KEEPER_KEYPAIR || "keeper-keypair.json");
const seed = Number(process.argv[2] || 25_000);


const connection = new Connection(RPC, "confirmed");
const program = getProgram(connection, new Wallet(admin));
const pool = poolPda();

const existing = await connection.getAccountInfo(pool);
if (!existing) {
  const sig = await program.methods
    .initPool(LIVE_CONFIG, keeper.publicKey, PROVISIONAL_RUG_RATES)
    .accounts({ admin: admin.publicKey, pool, usdcMint: usdcMintPda(), vault: vaultPda() })
    .rpc();
  console.log("Pool created:", sig);
} else {
  console.log("Pool already exists");
}

// Seed: faucet test USDC in batches, then deposit as the first backer.
const usdcMint = usdcMintPda();
const ata = getAssociatedTokenAddressSync(usdcMint, admin.publicKey);
const calls = Math.ceil(seed / 1000);
for (let i = 0; i < calls; i += 8) {
  const tx = new Transaction().add(ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 5000 }));
  for (let j = i; j < Math.min(calls, i + 8); j++) {
    tx.add(await program.methods.faucetUsdc().accounts({ user: admin.publicKey, pool, usdcMint, userUsdc: ata }).instruction());
  }
  await program.provider.sendAndConfirm(tx);
}
const bal = await connection.getTokenAccountBalance(ata);
console.log("Admin test USDC:", bal.value.uiAmountString);

await program.methods
  .deposit(fromUsdc(seed))
  .accounts({ user: admin.publicKey, pool, position: positionPda(admin.publicKey), userUsdc: ata, vault: vaultPda() })
  .rpc();

const p = decodePool(await program.account.pool.fetch(pool));
console.log("Pool:", { capacity: p.capacity, locked: p.locked, keeper: p.keeper, usdcMint: p.usdcMint });
