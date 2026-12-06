# Rug Shield

Parametric rug insurance for long-tail Solana memecoins, settled with CoinGecko onchain prices.

Backers deposit USDC into a protection pool and earn premiums. Traders pay about 3% for 7 days of cover on a memecoin they hold. A keeper checks the coin's price on CoinGecko every 15 minutes. If the coin stays 80%+ below its cover-start price for 6 straight hours, the program pays the trader 80% of the insured value. No claims, no votes.

**Data by [CoinGecko API](https://www.coingecko.com/en/api)**

## Live on devnet

| | |
|---|---|
| Program | `Bqg2geqVPCwcETbHxPx5Yc6k2TPj14i8Z37ZrM5wBqBD` |
| Pool PDA | seeds `["v2", "pool"]` |
| Test USDC mint | `DNmBUKWZDjv4fctphoQ1kkFWXks4brtFujxZdJzXiTLk` |
| Keeper | `4kgYQauxTHCsA2oD1a76DscvrNT66FD9SrVdPQjRcVxH` |

## How it works

- **Anchor program** (`programs/rug_shield`): one USDC pool. `deposit`, `withdraw`, `buy_cover`, `mark_price`, `trigger_rug`, `expire_cover`. Every cover's full payout is locked when it's sold, so the pool is always fully collateralised.
- **Pricing**: 3% base, rising to 6% as the pool fills to 90%. +1% for coins under 7 days old or under $100k liquidity. Per-coin cap of 10% of the pool, $1,000 max per cover.
- **Fees**: 10% of each premium. Half goes to a reserve that takes losses first, half to Rug Shield.
- **CoinGecko** (`lib/coingecko.mjs`): token pools give a liquidity-weighted price across the top 5 pools. Token info gives the holder spread and the mint, freeze and honeypot flags. Pool OHLCV powers the backtest.
- **Keeper co-signs `buy_cover`** with the CoinGecko price and risk check. The program verifies the trader's holdings onchain.
- **Rug trigger is checkable onchain**: the keeper writes `below_since` when the price crosses the line, and `trigger_rug` only pays if it's been ≥ 6h.
- **Devnet copies**: each real mainnet coin gets a "mirror" mint (PDA `["mirror", mainnet_mint]`), so testers can hold the coin while it's priced live from CoinGecko.

## Loopholes closed

| Attack | Fix | Where |
|---|---|---|
| Insure the same tokens twice | Per-wallet, per-coin `Holder` account: total cover ≤ uncovered tokens held, ≤ $1,000 | program |
| Buy cover, sell, still claim | Payout scaled by tokens still held at payout | program |
| Pump, buy cover at the top, claim the fall | Start price = min(live, 6h average). Coins up 100%+ in 6h can't be covered | API |
| Dev buys cover then rugs | Coin's developer wallet (CoinGecko token info) is blocked | API |
| Backer sees a rug confirming, exits first | Withdrawals price in pending payouts | program |
| Backer grabs premiums, leaves before risk ends | 7-day lockup after each deposit | program |
| Deposit into a wiped pool / share inflation | Virtual shares offset | program |
| Rug by pulling all liquidity (no price) | Liquidity < $1k across pools = price $0 | keeper |
| Keeper goes offline, funds stuck | Anyone can expire a cover 2 days after it ends | program |
| Config change alters live covers | Each cover stores its own trigger % and sustain time | program |

`node scripts/attack-test.mjs` runs each attack against devnet (bypassing the API) and checks the program blocks it.

## Run locally

```bash
npm install
cp .env.example .env          # add CG_API_KEY, CG_PLAN=pro
node scripts/dev-api.mjs      # API on :8787
npx vite web                  # app on :5173
node scripts/keeper.mjs --loop 60
```

## Deploy (Netlify)

1. Push this repo to GitHub (Netlify ignores `keeper-keypair.json` and `.env`; never commit them).
2. Import it in Netlify. `netlify.toml` already sets the build and functions.
3. Environment variables: `CG_API_KEY`, `CG_PLAN=pro`, `KEEPER_SECRET` (the JSON array from `keeper-keypair.json`), optionally `RPC_URL` (a Helius devnet URL avoids public-RPC rate limits).
4. The `keeper` function runs every 15 minutes automatically.

## Scripts

- `scripts/setup-pool.mjs`: one-time pool init and seed (already done on devnet)
- `scripts/demo-mode.mjs on|off`: shortens wait and sustain to 1m/3m for recording, `off` restores live numbers
- `DEMO_CRASH=<mint> node scripts/keeper.mjs --loop 20`: the keeper sees that coin at 10% of its price, so a payout can be filmed. Devnet only.
- `scripts/backtest.mjs`: replays every Solana pool created 8–40 days ago through the trigger rules (needs an Analyst key) and writes `web/public/backtest.json`
- `scripts/attack-test.mjs`: devnet attack tests (double cover, sell-then-claim, backer lockup, pending-rug pricing, expiry)
