import test from 'node:test';
import assert from 'node:assert/strict';
import {
  Keypair,
  SystemProgram,
  TransactionMessage,
  VersionedTransaction,
} from '@solana/web3.js';
import { Buffer } from 'buffer';
import {
  SOLANA_GIFT_CLAIM_RESERVE_LAMPORTS,
  buildSolanaGiftClaimTransaction,
  buildSolanaGiftFundTransaction,
  coSignSolanaGiftTransaction,
  deriveSolanaGiftAddress,
  resolveSolanaGiftFeeMode,
  validateSolanaGiftTransaction,
  withSolanaGiftSigner,
} from '../src/index';

const FAKE_BLOCKHASH = '11111111111111111111111111111111';

function mockRpc(balance = 5_000_000) {
  return {
    getLatestBlockhashAndContext: async () => ({
      context: { slot: 100 },
      value: { blockhash: FAKE_BLOCKHASH, lastValidBlockHeight: 500 },
    }),
    getBalance: async () => balance,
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

  // 1. Fund CYPH (Token-2022) in default sponsored mode
  const builtFund = await buildSolanaGiftFundTransaction({
    rpc: mockRpc(),
    signer: sender,
    giftAddress,
    asset: 'cyph',
    amountAtomic: 5_000_000n,
    sponsor: sponsor.publicKey.toBase58(),
  });
  assert.equal(builtFund.feeMode, 'sponsored');
  assert.equal(builtFund.feePayer, sponsor.publicKey.toBase58());
  assert.equal(builtFund.claimReserveLamports, '0');

  const coSignedFund = coSignSolanaGiftTransaction(builtFund.transaction, sponsor);
  assert.equal(coSignedFund.authority, sender.publicKey.toBase58());
  assert.ok(coSignedFund.signature.length > 32);

  // 2. Claim CYPH (sweeps tokens + closes empty gift ATA back to sponsor)
  const builtClaim = await withSolanaGiftSigner(entropy, (giftSigner) =>
    buildSolanaGiftClaimTransaction({
      rpc: mockRpc(0),
      giftSigner,
      destination: recipient.publicKey.toBase58(),
      asset: 'cyph',
      amountAtomic: 5_000_000n,
      sponsor: sponsor.publicKey.toBase58(),
    }),
  );
  assert.equal(builtClaim.feeMode, 'sponsored');
  const coSignedClaim = coSignSolanaGiftTransaction(builtClaim.transaction, sponsor);
  assert.equal(coSignedClaim.authority, giftAddress);
  assert.ok(coSignedClaim.signature.length > 32);
});

test('self-funded CYPH gift adds claim reserve and signs completely without sponsor', async () => {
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
  assert.equal(builtFund.feeMode, 'self-funded');
  assert.equal(builtFund.feePayer, sender.publicKey.toBase58());
  assert.equal(builtFund.claimReserveLamports, SOLANA_GIFT_CLAIM_RESERVE_LAMPORTS.toString());

  const builtClaim = await withSolanaGiftSigner(entropy, (giftSigner) =>
    buildSolanaGiftClaimTransaction({
      rpc: mockRpc(Number(SOLANA_GIFT_CLAIM_RESERVE_LAMPORTS)),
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

test('validator rejects malicious transaction trying to transfer SOL from sponsor', () => {
  const sponsor = Keypair.generate();
  const attacker = Keypair.generate();
  const message = new TransactionMessage({
    payerKey: sponsor.publicKey,
    recentBlockhash: FAKE_BLOCKHASH,
    instructions: [
      SystemProgram.transfer({
        fromPubkey: sponsor.publicKey,
        toPubkey: attacker.publicKey,
        lamports: 1_000_000_000n,
      }),
    ],
  }).compileToV0Message();
  const tx = new VersionedTransaction(message);
  tx.sign([sponsor]);
  const encoded = Buffer.from(tx.serialize()).toString('base64');

  assert.throws(
    () =>
      validateSolanaGiftTransaction(encoded, {
        expectedSponsor: sponsor.publicKey.toBase58(),
      }),
    /exactly sponsor|never the sponsor/i,
  );
});
