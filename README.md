# NOVAPAY Escrow

**Buy safe. Sell safe.** An open-source escrow program on Solana for safe
social-media and marketplace purchases.

Buying from a stranger on Facebook Marketplace, Instagram, or OfferUp usually
means one side takes all the risk: the buyer sends money first and hopes the
item ships, or the seller ships first and hopes they get paid. NOVAPAY Escrow
removes that gamble — neither side has to trust the other, because the money
sits in an on-chain vault until the deal is done.

## How a deal works

1. **Pay & lock** — Buyer deposits payment into a per-deal escrow vault
   (SPL token, stablecoin-ready, so prices stay in dollars).
2. **Ship** — Seller ships with tracking and marks the deal shipped.
3. **Deliver** — Delivery is marked once tracking shows arrival.
4. **Confirm & release** — Buyer confirms receipt; funds release to the
   seller minus a small escrow fee.
5. **Buyer goes silent? Seller still gets paid** — 48 hours after tracked
   delivery, anyone can trigger auto-release, so sellers are protected from
   buyers who receive the item and disappear.
6. **Problem? Dispute freezes funds** — Either side can open a dispute,
   which freezes the vault until an arbiter resolves it to buyer (full
   refund, no fee) or seller (paid minus fee).
7. **Seller never ships?** — Buyer can cancel for a full refund any time
   before shipment.

## Program instructions

| Instruction | Who | What it does |
|---|---|---|
| `initialize` | Buyer + seller | Create a deal (amount, fee, auto-release window, arbiter) |
| `deposit` | Buyer | Fund the vault |
| `mark_shipped` | Seller | Record shipment (blocks buyer cancel) |
| `mark_delivered` | Seller | Start the 48h auto-release clock |
| `confirm_release` | Buyer | Release funds to seller minus fee |
| `cancel_refund` | Buyer | Full refund before shipment |
| `dispute` | Buyer or seller | Freeze funds pending arbitration |
| `resolve_dispute` | Arbiter | Pay seller (minus fee) or refund buyer in full |
| `auto_release` | Anyone | Release to seller after the delivery window |

Fee is capped on-chain (`MAX_FEE_BPS`), and every state transition checks
the signer — unauthorized signers are rejected (covered by tests).

## Status — read this first

⚠️ **Prototype. Not audited. Do not use with real funds.**

- Anchor 1.2.2 program, ~500 lines of Rust, stablecoin-ready via per-deal
  SPL mint.
- **6/6 local tests pass** (LiteSVM, against the same sBPFv3 binary that is
  deployed on devnet): happy path, pre-shipment refund, dispute-to-seller,
  dispute-to-buyer, auto-release timing, unauthorized signer rejection.
- **Deployed on Solana devnet** (test SOL only):
  - Program ID: `BGDdx3c7n4QBUQ1Pv2WtZyAnEtUbkjdBUTdG2f8SyQBE`
    ([explorer](https://explorer.solana.com/address/BGDdx3c7n4QBUQ1Pv2WtZyAnEtUbkjdBUTdG2f8SyQBE?cluster=devnet))
  - Deploy transaction:
    `qq1cVq98FzQTDi4iTt7ETb8q6KscYaX8DmEqDeHk9JJ4QtjcJvBHE4FGzDZqiV8QrawL7oZ9EDMn4cfaCn1CVqU`
    ([explorer](https://explorer.solana.com/tx/qq1cVq98FzQTDi4iTt7ETb8q6KscYaX8DmEqDeHk9JJ4QtjcJvBHE4FGzDZqiV8QrawL7oZ9EDMn4cfaCn1CVqU?cluster=devnet))
- **Pre-mainnet: no mainnet deployment, holds no real funds.** A security
  audit + legal review are planned before any real money touches it.
- A public clickable demo (demo money only, five languages) shows the
  intended user experience.

## Run the tests

Requirements: Rust, Solana CLI, Anchor 1.2.2, Node 18+.

```bash
npm install
anchor build           # produces target/deploy/*.so + target/idl/*.json
npm run test:bankrun   # local LiteSVM suite, no validator needed
```

`anchor test` runs the full suite against a local validator.

## Why Solana

Marketplace deals are small ($20–$500) and time-sensitive. Solana's low fees
and fast finality make a per-deal escrow vault economically viable, and
stablecoin settlement keeps amounts in dollars for everyday buyers and
sellers who have never touched crypto.

## Roadmap

- [x] Devnet deployment (program ID above)
- [ ] Public testnet deals
- [ ] Shareable seller payment links (pay in dollars, multilingual UI)
- [ ] Independent security audit, findings published
- [ ] Legal/compliance review for holding escrowed funds
- [ ] Mainnet launch with founding sellers, multisig upgrade authority

## License

Apache License 2.0 — see [LICENSE](LICENSE). Fork it, audit it, build on it.
