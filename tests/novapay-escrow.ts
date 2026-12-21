import * as anchor from "@coral-xyz/anchor";
import { BN } from "@coral-xyz/anchor";
import {
  createMint,
  getOrCreateAssociatedTokenAccount,
  mintTo,
  getAccount,
} from "@solana/spl-token";
import { Keypair, PublicKey, SystemProgram, LAMPORTS_PER_SOL, Transaction, sendAndConfirmTransaction } from "@solana/web3.js";
import { assert } from "chai";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("novapay-escrow", () => {
  const provider = anchor.AnchorProvider.env();
  anchor.setProvider(provider);
  const program = anchor.workspace.NovapayEscrow as anchor.Program<any>;
  const conn = provider.connection;
  const payer = (provider.wallet as anchor.Wallet).payer;

  const buyer = Keypair.generate();
  const seller = Keypair.generate();
  const arbiter = Keypair.generate();
  const feeRecipient = Keypair.generate();
  const stranger = Keypair.generate();

  let mint: PublicKey;
  let buyerToken: PublicKey;
  let sellerToken: PublicKey;
  let feeToken: PublicKey;

  const AMOUNT = 100_000_000; // 100 tokens, 6 decimals (like $100 stablecoin)
  const FEE_BPS = 150; // 1.5%
  const FEE = 1_500_000;
  let nextDealId = 1;

  async function fundSol(kp: Keypair) {
    // Transfer from the genesis-funded provider wallet (local faucet airdrops
    // are unreliable in this VM).
    const tx = new Transaction().add(
      SystemProgram.transfer({
        fromPubkey: payer.publicKey,
        toPubkey: kp.publicKey,
        lamports: 2 * LAMPORTS_PER_SOL,
      })
    );
    await sendAndConfirmTransaction(conn, tx, [payer]);
  }

  function dealPdas(dealId: number) {
    const [deal] = PublicKey.findProgramAddressSync(
      [
        Buffer.from("deal"),
        buyer.publicKey.toBuffer(),
        seller.publicKey.toBuffer(),
        new BN(dealId).toArrayLike(Buffer, "le", 8),
      ],
      program.programId
    );
    const [vault] = PublicKey.findProgramAddressSync(
      [Buffer.from("vault"), deal.toBuffer()],
      program.programId
    );
    return { deal, vault };
  }

  async function createDeal(autoReleaseSecs: number) {
    const dealId = nextDealId++;
    const { deal, vault } = dealPdas(dealId);
    await program.methods
      .initialize(new BN(dealId), new BN(AMOUNT), FEE_BPS, new BN(autoReleaseSecs))
      .accounts({
        buyer: buyer.publicKey,
        seller: seller.publicKey,
        arbiter: arbiter.publicKey,
        feeRecipient: feeRecipient.publicKey,
        mint,
        deal,
        vault,
      })
      .signers([buyer])
      .rpc();
    return { dealId, deal, vault };
  }

  async function deposit(deal: PublicKey, vault: PublicKey, signer = buyer) {
    await program.methods
      .deposit()
      .accounts({ buyer: signer.publicKey, deal, buyerToken, vault })
      .signers([signer])
      .rpc();
  }

  async function balance(token: PublicKey): Promise<bigint> {
    return (await getAccount(conn, token)).amount;
  }

  async function expectFail(p: Promise<any>, label: string) {
    try {
      await p;
      assert.fail(`expected failure: ${label}`);
    } catch (e: any) {
      if (e.message?.includes("expected failure")) throw e;
      // any on-chain rejection counts
    }
  }

  before(async () => {
    for (const kp of [buyer, seller, arbiter, feeRecipient, stranger]) {
      await fundSol(kp);
    }
    mint = await createMint(conn, payer, payer.publicKey, null, 6);
    buyerToken = (
      await getOrCreateAssociatedTokenAccount(conn, payer, mint, buyer.publicKey)
    ).address;
    sellerToken = (
      await getOrCreateAssociatedTokenAccount(conn, payer, mint, seller.publicKey)
    ).address;
    feeToken = (
      await getOrCreateAssociatedTokenAccount(conn, payer, mint, feeRecipient.publicKey)
    ).address;
    await mintTo(conn, payer, mint, buyerToken, payer, 10_000_000_000);
  });

  it("happy path: deposit -> ship -> deliver -> buyer confirms, seller paid minus fee", async () => {
    const { deal, vault } = await createDeal(0); // 0 = 48h default
    const acct: any = await program.account.deal.fetch(deal);
    assert.equal(acct.autoReleaseSecs.toNumber(), 48 * 60 * 60, "48h default");

    const sellerBefore = await balance(sellerToken);
    const feeBefore = await balance(feeToken);

    await deposit(deal, vault);
    assert.equal(await balance(vault), BigInt(AMOUNT));

    await program.methods
      .markShipped()
      .accounts({ seller: seller.publicKey, deal })
      .signers([seller])
      .rpc();
    await program.methods
      .markDelivered()
      .accounts({ seller: seller.publicKey, deal })
      .signers([seller])
      .rpc();
    await program.methods
      .confirmRelease()
      .accounts({
        caller: buyer.publicKey,
        buyer: buyer.publicKey,
        deal,
        vault,
        sellerToken,
        feeToken,
      })
      .signers([buyer])
      .rpc();

    assert.equal(await balance(vault), BigInt(0));
    assert.equal((await balance(sellerToken)) - sellerBefore, BigInt(AMOUNT - FEE));
    assert.equal((await balance(feeToken)) - feeBefore, BigInt(FEE));
    const done: any = await program.account.deal.fetch(deal);
    assert.ok(done.status.completed !== undefined);
  });

  it("refund: buyer cancels before shipment, full amount back; cannot cancel after shipment", async () => {
    const buyerBefore = await balance(buyerToken);
    const a = await createDeal(0);
    await deposit(a.deal, a.vault);
    await program.methods
      .cancelRefund()
      .accounts({ buyer: buyer.publicKey, deal: a.deal, vault: a.vault, buyerToken })
      .signers([buyer])
      .rpc();
    assert.equal(await balance(a.vault), BigInt(0));
    assert.equal(await balance(buyerToken), buyerBefore, "buyer made whole");

    const b = await createDeal(0);
    await deposit(b.deal, b.vault);
    await program.methods
      .markShipped()
      .accounts({ seller: seller.publicKey, deal: b.deal })
      .signers([seller])
      .rpc();
    await expectFail(
      program.methods
        .cancelRefund()
        .accounts({ buyer: buyer.publicKey, deal: b.deal, vault: b.vault, buyerToken })
        .signers([buyer])
        .rpc(),
      "cancel after shipment"
    );
  });

  it("dispute resolved to seller: arbiter pays seller minus fee", async () => {
    const { deal, vault } = await createDeal(0);
    await deposit(deal, vault);
    await program.methods
      .markShipped()
      .accounts({ seller: seller.publicKey, deal })
      .signers([seller])
      .rpc();
    await program.methods
      .dispute()
      .accounts({ caller: buyer.publicKey, deal })
      .signers([buyer])
      .rpc();

    // frozen: buyer confirm must fail while disputed
    await expectFail(
      program.methods
        .confirmRelease()
        .accounts({ caller: buyer.publicKey, buyer: buyer.publicKey, deal, vault, sellerToken, feeToken })
        .signers([buyer])
        .rpc(),
      "confirm while disputed"
    );

    const sellerBefore = await balance(sellerToken);
    await program.methods
      .resolveDispute(true)
      .accounts({
        arbiter: arbiter.publicKey,
        payout: {
          caller: arbiter.publicKey,
          buyer: buyer.publicKey,
          deal,
          vault,
          sellerToken,
          feeToken,
        },
        buyerToken,
      })
      .signers([arbiter])
      .rpc();
    assert.equal((await balance(sellerToken)) - sellerBefore, BigInt(AMOUNT - FEE));
    assert.equal(await balance(vault), BigInt(0));
  });

  it("dispute resolved to buyer: full refund, no fee", async () => {
    const { deal, vault } = await createDeal(0);
    const buyerBefore = await balance(buyerToken);
    const feeBefore = await balance(feeToken);
    await deposit(deal, vault);
    await program.methods
      .dispute()
      .accounts({ caller: seller.publicKey, deal })
      .signers([seller])
      .rpc();
    await program.methods
      .resolveDispute(false)
      .accounts({
        arbiter: arbiter.publicKey,
        payout: {
          caller: arbiter.publicKey,
          buyer: buyer.publicKey,
          deal,
          vault,
          sellerToken,
          feeToken,
        },
        buyerToken,
      })
      .signers([arbiter])
      .rpc();
    assert.equal(await balance(buyerToken), buyerBefore);
    assert.equal(await balance(feeToken), feeBefore, "no fee on refund");
    assert.equal(await balance(vault), BigInt(0));
  });

  it("auto-release: too early fails, after window a stranger can release to seller", async () => {
    const { deal, vault } = await createDeal(3); // 3-second window for the test
    await deposit(deal, vault);
    await program.methods
      .markShipped()
      .accounts({ seller: seller.publicKey, deal })
      .signers([seller])
      .rpc();
    await program.methods
      .markDelivered()
      .accounts({ seller: seller.publicKey, deal })
      .signers([seller])
      .rpc();

    await expectFail(
      program.methods
        .autoRelease()
        .accounts({ caller: stranger.publicKey, buyer: buyer.publicKey, deal, vault, sellerToken, feeToken })
        .signers([stranger])
        .rpc(),
      "auto-release too early"
    );

    await sleep(4_500);
    const sellerBefore = await balance(sellerToken);
    await program.methods
      .autoRelease()
      .accounts({ caller: stranger.publicKey, buyer: buyer.publicKey, deal, vault, sellerToken, feeToken })
      .signers([stranger])
      .rpc();
    assert.equal((await balance(sellerToken)) - sellerBefore, BigInt(AMOUNT - FEE));
    assert.equal(await balance(vault), BigInt(0));
  });

  it("unauthorized signers are rejected", async () => {
    const { deal, vault } = await createDeal(0);

    // stranger cannot deposit as buyer
    await expectFail(deposit(deal, vault, stranger), "stranger deposit");

    await deposit(deal, vault);

    // stranger / buyer cannot mark shipped (seller only)
    await expectFail(
      program.methods.markShipped().accounts({ seller: stranger.publicKey, deal }).signers([stranger]).rpc(),
      "stranger mark shipped"
    );
    await expectFail(
      program.methods.markShipped().accounts({ seller: buyer.publicKey, deal }).signers([buyer]).rpc(),
      "buyer mark shipped"
    );

    // seller cannot confirm release (buyer only)
    await expectFail(
      program.methods
        .confirmRelease()
        .accounts({ caller: seller.publicKey, buyer: buyer.publicKey, deal, vault, sellerToken, feeToken })
        .signers([seller])
        .rpc(),
      "seller confirm release"
    );

    // stranger cannot dispute
    await expectFail(
      program.methods.dispute().accounts({ caller: stranger.publicKey, deal }).signers([stranger]).rpc(),
      "stranger dispute"
    );

    // non-arbiter cannot resolve
    await program.methods
      .dispute()
      .accounts({ caller: buyer.publicKey, deal })
      .signers([buyer])
      .rpc();
    await expectFail(
      program.methods
        .resolveDispute(true)
        .accounts({
          arbiter: stranger.publicKey,
          payout: { caller: stranger.publicKey, buyer: buyer.publicKey, deal, vault, sellerToken, feeToken },
          buyerToken,
        })
        .signers([stranger])
        .rpc(),
      "stranger resolve dispute"
    );

    // funds still locked after all rejected attempts
    assert.equal(await balance(vault), BigInt(AMOUNT));
  });
});
