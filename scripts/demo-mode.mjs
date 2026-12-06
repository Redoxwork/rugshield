// Switch pool timings for recording the demo video. `on` = 1 min wait, 3 min sustain; `off` = live numbers.
import fs from "node:fs"; import os from "node:os";
import { Keypair } from "@solana/web3.js";
import BN from "bn.js";
import { anchor, getProgram, poolPda, decodePool } from "../lib/program.mjs";
import { LIVE_CONFIG } from "../lib/config.mjs";
import { ctx } from "../lib/server.mjs";
const admin = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(process.env.ADMIN_KEYPAIR || `${os.homedir()}/.config/solana/id.json`, "utf8"))));
const { connection, keeper } = ctx();
const prog = getProgram(connection, new anchor.Wallet(admin));
const mode = process.argv[2];
const over = mode === "on" ? { waitSecs: new BN(60), sustainSecs: new BN(180) }
  : mode === "expire-test" ? { waitSecs: new BN(0), sustainSecs: new BN(1), coverSecs: new BN(2) } : {};
await prog.methods.updateConfig({ ...LIVE_CONFIG, ...over }, keeper.publicKey).accounts({ admin: admin.publicKey, pool: poolPda() }).rpc();
const p = decodePool(await prog.account.pool.fetch(poolPda()));
console.log(`mode=${mode || "off"}`, { wait: p.cfg.waitSecs, sustain: p.cfg.sustainSecs, cover: p.cfg.coverSecs });
