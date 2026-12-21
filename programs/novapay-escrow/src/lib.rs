//! NOVAPAY Escrow — Solana devnet test version.
//!
//! Buyer funds lock in an SPL-token vault PDA. The seller is paid only after
//! the buyer confirms delivery, an arbiter resolves a dispute for the seller,
//! or the auto-release window passes after delivery with no dispute.
//! Stablecoin-ready: the deal mint is chosen at initialize time (use a
//! dollar stablecoin mint in production so a $100 item stays $100).

use anchor_lang::prelude::*;
use anchor_spl::token::{self, Mint, Token, TokenAccount, Transfer};

declare_id!("BGDdx3c7n4QBUQ1Pv2WtZyAnEtUbkjdBUTdG2f8SyQBE");

/// Default auto-release window: 48 hours, in seconds.
pub const DEFAULT_AUTO_RELEASE_SECS: i64 = 48 * 60 * 60;
/// Fee cap: 10% (1000 basis points).
pub const MAX_FEE_BPS: u16 = 1_000;

#[program]
pub mod novapay_escrow {
    use super::*;

    /// Create a deal. Buyer is the signer/payer. Pass auto_release_secs = 0
    /// to use the 48-hour default.
    pub fn initialize(
        ctx: Context<Initialize>,
        deal_id: u64,
        amount: u64,
        fee_bps: u16,
        auto_release_secs: i64,
    ) -> Result<()> {
        require!(amount > 0, EscrowError::InvalidAmount);
        require!(fee_bps <= MAX_FEE_BPS, EscrowError::FeeTooHigh);
        require!(auto_release_secs >= 0, EscrowError::InvalidWindow);
        require!(
            ctx.accounts.seller.key() != ctx.accounts.buyer.key(),
            EscrowError::SameParty
        );

        let deal = &mut ctx.accounts.deal;
        deal.buyer = ctx.accounts.buyer.key();
        deal.seller = ctx.accounts.seller.key();
        deal.arbiter = ctx.accounts.arbiter.key();
        deal.fee_recipient = ctx.accounts.fee_recipient.key();
        deal.mint = ctx.accounts.mint.key();
        deal.deal_id = deal_id;
        deal.amount = amount;
        deal.fee_bps = fee_bps;
        deal.auto_release_secs = if auto_release_secs == 0 {
            DEFAULT_AUTO_RELEASE_SECS
        } else {
            auto_release_secs
        };
        deal.status = Status::Created;
        deal.shipped_at = 0;
        deal.delivered_at = 0;
        deal.bump = ctx.bumps.deal;
        deal.vault_bump = ctx.bumps.vault;
        Ok(())
    }

    /// Buyer deposits the full deal amount into the vault PDA.
    pub fn deposit(ctx: Context<Deposit>) -> Result<()> {
        let deal = &mut ctx.accounts.deal;
        require!(deal.status == Status::Created, EscrowError::WrongStatus);
        let amount = deal.amount;
        token::transfer(
            CpiContext::new(
                ctx.accounts.token_program.key(),
                Transfer {
                    from: ctx.accounts.buyer_token.to_account_info(),
                    to: ctx.accounts.vault.to_account_info(),
                    authority: ctx.accounts.buyer.to_account_info(),
                },
            ),
            amount,
        )?;
        deal.status = Status::Funded;
        Ok(())
    }

    /// Seller marks the item shipped. After this, buyer can no longer
    /// cancel/refund unilaterally.
    pub fn mark_shipped(ctx: Context<SellerAction>) -> Result<()> {
        let deal = &mut ctx.accounts.deal;
        require!(deal.status == Status::Funded, EscrowError::WrongStatus);
        deal.status = Status::Shipped;
        deal.shipped_at = Clock::get()?.unix_timestamp;
        Ok(())
    }

    /// Seller records delivery (e.g. tracking shows delivered). Starts the
    /// auto-release clock. Buyer confirming earlier still releases instantly.
    pub fn mark_delivered(ctx: Context<SellerAction>) -> Result<()> {
        let deal = &mut ctx.accounts.deal;
        require!(deal.status == Status::Shipped, EscrowError::WrongStatus);
        deal.status = Status::Delivered;
        deal.delivered_at = Clock::get()?.unix_timestamp;
        Ok(())
    }

    /// Buyer confirms delivery: seller gets amount minus fee, fee recipient
    /// gets the fee. Allowed once funded (buyer may confirm early).
    pub fn confirm_release(ctx: Context<Payout>) -> Result<()> {
        require!(
            ctx.accounts.caller.key() == ctx.accounts.deal.buyer,
            EscrowError::Unauthorized
        );
        require!(
            matches!(
                ctx.accounts.deal.status,
                Status::Funded | Status::Shipped | Status::Delivered
            ),
            EscrowError::WrongStatus
        );
        pay_seller(&ctx)?;
        ctx.accounts.deal.status = Status::Completed;
        Ok(())
    }

    /// Buyer cancels before shipment for a full refund. In Created status
    /// (nothing deposited yet) it simply closes the deal as refunded.
    pub fn cancel_refund(ctx: Context<Refund>) -> Result<()> {
        let status = ctx.accounts.deal.status;
        require!(
            matches!(status, Status::Created | Status::Funded),
            EscrowError::WrongStatus
        );
        if status == Status::Funded {
            refund_buyer(
                &ctx.accounts.deal,
                &ctx.accounts.vault,
                &ctx.accounts.buyer_token,
                &ctx.accounts.token_program,
            )?;
        }
        ctx.accounts.deal.status = Status::Refunded;
        Ok(())
    }

    /// Buyer or seller freezes the deal. While disputed, no release, refund,
    /// or auto-release can happen — only the arbiter can resolve.
    pub fn dispute(ctx: Context<Dispute>) -> Result<()> {
        let deal = &mut ctx.accounts.deal;
        require!(
            matches!(
                deal.status,
                Status::Funded | Status::Shipped | Status::Delivered
            ),
            EscrowError::WrongStatus
        );
        deal.status = Status::Disputed;
        Ok(())
    }

    /// Arbiter resolves a disputed deal: to_seller = true pays the seller
    /// (minus fee); false refunds the buyer in full.
    pub fn resolve_dispute(ctx: Context<ResolveDispute>, to_seller: bool) -> Result<()> {
        require!(
            ctx.accounts.payout.deal.status == Status::Disputed,
            EscrowError::WrongStatus
        );
        if to_seller {
            pay_seller_payout(&ctx.accounts.payout)?;
            ctx.accounts.payout.deal.status = Status::Completed;
        } else {
            refund_buyer(
                &ctx.accounts.payout.deal,
                &ctx.accounts.payout.vault,
                &ctx.accounts.buyer_token,
                &ctx.accounts.payout.token_program,
            )?;
            ctx.accounts.payout.deal.status = Status::Refunded;
        }
        Ok(())
    }

    /// Permissionless: anyone may trigger payout to the seller once the
    /// delivery timestamp + auto-release window has passed and the deal is
    /// not disputed. Protects sellers when a buyer goes silent.
    pub fn auto_release(ctx: Context<Payout>) -> Result<()> {
        let deal = &ctx.accounts.deal;
        require!(deal.status == Status::Delivered, EscrowError::WrongStatus);
        let now = Clock::get()?.unix_timestamp;
        require!(
            now >= deal.delivered_at.saturating_add(deal.auto_release_secs),
            EscrowError::TooEarly
        );
        pay_seller(&ctx)?;
        ctx.accounts.deal.status = Status::Completed;
        Ok(())
    }
}

/// Transfer amount - fee to seller and fee to fee recipient, signed by the
/// deal PDA (vault authority).
fn pay_seller(ctx: &Context<Payout>) -> Result<()> {
    pay_seller_payout(ctx.accounts)
}

fn pay_seller_payout(accounts: &Payout) -> Result<()> {
    let deal = &accounts.deal;
    let fee = (deal.amount as u128)
        .checked_mul(deal.fee_bps as u128)
        .ok_or(EscrowError::MathOverflow)?
        / 10_000;
    let fee = fee as u64;
    let seller_amount = deal
        .amount
        .checked_sub(fee)
        .ok_or(EscrowError::MathOverflow)?;

    let deal_id_bytes = deal.deal_id.to_le_bytes();
    let seeds: &[&[u8]] = &[
        b"deal",
        deal.buyer.as_ref(),
        deal.seller.as_ref(),
        &deal_id_bytes,
        &[deal.bump],
    ];
    let signer_seeds: &[&[&[u8]]] = &[seeds];

    if seller_amount > 0 {
        token::transfer(
            CpiContext::new_with_signer(
                accounts.token_program.key(),
                Transfer {
                    from: accounts.vault.to_account_info(),
                    to: accounts.seller_token.to_account_info(),
                    authority: accounts.deal.to_account_info(),
                },
                signer_seeds,
            ),
            seller_amount,
        )?;
    }
    if fee > 0 {
        token::transfer(
            CpiContext::new_with_signer(
                accounts.token_program.key(),
                Transfer {
                    from: accounts.vault.to_account_info(),
                    to: accounts.fee_token.to_account_info(),
                    authority: accounts.deal.to_account_info(),
                },
                signer_seeds,
            ),
            fee,
        )?;
    }
    Ok(())
}

fn refund_buyer<'info>(
    deal: &Account<'info, Deal>,
    vault: &Account<'info, TokenAccount>,
    buyer_token: &Account<'info, TokenAccount>,
    token_program: &Program<'info, Token>,
) -> Result<()> {
    let deal_id_bytes = deal.deal_id.to_le_bytes();
    let seeds: &[&[u8]] = &[
        b"deal",
        deal.buyer.as_ref(),
        deal.seller.as_ref(),
        &deal_id_bytes,
        &[deal.bump],
    ];
    token::transfer(
        CpiContext::new_with_signer(
            token_program.key(),
            Transfer {
                from: vault.to_account_info(),
                to: buyer_token.to_account_info(),
                authority: deal.to_account_info(),
            },
            &[seeds],
        ),
        deal.amount,
    )?;
    Ok(())
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, PartialEq, Eq, InitSpace)]
pub enum Status {
    Created,
    Funded,
    Shipped,
    Delivered,
    Disputed,
    Completed,
    Refunded,
}

#[account]
#[derive(InitSpace)]
pub struct Deal {
    pub buyer: Pubkey,
    pub seller: Pubkey,
    pub arbiter: Pubkey,
    pub fee_recipient: Pubkey,
    pub mint: Pubkey,
    pub deal_id: u64,
    pub amount: u64,
    pub fee_bps: u16,
    pub auto_release_secs: i64,
    pub status: Status,
    pub shipped_at: i64,
    pub delivered_at: i64,
    pub bump: u8,
    pub vault_bump: u8,
}

#[derive(Accounts)]
#[instruction(deal_id: u64)]
pub struct Initialize<'info> {
    #[account(mut)]
    pub buyer: Signer<'info>,
    /// CHECK: seller is only recorded; no data read.
    pub seller: UncheckedAccount<'info>,
    /// CHECK: arbiter is only recorded; must sign later to resolve.
    pub arbiter: UncheckedAccount<'info>,
    /// CHECK: fee recipient is only recorded.
    pub fee_recipient: UncheckedAccount<'info>,
    pub mint: Account<'info, Mint>,
    #[account(
        init,
        payer = buyer,
        space = 8 + Deal::INIT_SPACE,
        seeds = [b"deal", buyer.key().as_ref(), seller.key().as_ref(), &deal_id.to_le_bytes()],
        bump
    )]
    pub deal: Account<'info, Deal>,
    #[account(
        init,
        payer = buyer,
        seeds = [b"vault", deal.key().as_ref()],
        bump,
        token::mint = mint,
        token::authority = deal
    )]
    pub vault: Account<'info, TokenAccount>,
    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
    pub rent: Sysvar<'info, Rent>,
}

#[derive(Accounts)]
pub struct Deposit<'info> {
    #[account(mut, address = deal.buyer @ EscrowError::Unauthorized)]
    pub buyer: Signer<'info>,
    #[account(
        mut,
        seeds = [b"deal", deal.buyer.as_ref(), deal.seller.as_ref(), &deal.deal_id.to_le_bytes()],
        bump = deal.bump
    )]
    pub deal: Account<'info, Deal>,
    #[account(
        mut,
        constraint = buyer_token.owner == deal.buyer @ EscrowError::Unauthorized,
        constraint = buyer_token.mint == deal.mint @ EscrowError::WrongMint
    )]
    pub buyer_token: Account<'info, TokenAccount>,
    #[account(
        mut,
        seeds = [b"vault", deal.key().as_ref()],
        bump = deal.vault_bump,
        constraint = vault.mint == deal.mint @ EscrowError::WrongMint
    )]
    pub vault: Account<'info, TokenAccount>,
    pub token_program: Program<'info, Token>,
}

#[derive(Accounts)]
pub struct SellerAction<'info> {
    #[account(address = deal.seller @ EscrowError::Unauthorized)]
    pub seller: Signer<'info>,
    #[account(
        mut,
        seeds = [b"deal", deal.buyer.as_ref(), deal.seller.as_ref(), &deal.deal_id.to_le_bytes()],
        bump = deal.bump
    )]
    pub deal: Account<'info, Deal>,
}

#[derive(Accounts)]
pub struct Payout<'info> {
    /// Buyer for confirm_release; anyone for auto_release. Authorization is
    /// checked per-instruction via account constraints below plus status:
    /// confirm_release requires `caller == buyer` (enforced in handler
    /// through the `buyer` account), auto_release is permissionless.
    pub caller: Signer<'info>,
    /// CHECK: must equal deal.buyer for confirm_release; unused otherwise.
    #[account(constraint = buyer.key() == deal.buyer @ EscrowError::Unauthorized)]
    pub buyer: UncheckedAccount<'info>,
    #[account(
        mut,
        seeds = [b"deal", deal.buyer.as_ref(), deal.seller.as_ref(), &deal.deal_id.to_le_bytes()],
        bump = deal.bump
    )]
    pub deal: Account<'info, Deal>,
    #[account(
        mut,
        seeds = [b"vault", deal.key().as_ref()],
        bump = deal.vault_bump,
        constraint = vault.mint == deal.mint @ EscrowError::WrongMint
    )]
    pub vault: Account<'info, TokenAccount>,
    #[account(
        mut,
        constraint = seller_token.owner == deal.seller @ EscrowError::Unauthorized,
        constraint = seller_token.mint == deal.mint @ EscrowError::WrongMint
    )]
    pub seller_token: Account<'info, TokenAccount>,
    #[account(
        mut,
        constraint = fee_token.owner == deal.fee_recipient @ EscrowError::Unauthorized,
        constraint = fee_token.mint == deal.mint @ EscrowError::WrongMint
    )]
    pub fee_token: Account<'info, TokenAccount>,
    pub token_program: Program<'info, Token>,
}

#[derive(Accounts)]
pub struct Refund<'info> {
    #[account(address = deal.buyer @ EscrowError::Unauthorized)]
    pub buyer: Signer<'info>,
    #[account(
        mut,
        seeds = [b"deal", deal.buyer.as_ref(), deal.seller.as_ref(), &deal.deal_id.to_le_bytes()],
        bump = deal.bump
    )]
    pub deal: Account<'info, Deal>,
    #[account(
        mut,
        seeds = [b"vault", deal.key().as_ref()],
        bump = deal.vault_bump,
        constraint = vault.mint == deal.mint @ EscrowError::WrongMint
    )]
    pub vault: Account<'info, TokenAccount>,
    #[account(
        mut,
        constraint = buyer_token.owner == deal.buyer @ EscrowError::Unauthorized,
        constraint = buyer_token.mint == deal.mint @ EscrowError::WrongMint
    )]
    pub buyer_token: Account<'info, TokenAccount>,
    pub token_program: Program<'info, Token>,
}

#[derive(Accounts)]
pub struct Dispute<'info> {
    #[account(
        constraint = (caller.key() == deal.buyer || caller.key() == deal.seller)
            @ EscrowError::Unauthorized
    )]
    pub caller: Signer<'info>,
    #[account(
        mut,
        seeds = [b"deal", deal.buyer.as_ref(), deal.seller.as_ref(), &deal.deal_id.to_le_bytes()],
        bump = deal.bump
    )]
    pub deal: Account<'info, Deal>,
}

#[derive(Accounts)]
pub struct ResolveDispute<'info> {
    #[account(address = payout.deal.arbiter @ EscrowError::Unauthorized)]
    pub arbiter: Signer<'info>,
    pub payout: Payout<'info>,
    #[account(
        mut,
        constraint = buyer_token.owner == payout.deal.buyer @ EscrowError::Unauthorized,
        constraint = buyer_token.mint == payout.deal.mint @ EscrowError::WrongMint
    )]
    pub buyer_token: Account<'info, TokenAccount>,
}

#[error_code]
pub enum EscrowError {
    #[msg("Amount must be greater than zero")]
    InvalidAmount,
    #[msg("Fee exceeds the 10% cap")]
    FeeTooHigh,
    #[msg("Auto-release window cannot be negative")]
    InvalidWindow,
    #[msg("Buyer and seller must be different")]
    SameParty,
    #[msg("Deal is not in the right status for this action")]
    WrongStatus,
    #[msg("Signer is not authorized for this action")]
    Unauthorized,
    #[msg("Token account mint does not match the deal mint")]
    WrongMint,
    #[msg("Auto-release window has not passed yet")]
    TooEarly,
    #[msg("Math overflow")]
    MathOverflow,
}
