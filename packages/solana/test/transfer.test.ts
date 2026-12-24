import test from 'node:test';
import assert from 'node:assert/strict';
import { Buffer } from 'buffer';
import { Keypair, PublicKey, SystemProgram, VersionedTransaction, ComputeBudgetProgram } from '@solana/web3.js';
import { ACCOUNT_SIZE, ASSOCIATED_TOKEN_PROGRAM_ID, AccountLayout, TOKEN_PROGRAM_ID, getAssociatedTokenAddressSync } from '@solana/spl-token';
import { SOLANA_USDC, buildSolanaTransfer, checkSolanaTransfer, getSolanaTransferOutcome, reviewSolanaTransfer, solanaTransferFeeLamports, verifySolanaSignature } from '../src/index';

const BLOCKHASH = '11111111111111111111111111111111';
const latest = { getLatestBlockhashAndContext: async () => ({ context: { slot: 1 }, value: { blockhash: BLOCKHASH, lastValidBlockHeight: 500 } }) };
const wallet = (lamports: number) => ({ owner: SystemProgram.programId, lamports, data: Buffer.alloc(0), executable: false });
function tokenAccount(owner: PublicKey, amount: bigint) {
  const data = Buffer.alloc(ACCOUNT_SIZE);
  AccountLayout.encode({ mint: new PublicKey(SOLANA_USDC.mint), owner, amount, delegateOption: 0, delegate: PublicKey.default, state: 1, isNativeOption: 0, isNative: 0n, delegatedAmount: 0n, closeAuthorityOption: 0, closeAuthority: PublicKey.default }, data);
  return { owner: TOKEN_PROGRAM_ID, lamports: 2_039_280, data, executable: false };
}
const reads = (accounts: unknown[], sizes: number[] = []) => ({
  getMultipleAccountsInfo: async () => accounts as never,
  getMinimumBalanceForRentExemption: async (size: number) => { sizes.push(size); return 2_039_280; },
});

test('a SOL review leaves room for the fee and never goes negative', async () => {
  const sender = Keypair.generate().publicKey.toBase58(), recipient = Keypair.generate().publicKey.toBase58();
  const fee = solanaTransferFeeLamports('sol');
  const review = await reviewSolanaTransfer({ rpc: reads([wallet(1_000_000), null]), sender, recipient, asset: 'sol' });
  assert.deepEqual(review, { feeLamports: fee.toString(), accountRentLamports: '0', senderLamports: '1000000', spendable: (1_000_000n - fee).toString() });
  assert.equal((await reviewSolanaTransfer({ rpc: reads([null, null]), sender, recipient, asset: 'sol' })).spendable, '0');
});

test('a token review charges rent only when the recipient has no account yet', async () => {
  const sender = Keypair.generate().publicKey, recipient = Keypair.generate().publicKey, sizes: number[] = [];
  const source = tokenAccount(sender, 7_000_000n);
  const options = { sender: sender.toBase58(), recipient: recipient.toBase58(), asset: 'usdc' as const };
  const opened = await reviewSolanaTransfer({ ...options, rpc: reads([wallet(5), wallet(5), source, tokenAccount(recipient, 0n)], sizes) });
  assert.equal(opened.accountRentLamports, '0');
  assert.equal(opened.spendable, '7000000');
  assert.deepEqual(sizes, []);
  const fresh = await reviewSolanaTransfer({ ...options, rpc: reads([wallet(5), null, source, null], sizes) });
  assert.equal(fresh.accountRentLamports, '2039280');
  assert.deepEqual(sizes, [ACCOUNT_SIZE]);
  assert.equal((await reviewSolanaTransfer({ ...options, rpc: reads([wallet(5), null, null, null]) })).spendable, '0');
});

test('addresses that are not wallets are refused before anything is signed', async () => {
  const signer = Keypair.generate(), sender = signer.publicKey.toBase58();
  const tokenAddress = getAssociatedTokenAddressSync(new PublicKey(SOLANA_USDC.mint), Keypair.generate().publicKey, false, TOKEN_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID).toBase58();
  for (const recipient of [tokenAddress, sender, 'not-an-address', '0x1111111111111111111111111111111111111111']) {
    await assert.rejects(reviewSolanaTransfer({ rpc: reads([null, null]), sender, recipient, asset: 'sol' }));
    await assert.rejects(buildSolanaTransfer({ rpc: latest, signer, recipient, asset: 'sol', amountAtomic: '1' }));
  }
  await assert.rejects(reviewSolanaTransfer({ rpc: reads([wallet(1), tokenAccount(signer.publicKey, 1n)]), sender, recipient: Keypair.generate().publicKey.toBase58(), asset: 'sol' }), /not a wallet address/);
});

test('a signed token transfer moves exactly the amount, from the sender, to the named owner', async () => {
  const signer = Keypair.generate(), recipient = Keypair.generate().publicKey;
  const signed = await buildSolanaTransfer({ rpc: latest, signer, recipient: recipient.toBase58(), asset: 'usdc', amountAtomic: '1500000' });
  const tx = VersionedTransaction.deserialize(Buffer.from(signed.transaction, 'base64')), keys = tx.message.staticAccountKeys;
  assert.equal(tx.message.header.numRequiredSignatures, 1);
  assert.ok(keys[0]?.equals(signer.publicKey));
  assert.ok(verifySolanaSignature(signer.publicKey.toBase58(), tx.message.serialize(), signed.signature));
  assert.deepEqual([signed.blockhash, signed.slot, signed.lastValidBlockHeight], [BLOCKHASH, 1, 500]);
  const programs = tx.message.compiledInstructions.map(ix => keys[ix.programIdIndex]?.toBase58());
  assert.deepEqual(programs, [ComputeBudgetProgram.programId, ComputeBudgetProgram.programId, ASSOCIATED_TOKEN_PROGRAM_ID, TOKEN_PROGRAM_ID].map(String));
  const move = tx.message.compiledInstructions[3];
  assert.ok(move);
  const account = (owner: PublicKey) => getAssociatedTokenAddressSync(new PublicKey(SOLANA_USDC.mint), owner, false, TOKEN_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID).toBase58();
  assert.deepEqual(move.accountKeyIndexes.map(index => keys[index]?.toBase58()), [account(signer.publicKey), SOLANA_USDC.mint, account(recipient), signer.publicKey.toBase58()]);
  assert.equal(Buffer.from(move.data).readBigUInt64LE(1), 1_500_000n);
});

test('the fee shown is the fee the compiled SOL transfer pays, and amounts are exact', async () => {
  const signer = Keypair.generate(), recipient = Keypair.generate().publicKey;
  const signed = await buildSolanaTransfer({ rpc: latest, signer, recipient: recipient.toBase58(), asset: 'sol', amountAtomic: '123456789' });
  const [limit, price, move] = VersionedTransaction.deserialize(Buffer.from(signed.transaction, 'base64')).message.compiledInstructions;
  assert.ok(limit && price && move);
  const units = BigInt(Buffer.from(limit.data).readUInt32LE(1)), micro = Buffer.from(price.data).readBigUInt64LE(1);
  assert.equal(5_000n + (units * micro + 999_999n) / 1_000_000n, solanaTransferFeeLamports('sol'));
  assert.equal(Buffer.from(move.data).readBigUInt64LE(4), 123_456_789n);
  for (const amountAtomic of ['0', '-1', '1.5', '18446744073709551616']) {
    await assert.rejects(buildSolanaTransfer({ rpc: latest, signer, recipient: recipient.toBase58(), asset: 'sol', amountAtomic }));
  }
});

test('a transfer that would fail is reported in plain words', async () => {
  const signed = await buildSolanaTransfer({ rpc: latest, signer: Keypair.generate(), recipient: Keypair.generate().publicKey.toBase58(), asset: 'sol', amountAtomic: '1' });
  const check = (err: unknown, logs: string[] = []) => checkSolanaTransfer({ simulateTransaction: (async () => ({ context: { slot: 1 }, value: { err, logs } })) as never }, signed);
  await check(null);
  await assert.rejects(check({ InsufficientFundsForRent: { account_index: 1 } }), /0\.0009 SOL/);
  await assert.rejects(check('InsufficientFundsForFee'), /network fee/);
  await assert.rejects(check({ InstructionError: [3, { Custom: 1 }] }, ['Program log: Error: insufficient funds']), /Not enough balance/);
  await assert.rejects(check({ InstructionError: [0, 'x'] }), /Nothing was sent/);
});

test('a missing transfer counts as expired only with evidence that it can no longer land', async () => {
  const transfer = { signature: '1'.repeat(64), blockhash: BLOCKHASH, slot: 1_000, lastValidBlockHeight: 500 };
  type Status = { err: unknown; confirmationStatus: string } | null;
  const rpc = (over: { statuses?: Status[]; statusSlot?: number; height?: number; valid?: boolean; slot?: number; oldest?: number; receipt?: unknown } = {}) => {
    const statuses = [...(over.statuses ?? [])];
    return {
      getSignatureStatuses: async () => ({ context: { slot: over.statusSlot ?? 1_400 }, value: [statuses.shift() ?? null] }),
      getBlockHeight: async () => over.height ?? 501,
      isBlockhashValid: async () => ({ context: { slot: over.slot ?? 1_400 }, value: over.valid ?? false }),
      getFirstAvailableBlock: async () => over.oldest ?? 0,
      getTransaction: async () => over.receipt ?? null,
    } as never;
  };
  const outcome = (over?: Parameters<typeof rpc>[0]) => getSolanaTransferOutcome(rpc(over), transfer);
  assert.equal(await outcome(), 'expired');
  assert.equal(await outcome({ height: 500 }), 'pending');
  assert.equal(await outcome({ valid: true }), 'pending');
  assert.equal(await outcome({ slot: 1_000 }), 'pending');
  assert.equal(await outcome({ statusSlot: 1_399 }), 'pending');
  assert.equal(await outcome({ oldest: 1_001 }), 'pending');
  assert.equal(await outcome({ receipt: {} }), 'pending');
  assert.equal(await outcome({ statuses: [{ err: null, confirmationStatus: 'confirmed' }] }), 'confirmed');
  assert.equal(await outcome({ statuses: [{ err: { InstructionError: [3, 'x'] }, confirmationStatus: 'finalized' }] }), 'failed');
  assert.equal(await outcome({ statuses: [{ err: 'x', confirmationStatus: 'processed' }] }), 'pending');
  // It landed between the two looks.
  assert.equal(await outcome({ statuses: [null, { err: null, confirmationStatus: 'finalized' }] }), 'confirmed');
});
