//! Rug Shield — parametric rug cover for long-tail Solana memecoins.
//!
//! Backers deposit USDC into one pool and earn premiums. Traders buy 7-day cover
//! on a coin they hold. A keeper watches CoinGecko onchain prices; if the coin
//! stays 80%+ below its cover-start price for the full sustain window, the pool
//! pays 80% of the insured value straight to the trader's wallet.
//!
//! Devnet build: the pool's USDC is a fake mint the program controls, and coins
//! are "mirror" mints of real mainnet tokens so they can be priced live.

use anchor_lang::prelude::*;
use anchor_spl::associated_token::AssociatedToken;
use anchor_spl::token::{self, Mint, MintTo, Token, TokenAccount, Transfer};

declare_id!("Bqg2geqVPCwcETbHxPx5Yc6k2TPj14i8Z37ZrM5wBqBD");

const BPS: u64 = 10_000;
const USDC_DECIMALS: u8 = 6;
const FAUCET_USDC: u64 = 1_000 * 1_000_000; // 1,000 test USDC per call
const MAX_MIRROR_FAUCET: u64 = 1_000_000_000_000_000_000; // per call cap (raw units)

pub const STATUS_ACTIVE: u8 = 0;
pub const STATUS_PAID: u8 = 1;
pub const STATUS_EXPIRED: u8 = 2;

#[program]
pub mod rug_shield {
    use super::*;

    pub fn init_pool(ctx: Context<InitPool>, cfg: PoolConfig, keeper: Pubkey) -> Result<()> {
        cfg.validate()?;
        let pool = &mut ctx.accounts.pool;
        pool.admin = ctx.accounts.admin.key();
        pool.keeper = keeper;
        pool.usdc_mint = ctx.accounts.usdc_mint.key();
        pool.vault = ctx.accounts.vault.key();
        pool.cfg = cfg;
        pool.bump = ctx.bumps.pool;
        Ok(())
    }

    pub fn update_config(ctx: Context<AdminOnly>, cfg: PoolConfig, keeper: Pubkey) -> Result<()> {
        cfg.validate()?;
        let pool = &mut ctx.accounts.pool;
        pool.cfg = cfg;
        pool.keeper = keeper;
        Ok(())
    }

    /// Devnet only: mint 1,000 fake USDC to the caller.
    pub fn faucet_usdc(ctx: Context<FaucetUsdc>) -> Result<()> {
        let seeds: &[&[u8]] = &[b"pool", &[ctx.accounts.pool.bump]];
        token::mint_to(
            CpiContext::new_with_signer(
                ctx.accounts.token_program.key(),
                MintTo {
                    mint: ctx.accounts.usdc_mint.to_account_info(),
                    to: ctx.accounts.user_usdc.to_account_info(),
                    authority: ctx.accounts.pool.to_account_info(),
                },
                &[seeds],
            ),
            FAUCET_USDC,
        )
    }

    /// Devnet only: create (once) a mirror mint for a real mainnet token.
    pub fn create_mirror(_ctx: Context<CreateMirror>, _mainnet_mint: Pubkey) -> Result<()> {
        Ok(())
    }

    /// Devnet only: mint mirror tokens so a tester "holds" the coin.
    pub fn faucet_mirror(ctx: Context<FaucetMirror>, _mainnet_mint: Pubkey, amount: u64) -> Result<()> {
        require!(amount > 0 && amount <= MAX_MIRROR_FAUCET, RugError::BadAmount);
        let seeds: &[&[u8]] = &[b"pool", &[ctx.accounts.pool.bump]];
        token::mint_to(
            CpiContext::new_with_signer(
                ctx.accounts.token_program.key(),
                MintTo {
                    mint: ctx.accounts.mirror_mint.to_account_info(),
                    to: ctx.accounts.user_mirror.to_account_info(),
                    authority: ctx.accounts.pool.to_account_info(),
                },
                &[seeds],
            ),
            amount,
        )
    }

    /// Backer deposits USDC and receives pool shares.
    pub fn deposit(ctx: Context<Deposit>, amount: u64) -> Result<()> {
        require!(amount > 0, RugError::BadAmount);
        let pool = &mut ctx.accounts.pool;
        let shares = if pool.total_shares == 0 || pool.backer_assets == 0 {
            amount
        } else {
            mul_div(amount, pool.total_shares, pool.backer_assets)?
        };
        require!(shares > 0, RugError::BadAmount);

        token::transfer(
            CpiContext::new(
                ctx.accounts.token_program.key(),
                Transfer {
                    from: ctx.accounts.user_usdc.to_account_info(),
                    to: ctx.accounts.vault.to_account_info(),
                    authority: ctx.accounts.user.to_account_info(),
                },
            ),
            amount,
        )?;

        pool.backer_assets = pool.backer_assets.checked_add(amount).ok_or(RugError::Math)?;
        pool.total_shares = pool.total_shares.checked_add(shares).ok_or(RugError::Math)?;

        let pos = &mut ctx.accounts.position;
        pos.owner = ctx.accounts.user.key();
        pos.bump = ctx.bumps.position;
        pos.shares = pos.shares.checked_add(shares).ok_or(RugError::Math)?;
        pos.deposited = pos.deposited.checked_add(amount).ok_or(RugError::Math)?;
        Ok(())
    }

    /// Backer burns shares for USDC. Only USDC not locked behind live covers can leave.
    pub fn withdraw(ctx: Context<Withdraw>, shares: u64) -> Result<()> {
        let pos = &mut ctx.accounts.position;
        require!(shares > 0 && shares <= pos.shares, RugError::BadAmount);
        let pool = &mut ctx.accounts.pool;
        let amount = mul_div(shares, pool.backer_assets, pool.total_shares)?;
        require!(amount <= pool.free_backer_assets(), RugError::FundsLocked);

        let seeds: &[&[u8]] = &[b"pool", &[pool.bump]];
        token::transfer(
            CpiContext::new_with_signer(
                ctx.accounts.token_program.key(),
                Transfer {
                    from: ctx.accounts.vault.to_account_info(),
                    to: ctx.accounts.user_usdc.to_account_info(),
                    authority: pool.to_account_info(),
                },
                &[seeds],
            ),
            amount,
        )?;

        pool.backer_assets -= amount;
        pool.total_shares -= shares;
        pos.shares -= shares;
        pos.withdrawn = pos.withdrawn.saturating_add(amount);
        Ok(())
    }

    /// Trader buys cover. Co-signed by the keeper, which supplies the CoinGecko
    /// price quote and the coin's risk check. Holdings are verified on-chain.
    pub fn buy_cover(ctx: Context<BuyCover>, args: BuyCoverArgs) -> Result<()> {
        let pool = &mut ctx.accounts.pool;
        let cfg = pool.cfg;
        let now = Clock::get()?.unix_timestamp;

        require!(args.insured_value > 0, RugError::BadAmount);
        require!(args.insured_value <= cfg.max_cover_usdc, RugError::CoverTooBig);
        require!(args.token_amount > 0, RugError::BadAmount);
        require!(
            ctx.accounts.owner_mirror.amount >= args.token_amount,
            RugError::NotHeld
        );
        require!(args.start_price > 0.0, RugError::BadPrice);
        require!(
            args.quote_ts <= now && now - args.quote_ts <= 120,
            RugError::StaleQuote
        );

        // Full possible payout is locked now, so every cover is fully backed.
        let payout = mul_div(args.insured_value, cfg.payout_bps as u64, BPS)?;
        let capacity = pool.capacity();
        require!(capacity > 0, RugError::PoolFull);
        let locked_after = pool.locked.checked_add(payout).ok_or(RugError::Math)?;
        let util_after_bps = mul_div(locked_after, BPS, capacity)?;
        require!(util_after_bps <= cfg.max_util_bps as u64, RugError::PoolFull);

        let coin = &mut ctx.accounts.coin;
        let coin_cap = mul_div(capacity, cfg.coin_cap_bps as u64, BPS)?;
        let coin_after = coin.locked.checked_add(payout).ok_or(RugError::Math)?;
        require!(coin_after <= coin_cap, RugError::CoinCapReached);

        // Premium: base + utilisation ramp + risk add-on.
        let ramp = mul_div(cfg.util_premium_bps as u64, util_after_bps, cfg.max_util_bps as u64)?;
        let mut premium_bps = cfg.base_premium_bps as u64 + ramp;
        if args.risky {
            premium_bps += cfg.risk_premium_bps as u64;
        }
        let premium = mul_div(args.insured_value, premium_bps, BPS)?;
        require!(premium > 0, RugError::BadAmount);
        require!(premium <= args.max_premium, RugError::Slippage);

        token::transfer(
            CpiContext::new(
                ctx.accounts.token_program.key(),
                Transfer {
                    from: ctx.accounts.owner_usdc.to_account_info(),
                    to: ctx.accounts.vault.to_account_info(),
                    authority: ctx.accounts.owner.to_account_info(),
                },
            ),
            premium,
        )?;

        let fee = mul_div(premium, cfg.fee_bps as u64, BPS)?;
        let to_reserve = mul_div(fee, cfg.reserve_share_bps as u64, BPS)?;
        pool.reserve += to_reserve;
        pool.treasury += fee - to_reserve;
        pool.backer_assets += premium - fee;
        pool.locked = locked_after;
        pool.total_premiums += premium;
        pool.active_covers += 1;

        coin.mainnet_mint = args.mainnet_mint;
        coin.bump = ctx.bumps.coin;
        coin.locked = coin_after;

        let id = pool.cover_count;
        pool.cover_count += 1;

        let cover = &mut ctx.accounts.cover;
        cover.id = id;
        cover.owner = ctx.accounts.owner.key();
        cover.mainnet_mint = args.mainnet_mint;
        cover.mirror_mint = ctx.accounts.mirror_mint.key();
        cover.token_amount = args.token_amount;
        cover.insured_value = args.insured_value;
        cover.payout = payout;
        cover.premium = premium;
        cover.premium_bps = premium_bps as u16;
        cover.risky = args.risky;
        cover.start_price = args.start_price;
        cover.bought_ts = now;
        cover.start_ts = now + cfg.wait_secs;
        cover.end_ts = now + cfg.wait_secs + cfg.cover_secs;
        cover.below_since = 0;
        cover.last_price = args.start_price;
        cover.status = STATUS_ACTIVE;
        cover.bump = ctx.bumps.cover;

        emit!(CoverBought {
            id,
            owner: cover.owner,
            mainnet_mint: cover.mainnet_mint,
            insured_value: cover.insured_value,
            premium,
            payout,
        });
        Ok(())
    }

    /// Keeper records whether the coin is currently below the rug line.
    /// Only state changes need a transaction; the timestamp makes the
    /// "sustained for hours" rule checkable on-chain.
    pub fn mark_price(ctx: Context<KeeperCover>, price: f64, below: bool) -> Result<()> {
        let cover = &mut ctx.accounts.cover;
        let now = Clock::get()?.unix_timestamp;
        require!(cover.status == STATUS_ACTIVE, RugError::NotActive);
        require!(price >= 0.0, RugError::BadPrice);
        let line = cover.start_price * (BPS - ctx.accounts.pool.cfg.trigger_drop_bps as u64) as f64
            / BPS as f64;
        require!(below == (price <= line), RugError::BadPrice);

        cover.last_price = price;
        if below {
            // A drop only counts if it starts while the cover is live.
            if cover.below_since == 0 && now >= cover.start_ts && now <= cover.end_ts {
                cover.below_since = now;
            }
        } else {
            cover.below_since = 0;
        }
        Ok(())
    }

    /// Keeper settles a confirmed rug: pays 80% of insured value to the trader.
    pub fn trigger_rug(ctx: Context<TriggerRug>) -> Result<()> {
        let pool = &mut ctx.accounts.pool;
        let cover = &mut ctx.accounts.cover;
        let coin = &mut ctx.accounts.coin;
        let now = Clock::get()?.unix_timestamp;

        require!(cover.status == STATUS_ACTIVE, RugError::NotActive);
        require!(cover.below_since != 0, RugError::NotRugged);
        require!(
            now - cover.below_since >= pool.cfg.sustain_secs,
            RugError::NotSustained
        );

        let payout = cover.payout;
        let from_reserve = payout.min(pool.reserve);
        let from_backers = payout - from_reserve;
        require!(from_backers <= pool.backer_assets, RugError::Math);

        let seeds: &[&[u8]] = &[b"pool", &[pool.bump]];
        token::transfer(
            CpiContext::new_with_signer(
                ctx.accounts.token_program.key(),
                Transfer {
                    from: ctx.accounts.vault.to_account_info(),
                    to: ctx.accounts.owner_usdc.to_account_info(),
                    authority: pool.to_account_info(),
                },
                &[seeds],
            ),
            payout,
        )?;

        pool.reserve -= from_reserve;
        pool.backer_assets -= from_backers;
        pool.locked -= payout;
        pool.total_paid += payout;
        pool.active_covers -= 1;
        pool.rugs_paid += 1;
        coin.locked = coin.locked.saturating_sub(payout);
        cover.status = STATUS_PAID;

        emit!(RugPaid {
            id: cover.id,
            owner: cover.owner,
            payout,
            last_price: cover.last_price,
        });
        Ok(())
    }

    /// Anyone can close out a cover that ended without a rug, freeing its lock.
    pub fn expire_cover(ctx: Context<ExpireCover>) -> Result<()> {
        let pool = &mut ctx.accounts.pool;
        let cover = &mut ctx.accounts.cover;
        let coin = &mut ctx.accounts.coin;
        let now = Clock::get()?.unix_timestamp;

        require!(cover.status == STATUS_ACTIVE, RugError::NotActive);
        // Leave room for a drop that started near the end to finish confirming.
        require!(now > cover.end_ts + pool.cfg.sustain_secs, RugError::NotEnded);
        require!(cover.below_since == 0, RugError::PendingRug);

        pool.locked -= cover.payout;
        pool.active_covers -= 1;
        coin.locked = coin.locked.saturating_sub(cover.payout);
        cover.status = STATUS_EXPIRED;
        Ok(())
    }
}

// ---------- helpers ----------

fn mul_div(a: u64, b: u64, c: u64) -> Result<u64> {
    require!(c > 0, RugError::Math);
    let r = (a as u128) * (b as u128) / (c as u128);
    u64::try_from(r).map_err(|_| error!(RugError::Math))
}

// ---------- state ----------

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, InitSpace)]
pub struct PoolConfig {
    pub base_premium_bps: u16,   // 300 = 3%
    pub util_premium_bps: u16,   // +300 at max utilisation
    pub risk_premium_bps: u16,   // +100 for young / thin coins
    pub max_util_bps: u16,       // 9000 = pool "full" at 90%
    pub payout_bps: u16,         // 8000 = pays 80%
    pub fee_bps: u16,            // 1000 = 10% of premium
    pub reserve_share_bps: u16,  // 5000 = half the fee to reserve
    pub coin_cap_bps: u16,       // 1000 = 10% of pool per coin
    pub trigger_drop_bps: u16,   // 8000 = down 80%
    pub max_cover_usdc: u64,     // 1,000 USDC
    pub cover_secs: i64,         // 7 days
    pub wait_secs: i64,          // 1 hour
    pub sustain_secs: i64,       // 6 hours
}

impl PoolConfig {
    fn validate(&self) -> Result<()> {
        require!(
            self.max_util_bps > 0
                && self.max_util_bps <= 10_000
                && self.payout_bps <= 10_000
                && self.fee_bps <= 10_000
                && self.reserve_share_bps <= 10_000
                && self.coin_cap_bps <= 10_000
                && self.trigger_drop_bps > 0
                && self.trigger_drop_bps < 10_000
                && self.cover_secs > 0
                && self.wait_secs >= 0
                && self.sustain_secs >= 0,
            RugError::BadConfig
        );
        Ok(())
    }
}

#[account]
#[derive(InitSpace)]
pub struct Pool {
    pub admin: Pubkey,
    pub keeper: Pubkey,
    pub usdc_mint: Pubkey,
    pub vault: Pubkey,
    pub cfg: PoolConfig,
    pub total_shares: u64,
    pub backer_assets: u64, // USDC owned by backers (deposits + premiums − losses)
    pub reserve: u64,       // first-loss reserve funded by fees
    pub treasury: u64,      // Rug Shield's cut
    pub locked: u64,        // max payouts of all live covers
    pub cover_count: u64,
    pub active_covers: u64,
    pub total_premiums: u64,
    pub total_paid: u64,
    pub rugs_paid: u64,
    pub bump: u8,
}

impl Pool {
    pub fn capacity(&self) -> u64 {
        self.backer_assets + self.reserve
    }
    /// Backer USDC not needed to back live covers (reserve absorbs locks first).
    pub fn free_backer_assets(&self) -> u64 {
        self.capacity().saturating_sub(self.locked).min(self.backer_assets)
    }
}

#[account]
#[derive(InitSpace)]
pub struct Position {
    pub owner: Pubkey,
    pub shares: u64,
    pub deposited: u64,
    pub withdrawn: u64,
    pub bump: u8,
}

#[account]
#[derive(InitSpace)]
pub struct CoinExposure {
    pub mainnet_mint: Pubkey,
    pub locked: u64,
    pub bump: u8,
}

#[account]
#[derive(InitSpace)]
pub struct Cover {
    pub id: u64,
    pub owner: Pubkey,
    pub mainnet_mint: Pubkey,
    pub mirror_mint: Pubkey,
    pub token_amount: u64,
    pub insured_value: u64,
    pub payout: u64,
    pub premium: u64,
    pub premium_bps: u16,
    pub risky: bool,
    pub start_price: f64,
    pub last_price: f64,
    pub bought_ts: i64,
    pub start_ts: i64,
    pub end_ts: i64,
    pub below_since: i64,
    pub status: u8,
    pub bump: u8,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone)]
pub struct BuyCoverArgs {
    pub mainnet_mint: Pubkey,
    pub token_amount: u64,
    pub insured_value: u64,
    pub start_price: f64,
    pub risky: bool,
    pub quote_ts: i64,
    pub max_premium: u64,
}

// ---------- accounts ----------

#[derive(Accounts)]
pub struct InitPool<'info> {
    #[account(mut)]
    pub admin: Signer<'info>,
    #[account(init, payer = admin, space = 8 + Pool::INIT_SPACE, seeds = [b"pool"], bump)]
    pub pool: Box<Account<'info, Pool>>,
    #[account(
        init, payer = admin, seeds = [b"usdc"], bump,
        mint::decimals = USDC_DECIMALS, mint::authority = pool
    )]
    pub usdc_mint: Box<Account<'info, Mint>>,
    #[account(
        init, payer = admin, seeds = [b"vault"], bump,
        token::mint = usdc_mint, token::authority = pool
    )]
    pub vault: Box<Account<'info, TokenAccount>>,
    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
    pub rent: Sysvar<'info, Rent>,
}

#[derive(Accounts)]
pub struct AdminOnly<'info> {
    pub admin: Signer<'info>,
    #[account(mut, seeds = [b"pool"], bump = pool.bump, has_one = admin)]
    pub pool: Account<'info, Pool>,
}

#[derive(Accounts)]
pub struct FaucetUsdc<'info> {
    #[account(mut)]
    pub user: Signer<'info>,
    #[account(seeds = [b"pool"], bump = pool.bump)]
    pub pool: Box<Account<'info, Pool>>,
    #[account(mut, address = pool.usdc_mint)]
    pub usdc_mint: Box<Account<'info, Mint>>,
    #[account(
        init_if_needed, payer = user,
        associated_token::mint = usdc_mint, associated_token::authority = user
    )]
    pub user_usdc: Box<Account<'info, TokenAccount>>,
    pub token_program: Program<'info, Token>,
    pub associated_token_program: Program<'info, AssociatedToken>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
#[instruction(mainnet_mint: Pubkey)]
pub struct CreateMirror<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(seeds = [b"pool"], bump = pool.bump)]
    pub pool: Box<Account<'info, Pool>>,
    #[account(
        init, payer = payer, seeds = [b"mirror", mainnet_mint.as_ref()], bump,
        mint::decimals = 6, mint::authority = pool
    )]
    pub mirror_mint: Box<Account<'info, Mint>>,
    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
    pub rent: Sysvar<'info, Rent>,
}

#[derive(Accounts)]
#[instruction(mainnet_mint: Pubkey)]
pub struct FaucetMirror<'info> {
    #[account(mut)]
    pub user: Signer<'info>,
    #[account(seeds = [b"pool"], bump = pool.bump)]
    pub pool: Box<Account<'info, Pool>>,
    #[account(mut, seeds = [b"mirror", mainnet_mint.as_ref()], bump)]
    pub mirror_mint: Box<Account<'info, Mint>>,
    #[account(
        init_if_needed, payer = user,
        associated_token::mint = mirror_mint, associated_token::authority = user
    )]
    pub user_mirror: Box<Account<'info, TokenAccount>>,
    pub token_program: Program<'info, Token>,
    pub associated_token_program: Program<'info, AssociatedToken>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct Deposit<'info> {
    #[account(mut)]
    pub user: Signer<'info>,
    #[account(mut, seeds = [b"pool"], bump = pool.bump)]
    pub pool: Box<Account<'info, Pool>>,
    #[account(
        init_if_needed, payer = user, space = 8 + Position::INIT_SPACE,
        seeds = [b"position", user.key().as_ref()], bump
    )]
    pub position: Box<Account<'info, Position>>,
    #[account(mut, token::mint = pool.usdc_mint, token::authority = user)]
    pub user_usdc: Box<Account<'info, TokenAccount>>,
    #[account(mut, address = pool.vault)]
    pub vault: Box<Account<'info, TokenAccount>>,
    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct Withdraw<'info> {
    pub user: Signer<'info>,
    #[account(mut, seeds = [b"pool"], bump = pool.bump)]
    pub pool: Box<Account<'info, Pool>>,
    #[account(
        mut, seeds = [b"position", user.key().as_ref()], bump = position.bump,
        constraint = position.owner == user.key() @ RugError::NotOwner
    )]
    pub position: Box<Account<'info, Position>>,
    #[account(mut, token::mint = pool.usdc_mint, token::authority = user)]
    pub user_usdc: Box<Account<'info, TokenAccount>>,
    #[account(mut, address = pool.vault)]
    pub vault: Box<Account<'info, TokenAccount>>,
    pub token_program: Program<'info, Token>,
}

#[derive(Accounts)]
#[instruction(args: BuyCoverArgs)]
pub struct BuyCover<'info> {
    #[account(mut)]
    pub owner: Signer<'info>,
    #[account(address = pool.keeper @ RugError::NotKeeper)]
    pub keeper: Signer<'info>,
    #[account(mut, seeds = [b"pool"], bump = pool.bump)]
    pub pool: Box<Account<'info, Pool>>,
    #[account(
        init, payer = owner, space = 8 + Cover::INIT_SPACE,
        seeds = [b"cover", pool.cover_count.to_le_bytes().as_ref()], bump
    )]
    pub cover: Box<Account<'info, Cover>>,
    #[account(
        init_if_needed, payer = owner, space = 8 + CoinExposure::INIT_SPACE,
        seeds = [b"coin", args.mainnet_mint.as_ref()], bump
    )]
    pub coin: Box<Account<'info, CoinExposure>>,
    #[account(seeds = [b"mirror", args.mainnet_mint.as_ref()], bump)]
    pub mirror_mint: Box<Account<'info, Mint>>,
    #[account(token::mint = mirror_mint, token::authority = owner)]
    pub owner_mirror: Box<Account<'info, TokenAccount>>,
    #[account(mut, token::mint = pool.usdc_mint, token::authority = owner)]
    pub owner_usdc: Box<Account<'info, TokenAccount>>,
    #[account(mut, address = pool.vault)]
    pub vault: Box<Account<'info, TokenAccount>>,
    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct KeeperCover<'info> {
    #[account(address = pool.keeper @ RugError::NotKeeper)]
    pub keeper: Signer<'info>,
    #[account(seeds = [b"pool"], bump = pool.bump)]
    pub pool: Box<Account<'info, Pool>>,
    #[account(mut)]
    pub cover: Box<Account<'info, Cover>>,
}

#[derive(Accounts)]
pub struct TriggerRug<'info> {
    #[account(address = pool.keeper @ RugError::NotKeeper)]
    pub keeper: Signer<'info>,
    #[account(mut, seeds = [b"pool"], bump = pool.bump)]
    pub pool: Box<Account<'info, Pool>>,
    #[account(mut)]
    pub cover: Box<Account<'info, Cover>>,
    #[account(mut, seeds = [b"coin", cover.mainnet_mint.as_ref()], bump = coin.bump)]
    pub coin: Box<Account<'info, CoinExposure>>,
    #[account(
        mut,
        associated_token::mint = pool.usdc_mint,
        associated_token::authority = cover.owner
    )]
    pub owner_usdc: Box<Account<'info, TokenAccount>>,
    #[account(mut, address = pool.vault)]
    pub vault: Box<Account<'info, TokenAccount>>,
    pub token_program: Program<'info, Token>,
}

#[derive(Accounts)]
pub struct ExpireCover<'info> {
    #[account(mut, seeds = [b"pool"], bump = pool.bump)]
    pub pool: Box<Account<'info, Pool>>,
    #[account(mut)]
    pub cover: Box<Account<'info, Cover>>,
    #[account(mut, seeds = [b"coin", cover.mainnet_mint.as_ref()], bump = coin.bump)]
    pub coin: Box<Account<'info, CoinExposure>>,
}

// ---------- events & errors ----------

#[event]
pub struct CoverBought {
    pub id: u64,
    pub owner: Pubkey,
    pub mainnet_mint: Pubkey,
    pub insured_value: u64,
    pub premium: u64,
    pub payout: u64,
}

#[event]
pub struct RugPaid {
    pub id: u64,
    pub owner: Pubkey,
    pub payout: u64,
    pub last_price: f64,
}

#[error_code]
pub enum RugError {
    #[msg("Invalid amount")]
    BadAmount,
    #[msg("Math overflow")]
    Math,
    #[msg("Invalid config")]
    BadConfig,
    #[msg("Pool is full")]
    PoolFull,
    #[msg("This coin has hit its cover cap")]
    CoinCapReached,
    #[msg("Cover is above the per-cover maximum")]
    CoverTooBig,
    #[msg("You don't hold enough of this coin")]
    NotHeld,
    #[msg("Bad price")]
    BadPrice,
    #[msg("Quote expired, refresh it")]
    StaleQuote,
    #[msg("Premium moved above your max")]
    Slippage,
    #[msg("Funds are locked behind live covers")]
    FundsLocked,
    #[msg("Cover is not active")]
    NotActive,
    #[msg("Coin is not below the rug line")]
    NotRugged,
    #[msg("Drop has not lasted long enough")]
    NotSustained,
    #[msg("Cover has not ended yet")]
    NotEnded,
    #[msg("A rug is being confirmed for this cover")]
    PendingRug,
    #[msg("Only the keeper can do this")]
    NotKeeper,
    #[msg("Not your position")]
    NotOwner,
}
