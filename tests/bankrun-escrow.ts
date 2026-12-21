// In-process execution of the real compiled program via LiteSVM.
// (Originally Bankrun; switched 2026-12-20 because solana-bankrun's runtime
// cannot load the sBPFv3 binary produced by Anchor 1.2.2 / platform-tools
// v1.57, which is what is deployed on devnet.) On a normal machine,
// `anchor test` runs tests/novapay-escrow.ts against a local validator
// with the same scenarios.
import * as anchor from "@coral-xyz/anchor";
import { BN } from "@coral-xyz/anchor";
import { LiteSVM, Clock, FailedTransactionMetadata } from "litesvm";
import { getTransactionDecoder } from "@solana/kit";
import {
  createInitializeMintInstruction,
  createAssociatedTokenAccountInstruction,
  createMintToInstruction,
  getAssociatedTokenAddressSync,
  unpackAccount,
  MINT_SIZE,
  TOKEN_PROGRAM_ID,
} from "@solana/spl-token";
import {
  Keypair,
  PublicKey,
  SystemProgram,
  Transaction,
  LAMPORTS_PER_SOL,
} from "@solana/web3.js";
import { assert } from "chai";
import * as fs from "fs";
import * as path from "path";

describe("novapay-escrow (litesvm)", () => {
  let svm: LiteSVM;
  let provider: any;
  let program: anchor.Program<any>;
  let payer: Keypair;

  const buyer = Keypair.generate();
  const seller = Keypair.generate();
  const arbiter = Keypair.generate();
  const feeRecipient = Keypair.generate();
  const stranger = Keypair.generate();
  const mintKp = Keypair.generate();
  const mint = mintKp.publicKey;
  const buyerToken = getAssociatedTokenAddressSync(mint, buyer.publicKey);
  const sellerToken = getAssociatedTokenAddressSync(mint, seller.publicKey);
  const feeToken = getAssociatedTokenAddressSync(mint, feeRecipient.publicKey);

  const AMOUNT = 100_000_000;
  const FEE_BPS = 150;
  const FEE = 1_500_000;
  let nextDealId = 1;

  async function send(tx: Transaction, signers: Keypair[]) {
    tx.feePayer = payer.publicKey;
    svm.expireBlockhash();
    tx.recentBlockhash = svm.latestBlockhash();
    tx.sign(payer, ...signers.filter((s) => !s.publicKey.equals(payer.publicKey)));
    const kitTx = getTransactionDecoder().decode(tx.serialize());
    const result = svm.sendTransaction(kitTx as any);
    if (result instanceof FailedTransactionMetadata) {
      throw new Error(`tx failed: ${result.err()} logs=${result.meta().logs().join(" | ")}`);
    }
    return result;
  }

  async function balance(token: PublicKey): Promise<bigint> {
    const info: any = svm.getAccount(token.toBase58() as any);
    assert.ok(info.exists, "token account exists");
    return unpackAccount(token, {
      data: Buffer.from(info.data),
      executable: info.executable,
      lamports: Number(info.lamports),
      owner: new PublicKey(info.programAddress),
      rentEpoch: 0,
    }).amount;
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

  async function expectFail(p: Promise<any>, label: string) {
    try {
      await p;
      assert.fail(`expected failure: ${label}`);
    } catch (e: any) {
      if (e.message?.includes("expected failure")) throw e;
    }
  }

  before(async () => {
    svm = new LiteSVM();
    payer = Keypair.generate();
    svm.airdrop(payer.publicKey.toBase58() as any, BigInt(100 * LAMPORTS_PER_SOL) as any);
    const idlForId = JSON.parse(
      fs.readFileSync(path.join(process.cwd(), "target/idl/novapay_escrow.json"), "utf8")
    );
    svm.addProgramFromFile(
      idlForId.address,
      path.join(process.cwd(), "target/deploy/novapay_escrow.so")
    );
    const accountInfo = (pubkey: PublicKey) => {
      const info: any = svm.getAccount(pubkey.toBase58() as any);
      if (!info.exists) return null;
      return {
        data: Buffer.from(info.data),
        executable: info.executable,
        lamports: Number(info.lamports),
        owner: new PublicKey(info.programAddress),
        rentEpoch: 0,
      };
    };
    provider = {
      connection: {
        getAccountInfo: async (pubkey: PublicKey) => accountInfo(pubkey),
        getAccountInfoAndContext: async (pubkey: PublicKey) => ({
          context: { slot: 0 },
          value: accountInfo(pubkey),
        }),
      },
      wallet: new anchor.Wallet(payer),
      publicKey: payer.publicKey,
      sendAndConfirm: async (tx: Transaction, signers: Keypair[] = []) => {
        await send(tx, signers);
        return "litesvm";
      },
    };
    anchor.setProvider(provider);

    const idl = JSON.parse(
      fs.readFileSync(path.join(process.cwd(), "target/idl/novapay_escrow.json"), "utf8")
    );
    program = new anchor.Program(idl, provider);

    // Fund actors with SOL from payer.
    const fundTx = new Transaction();
    for (const kp of [buyer, seller, arbiter, feeRecipient, stranger]) {
      fundTx.add(
        SystemProgram.transfer({
          fromPubkey: payer.publicKey,
          toPubkey: kp.publicKey,
          lamports: 2 * LAMPORTS_PER_SOL,
        })
      );
    }
    await send(fundTx, []);

    // Create test mint (6 decimals, stablecoin-like) + ATAs + mint to buyer.
    const mintRent = Number(svm.minimumBalanceForRentExemption(BigInt(MINT_SIZE)));
    const tx = new Transaction().add(
      SystemProgram.createAccount({
        fromPubkey: payer.publicKey,
        newAccountPubkey: mint,
        lamports: mintRent,
        space: MINT_SIZE,
        programId: TOKEN_PROGRAM_ID,
      }),
      createInitializeMintInstruction(mint, 6, payer.publicKey, null),
      createAssociatedTokenAccountInstruction(payer.publicKey, buyerToken, buyer.publicKey, mint),
      createAssociatedTokenAccountInstruction(payer.publicKey, sellerToken, seller.publicKey, mint),
      createAssociatedTokenAccountInstruction(payer.publicKey, feeToken, feeRecipient.publicKey, mint),
      createMintToInstruction(mint, buyerToken, payer.publicKey, 10_000_000_000)
    );
    await send(tx, [mintKp]);
  });

  it("happy path: deposit -> ship -> deliver -> buyer confirms, seller paid minus fee", async () => {
    const { deal, vault } = await createDeal(0);
    const acct: any = await program.account.deal.fetch(deal);
    assert.equal(acct.autoReleaseSecs.toNumber(), 48 * 60 * 60, "48h default");
    const sellerBefore = await balance(sellerToken);
    const feeBefore = await balance(feeToken);
    await deposit(deal, vault);
    assert.equal(await balance(vault), BigInt(AMOUNT));
    await program.methods.markShipped().accounts({ seller: seller.publicKey, deal }).signers([seller]).rpc();
    await program.methods.markDelivered().accounts({ seller: seller.publicKey, deal }).signers([seller]).rpc();
    await program.methods
      .confirmRelease()
      .accounts({ caller: buyer.publicKey, buyer: buyer.publicKey, deal, vault, sellerToken, feeToken })
      .signers([buyer])
      .rpc();
    assert.equal(await balance(vault), BigInt(0));
    assert.equal((await balance(sellerToken)) - sellerBefore, BigInt(AMOUNT - FEE));
    assert.equal((await balance(feeToken)) - feeBefore, BigInt(FEE));
    const done: any = await program.account.deal.fetch(deal);
    assert.ok(done.status.completed !== undefined);
  });

  it("refund: buyer cancels before shipment; cannot cancel after shipment", async () => {
    const buyerBefore = await balance(buyerToken);
    const a = await createDeal(0);
    await deposit(a.deal, a.vault);
    await program.methods
      .cancelRefund()
      .accounts({ buyer: buyer.publicKey, deal: a.deal, vault: a.vault, buyerToken })
      .signers([buyer])
      .rpc();
    assert.equal(await balance(a.vault), BigInt(0));
    assert.equal(await balance(buyerToken), buyerBefore);

    const b = await createDeal(0);
    await deposit(b.deal, b.vault);
    await program.methods.markShipped().accounts({ seller: seller.publicKey, deal: b.deal }).signers([seller]).rpc();
    await expectFail(
      program.methods
        .cancelRefund()
        .accounts({ buyer: buyer.publicKey, deal: b.deal, vault: b.vault, buyerToken })
        .signers([buyer])
        .rpc(),
      "cancel after shipment"
    );
  });

  it("dispute resolved to seller: arbiter pays seller minus fee; frozen meanwhile", async () => {
    const { deal, vault } = await createDeal(0);
    await deposit(deal, vault);
    await program.methods.markShipped().accounts({ seller: seller.publicKey, deal }).signers([seller]).rpc();
    await program.methods.dispute().accounts({ caller: buyer.publicKey, deal }).signers([buyer]).rpc();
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
        payout: { caller: arbiter.publicKey, buyer: buyer.publicKey, deal, vault, sellerToken, feeToken },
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
    await program.methods.dispute().accounts({ caller: seller.publicKey, deal }).signers([seller]).rpc();
    await program.methods
      .resolveDispute(false)
      .accounts({
        arbiter: arbiter.publicKey,
        payout: { caller: arbiter.publicKey, buyer: buyer.publicKey, deal, vault, sellerToken, feeToken },
        buyerToken,
      })
      .signers([arbiter])
      .rpc();
    assert.equal(await balance(buyerToken), buyerBefore);
    assert.equal(await balance(feeToken), feeBefore);
    assert.equal(await balance(vault), BigInt(0));
  });

  it("auto-release: too early fails, after window a stranger can release", async () => {
    const { deal, vault } = await createDeal(3600);
    await deposit(deal, vault);
    await program.methods.markShipped().accounts({ seller: seller.publicKey, deal }).signers([seller]).rpc();
    await program.methods.markDelivered().accounts({ seller: seller.publicKey, deal }).signers([seller]).rpc();
    await expectFail(
      program.methods
        .autoRelease()
        .accounts({ caller: stranger.publicKey, buyer: buyer.publicKey, deal, vault, sellerToken, feeToken })
        .signers([stranger])
        .rpc(),
      "auto-release too early"
    );
    // Warp clock past the window.
    const clock = svm.getClock();
    svm.setClock(
      new Clock(
        clock.slot + BigInt(10),
        clock.epochStartTimestamp,
        clock.epoch,
        clock.leaderScheduleEpoch,
        clock.unixTimestamp + BigInt(3601)
      )
    );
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
    await expectFail(deposit(deal, vault, stranger), "stranger deposit");
    await deposit(deal, vault);
    await expectFail(
      program.methods.markShipped().accounts({ seller: stranger.publicKey, deal }).signers([stranger]).rpc(),
      "stranger mark shipped"
    );
    await expectFail(
      program.methods.markShipped().accounts({ seller: buyer.publicKey, deal }).signers([buyer]).rpc(),
      "buyer mark shipped"
    );
    await expectFail(
      program.methods
        .confirmRelease()
        .accounts({ caller: seller.publicKey, buyer: buyer.publicKey, deal, vault, sellerToken, feeToken })
        .signers([seller])
        .rpc(),
      "seller confirm release"
    );
    await expectFail(
      program.methods.dispute().accounts({ caller: stranger.publicKey, deal }).signers([stranger]).rpc(),
      "stranger dispute"
    );
    await program.methods.dispute().accounts({ caller: buyer.publicKey, deal }).signers([buyer]).rpc();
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
    assert.equal(await balance(vault), BigInt(AMOUNT), "funds still locked");
  });
});
