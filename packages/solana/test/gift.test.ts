import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ComputeBudgetProgram,
  Keypair,
  PublicKey,
  SystemProgram,
  TransactionMessage,
  VersionedTransaction,
} from '@solana/web3.js';
import {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
  createAssociatedTokenAccountIdempotentInstruction,
  createCloseAccountInstruction,
  createTransferCheckedInstruction,
  getAssociatedTokenAddressSync,
} from '@solana/spl-token';
import { Buffer } from 'buffer';
import {
  SOLANA_GIFT_CLAIM_RESERVE_LAMPORTS,
  SOLANA_GIFT_TX_FEE_LAMPORTS,
  SOLANA_USDC,
  buildSolanaGiftClaimTransaction,
  buildSolanaGiftFundTransaction,
  coSignSolanaGiftTransaction,
  deriveSolanaGiftAddress,
  resolveSolanaGiftFeeMode,
  validateSolanaGiftTransaction,
  withSolanaGiftSigner,
} from '../src/index';

const FAKE_BLOCKHASH = '11111111111111111111111111111111';

function mockRpc(balance = 5_000_000, destAtaExists = true) {
  return {
    getLatestBlockhashAndContext: async () => ({
      context: { slot: 100 },
      value: { blockhash: FAKE_BLOCKHASH, lastValidBlockHeight: 500 },
    }),
    getBalance: async () => balance,
    getMultipleAccountsInfo: async () => [destAtaExists ? ({} as never) : null],
    getMinimumBalanceForRentExemption: async () => 2_039_280,
  };
}

test('resolveSolanaGiftFeeMode defaults to sponsored when sponsor is present and falls back to self-funded', () => {
  const sponsor = Keypair.generate().publicKey.toBase58();
  assert.equal(resolveSolanaGiftFeeMode({ sponsor }), 'sponsored');
  assert.equal(resolveSolanaGiftFeeMode({}), 'self-funded');
  assert.equal(resolveSolanaGiftFeeMode({ feeMode: 'self-funded', sponsor }), 'self-funded');
  assert.throws(() => resolveSolanaGiftFeeMode({ feeMode: 'sponsored' }), /sponsor/i);
});

test('sponsored CYPH gift fund + claim transactions validate and co-sign cleanly', async () => {
  const sender = Keypair.generate();
  const recipient = Keypair.generate();
  const sponsor = Keypair.generate();
  const entropy = new Uint8Array(16).fill(42);
  const giftAddress = deriveSolanaGiftAddress(entropy);

  const builtFund = await buildSolanaGiftFundTransaction({
    rpc: mockRpc(),
    signer: sender,
    giftAddress,
    asset: 'cyph',
    amountAtomic: 5_000_000n,
    sponsor: sponsor.publicKey.toBase58(),
  });
  assert.equal(builtFund.feeMode, 'sponsored');
  assert.equal(builtFund.kind, 'fund');

  const coSignedFund = coSignSolanaGiftTransaction(builtFund.transaction, sponsor, { kind: 'fund' });
  assert.equal(coSignedFund.authority, sender.publicKey.toBase58());
  assert.equal(coSignedFund.createsAta, true);

  // Claim in sponsored mode also sweeps any leftover self-funded SOL reserve cleanly.
  const builtClaim = await withSolanaGiftSigner(entropy, (giftSigner) =>
    buildSolanaGiftClaimTransaction({
      rpc: mockRpc(2_150_000),
      giftSigner,
      destination: recipient.publicKey.toBase58(),
      asset: 'cyph',
      amountAtomic: 5_000_000n,
      sponsor: sponsor.publicKey.toBase58(),
    }),
  );
  assert.equal(builtClaim.feeMode, 'sponsored');
  const coSignedClaim = coSignSolanaGiftTransaction(builtClaim.transaction, sponsor, { kind: 'claim' });
  assert.equal(coSignedClaim.authority, giftAddress);
  assert.ok(coSignedClaim.signature.length > 32);
});

test('self-funded SOL claim sweeps exact balance minus 5000 lamports so account drains to 0', async () => {
  const recipient = Keypair.generate();
  const entropy = new Uint8Array(16).fill(15);
  const giftBalance = 1_000_000;
  assert.equal(SOLANA_GIFT_TX_FEE_LAMPORTS, 5_000n);

  const builtClaim = await withSolanaGiftSigner(entropy, (giftSigner) =>
    buildSolanaGiftClaimTransaction({
      rpc: mockRpc(giftBalance),
      giftSigner,
      destination: recipient.publicKey.toBase58(),
      asset: 'sol',
      amountAtomic: 995_000n,
      feeMode: 'self-funded',
    }),
  );
  const tx = VersionedTransaction.deserialize(Buffer.from(builtClaim.transaction, 'base64'));
  const ix = tx.message.compiledInstructions[0]!;
  const view = new DataView(ix.data.buffer, ix.data.byteOffset, ix.data.byteLength);
  assert.equal(view.getBigUint64(4, true), BigInt(giftBalance) - 5_000n);
});

test('C1 regression: rejects uncapped ComputeBudget priority fee & price without explicit limit', () => {
  const sponsor = Keypair.generate();
  const sender = Keypair.generate();
  const recipient = Keypair.generate();

  // 1. Price without limit
  const msgNoLimit = new TransactionMessage({
    payerKey: sponsor.publicKey,
    recentBlockhash: FAKE_BLOCKHASH,
    instructions: [
      ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 1_000_000_000 }),
      SystemProgram.transfer({ fromPubkey: sender.publicKey, toPubkey: recipient.publicKey, lamports: 1000 }),
    ],
  }).compileToV0Message();
  const txNoLimit = new VersionedTransaction(msgNoLimit);
  txNoLimit.sign([sender]);
  assert.throws(
    () =>
      validateSolanaGiftTransaction(Buffer.from(txNoLimit.serialize()).toString('base64'), {
        expectedSponsor: sponsor.publicKey.toBase58(),
        kind: 'fund',
      }),
    /explicit SetComputeUnitLimit/i,
  );

  // 2. Price * limit > MAX_SPONSOR_GIFT_PRIORITY_FEE_LAMPORTS (50_000 lamports)
  const msgDrain = new TransactionMessage({
    payerKey: sponsor.publicKey,
    recentBlockhash: FAKE_BLOCKHASH,
    instructions: [
      ComputeBudgetProgram.setComputeUnitLimit({ units: 200_000 }),
      ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 500_000_000 }), // 100M lamports!
      SystemProgram.transfer({ fromPubkey: sender.publicKey, toPubkey: recipient.publicKey, lamports: 1000 }),
    ],
  }).compileToV0Message();
  const txDrain = new VersionedTransaction(msgDrain);
  txDrain.sign([sender]);
  assert.throws(
    () =>
      validateSolanaGiftTransaction(Buffer.from(txDrain.serialize()).toString('base64'), {
        expectedSponsor: sponsor.publicKey.toBase58(),
        kind: 'fund',
      }),
    /exceeds maximum sponsored gift fee/i,
  );
});

test('C2 regression: rejects ATA rent theft (create attacker ATA + close to attacker + 1-lamport transfer)', () => {
  const sponsor = Keypair.generate();
  const attacker = Keypair.generate();
  const decoy = Keypair.generate();
  const usdcMint = new PublicKey(SOLANA_USDC.mint);
  const attackerAta = getAssociatedTokenAddressSync(
    usdcMint,
    attacker.publicKey,
    false,
    TOKEN_PROGRAM_ID,
    ASSOCIATED_TOKEN_PROGRAM_ID,
  );

  const msg = new TransactionMessage({
    payerKey: sponsor.publicKey,
    recentBlockhash: FAKE_BLOCKHASH,
    instructions: [
      createAssociatedTokenAccountIdempotentInstruction(
        sponsor.publicKey,
        attackerAta,
        attacker.publicKey,
        usdcMint,
        TOKEN_PROGRAM_ID,
        ASSOCIATED_TOKEN_PROGRAM_ID,
      ),
      createCloseAccountInstruction(attackerAta, attacker.publicKey, attacker.publicKey, [], TOKEN_PROGRAM_ID),
      SystemProgram.transfer({ fromPubkey: attacker.publicKey, toPubkey: decoy.publicKey, lamports: 1 }),
    ],
  }).compileToV0Message();
  const tx = new VersionedTransaction(msg);
  tx.sign([attacker]);
  const encoded = Buffer.from(tx.serialize()).toString('base64');

  assert.throws(
    () =>
      validateSolanaGiftTransaction(encoded, {
        expectedSponsor: sponsor.publicKey.toBase58(),
        kind: 'fund',
      }),
    /ATA owner|CloseAccount/i,
  );
  assert.throws(
    () =>
      validateSolanaGiftTransaction(encoded, {
        expectedSponsor: sponsor.publicKey.toBase58(),
        kind: 'claim',
      }),
    /ATA owner|CloseAccount/i,
  );
});

test('self-funded CYPH gift adds claim reserve and sweeps cleanly without sponsor', async () => {
  const sender = Keypair.generate();
  const recipient = Keypair.generate();
  const entropy = new Uint8Array(16).fill(11);
  const giftAddress = deriveSolanaGiftAddress(entropy);

  const builtFund = await buildSolanaGiftFundTransaction({
    rpc: mockRpc(),
    signer: sender,
    giftAddress,
    asset: 'cyph',
    amountAtomic: 1_000_000n,
    feeMode: 'self-funded',
  });
  assert.equal(builtFund.claimReserveLamports, SOLANA_GIFT_CLAIM_RESERVE_LAMPORTS.toString());

  const builtClaim = await withSolanaGiftSigner(entropy, (giftSigner) =>
    buildSolanaGiftClaimTransaction({
      rpc: mockRpc(Number(SOLANA_GIFT_CLAIM_RESERVE_LAMPORTS), false),
      giftSigner,
      destination: recipient.publicKey.toBase58(),
      asset: 'cyph',
      amountAtomic: 1_000_000n,
      feeMode: 'self-funded',
    }),
  );
  assert.equal(builtClaim.feeMode, 'self-funded');
  assert.equal(builtClaim.feePayer, giftAddress);
});

test('sponsored token transfers must spend the signer ATA and name the destination owner', () => {
  const sponsor = Keypair.generate();
  const signer = Keypair.generate();
  const recipient = Keypair.generate();
  const mint = new PublicKey(SOLANA_USDC.mint);
  const ata = (owner: PublicKey) =>
    getAssociatedTokenAddressSync(mint, owner, false, TOKEN_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID);
  const build = (source: PublicKey, withAta: boolean) => {
    const msg = new TransactionMessage({
      payerKey: sponsor.publicKey,
      recentBlockhash: FAKE_BLOCKHASH,
      instructions: [
        ...(withAta
          ? [
              createAssociatedTokenAccountIdempotentInstruction(
                sponsor.publicKey,
                ata(recipient.publicKey),
                recipient.publicKey,
                mint,
                TOKEN_PROGRAM_ID,
                ASSOCIATED_TOKEN_PROGRAM_ID,
              ),
            ]
          : []),
        createTransferCheckedInstruction(
          source,
          mint,
          ata(recipient.publicKey),
          signer.publicKey,
          1_000_000n,
          SOLANA_USDC.decimals,
          [],
          TOKEN_PROGRAM_ID,
        ),
      ],
    }).compileToV0Message();
    const tx = new VersionedTransaction(msg);
    tx.sign([signer]);
    return Buffer.from(tx.serialize()).toString('base64');
  };
  const validate = (encoded: string) =>
    validateSolanaGiftTransaction(encoded, {
      expectedSponsor: sponsor.publicKey.toBase58(),
      kind: 'fund',
    });

  const good = validate(build(ata(signer.publicKey), true));
  assert.equal(good.createsAta, true);
  assert.match(good.authoritySignature, /^[1-9A-HJ-NP-Za-km-z]{64,88}$/);
  // The same message validates to the same identifier, before and after the sponsor signs.
  assert.equal(validate(build(ata(signer.publicKey), true)).authoritySignature, good.authoritySignature);

  assert.throws(() => validate(build(Keypair.generate().publicKey, true)), /associated token account/i);
  assert.throws(() => validate(build(ata(signer.publicKey), false)), /destination owner/i);
});
