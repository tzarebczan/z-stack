import test from 'node:test';
import assert from 'node:assert/strict';
import { Buffer } from 'buffer';
import { Keypair, PublicKey, SystemProgram, TransactionMessage, VersionedTransaction, ComputeBudgetProgram, type TransactionInstruction } from '@solana/web3.js';
import { ACCOUNT_SIZE, ASSOCIATED_TOKEN_PROGRAM_ID, AccountLayout, TOKEN_PROGRAM_ID, getAssociatedTokenAddressSync } from '@solana/spl-token';
import { SOLANA_USDC, buildSolanaTransfer, checkSolanaTransfer, getSolanaSpendable, getSolanaTransferOutcome, readSolanaTransfer, reviewSolanaTransfer, solanaTransferFeeLamports, verifySolanaSignature } from '../src/index';

const BLOCKHASH = '11111111111111111111111111111111';
const latest = { getLatestBlockhashAndContext: async () => ({ context: { slot: 1 }, value: { blockhash: BLOCKHASH, lastValidBlockHeight: 500 } }) };
const wallet = (lamports: number) => ({ owner: SystemProgram.programId, lamports, data: Buffer.alloc(0), executable: false });
function tokenAccount(owner: PublicKey, amount: bigint, state = 1) {
  const data = Buffer.alloc(ACCOUNT_SIZE);
  AccountLayout.encode({ mint: new PublicKey(SOLANA_USDC.mint), owner, amount, delegateOption: 0, delegate: PublicKey.default, state, isNativeOption: 0, isNative: 0n, delegatedAmount: 0n, closeAuthorityOption: 0, closeAuthority: PublicKey.default }, data);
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
  // The address of a token account does not change when its owner does.
  const foreign = reads([wallet(5), null, source, tokenAccount(Keypair.generate().publicKey, 0n)]);
  await assert.rejects(reviewSolanaTransfer({ ...options, rpc: foreign }), /belongs to someone else/);
  await assert.rejects(reviewSolanaTransfer({ ...options, rpc: reads([wallet(5), null, source, tokenAccount(recipient, 0n, 2)]) }), /cannot receive/);
});

test('an account that is not opened by the transfer is looked at again before signing', async () => {
  const recipient = Keypair.generate().publicKey;
  const check = (account: unknown) => checkSolanaTransfer({ sender: Keypair.generate().publicKey.toBase58(), recipient: recipient.toBase58(), asset: 'usdc', openRecipientAccount: false, amountAtomic: '1', rpc: { ...latest, ...reads([account]), simulateTransaction: (async () => ({ context: { slot: 1 }, value: { err: null, logs: [] } })) as never } });
  await check(tokenAccount(recipient, 0n));
  await assert.rejects(check(null), /Review this payment again/);
  await assert.rejects(check(tokenAccount(Keypair.generate().publicKey, 0n)), /belongs to someone else/);
});

test('addresses that are not wallets are refused before anything is signed', async () => {
  const signer = Keypair.generate(), sender = signer.publicKey.toBase58();
  const tokenAddress = getAssociatedTokenAddressSync(new PublicKey(SOLANA_USDC.mint), Keypair.generate().publicKey, false, TOKEN_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID).toBase58();
  for (const recipient of [tokenAddress, sender, 'not-an-address', '0x1111111111111111111111111111111111111111']) {
    await assert.rejects(reviewSolanaTransfer({ rpc: reads([null, null]), sender, recipient, asset: 'sol' }));
    await assert.rejects(buildSolanaTransfer({ rpc: latest, signer, recipient, asset: 'sol', openRecipientAccount: false, amountAtomic: '1' }));
  }
  await assert.rejects(reviewSolanaTransfer({ rpc: reads([wallet(1), tokenAccount(signer.publicKey, 1n)]), sender, recipient: Keypair.generate().publicKey.toBase58(), asset: 'sol' }), /not a wallet address/);
});

test('a signed token transfer moves exactly the amount, from the sender, to the named owner', async () => {
  const signer = Keypair.generate(), recipient = Keypair.generate().publicKey;
  const signed = await buildSolanaTransfer({ rpc: latest, signer, recipient: recipient.toBase58(), asset: 'usdc', openRecipientAccount: true, amountAtomic: '1500000' });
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

test('the recipient\'s account is opened only when the sender agreed to pay for it', async () => {
  const signed = await buildSolanaTransfer({ rpc: latest, signer: Keypair.generate(), recipient: Keypair.generate().publicKey.toBase58(), asset: 'usdc', openRecipientAccount: false, amountAtomic: '1' });
  const { staticAccountKeys: keys, compiledInstructions } = VersionedTransaction.deserialize(Buffer.from(signed.transaction, 'base64')).message;
  assert.deepEqual(compiledInstructions.map(ix => keys[ix.programIdIndex]?.toBase58()), [ComputeBudgetProgram.programId, ComputeBudgetProgram.programId, TOKEN_PROGRAM_ID].map(String));
});

test('only the token account a transfer spends from counts as spendable', async () => {
  const owner = Keypair.generate().publicKey, seen: string[][] = [];
  const spendable = (accounts: unknown[]) => getSolanaSpendable({ owner: owner.toBase58(), rpc: { getMultipleAccountsInfo: async (keys: PublicKey[]) => { seen.push(keys.map(String)); return accounts as never; } } });
  assert.deepEqual(await spendable([wallet(9), tokenAccount(owner, 7n), null]), { sol: '9', usdc: '7', cyph: '0' });
  assert.equal(seen[0]?.[1], getAssociatedTokenAddressSync(new PublicKey(SOLANA_USDC.mint), owner, false, TOKEN_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID).toBase58());
  assert.deepEqual(await spendable([null, tokenAccount(owner, 7n, 2), null]), { sol: '0', usdc: '0', cyph: '0' });
  await assert.rejects(spendable([null, tokenAccount(Keypair.generate().publicKey, 7n), null]), /does not belong/);
});

test('a relay can tell a transfer built here from any other transaction', async () => {
  const signer = Keypair.generate(), sender = signer.publicKey.toBase58(), recipient = Keypair.generate().publicKey;
  for (const order of [
    { asset: 'sol', openRecipientAccount: false, amountAtomic: '5' },
    { asset: 'usdc', openRecipientAccount: false, amountAtomic: '6' },
    { asset: 'usdc', openRecipientAccount: true, amountAtomic: '7' },
    { asset: 'cyph', openRecipientAccount: true, amountAtomic: '8' },
  ] as const) {
    const signed = await buildSolanaTransfer({ rpc: latest, signer, recipient: recipient.toBase58(), ...order });
    assert.deepEqual(readSolanaTransfer(signed.transaction), { sender, asset: order.asset, amountAtomic: order.amountAtomic, signature: signed.signature });
  }
  const pay = SystemProgram.transfer({ fromPubkey: signer.publicKey, toPubkey: recipient, lamports: 5 });
  const limits = (units: number, microLamports: number) => [ComputeBudgetProgram.setComputeUnitLimit({ units }), ComputeBudgetProgram.setComputeUnitPrice({ microLamports })];
  const encode = (instructions: TransactionInstruction[], signers = [signer]) => {
    const tx = new VersionedTransaction(new TransactionMessage({ payerKey: signer.publicKey, recentBlockhash: BLOCKHASH, instructions }).compileToV0Message());
    if (signers.length) tx.sign(signers);
    return Buffer.from(tx.serialize()).toString('base64');
  };
  const own = VersionedTransaction.deserialize(Buffer.from((await buildSolanaTransfer({ rpc: latest, signer, recipient: recipient.toBase58(), asset: 'sol', openRecipientAccount: false, amountAtomic: '5' })).transaction, 'base64'));
  const budget = TransactionMessage.decompile(own.message).instructions.slice(0, 2);
  assert.equal(readSolanaTransfer(encode([...budget, pay])).amountAtomic, '5');
  for (const transaction of ['', 'AQID', encode([pay]), encode([...limits(1_400_000, 9_000_000), pay]), encode([...budget, pay, pay]), encode([...budget, pay], []), encode([...budget, SystemProgram.transfer({ fromPubkey: signer.publicKey, toPubkey: signer.publicKey, lamports: 5 })]), encode([...budget, SystemProgram.allocate({ accountPubkey: signer.publicKey, space: 1 })])]) {
    assert.throws(() => readSolanaTransfer(transaction), /not a supported Solana transfer/);
  }
});

test('the fee shown is the fee the compiled SOL transfer pays, and amounts are exact', async () => {
  const signer = Keypair.generate(), recipient = Keypair.generate().publicKey;
  const signed = await buildSolanaTransfer({ rpc: latest, signer, recipient: recipient.toBase58(), asset: 'sol', openRecipientAccount: false, amountAtomic: '123456789' });
  const [limit, price, move] = VersionedTransaction.deserialize(Buffer.from(signed.transaction, 'base64')).message.compiledInstructions;
  assert.ok(limit && price && move);
  const units = BigInt(Buffer.from(limit.data).readUInt32LE(1)), micro = Buffer.from(price.data).readBigUInt64LE(1);
  assert.equal(5_000n + (units * micro + 999_999n) / 1_000_000n, solanaTransferFeeLamports('sol'));
  assert.equal(Buffer.from(move.data).readBigUInt64LE(4), 123_456_789n);
  for (const amountAtomic of ['0', '-1', '1.5', '18446744073709551616']) {
    await assert.rejects(buildSolanaTransfer({ rpc: latest, signer, recipient: recipient.toBase58(), asset: 'sol', openRecipientAccount: false, amountAtomic }));
  }
});

test('a transfer that would fail is reported in plain words, without showing the node signed bytes', async () => {
  const order = { sender: Keypair.generate().publicKey.toBase58(), recipient: Keypair.generate().publicKey.toBase58(), asset: 'sol', openRecipientAccount: false, amountAtomic: '1' } as const;
  let shown: VersionedTransaction | undefined;
  const check = (err: unknown, logs: string[] = []) => checkSolanaTransfer({ ...order, rpc: { ...latest, simulateTransaction: async (tx: VersionedTransaction) => { shown = tx; return { context: { slot: 1 }, value: { err, logs } }; } } as never });
  await check(null);
  assert.ok(shown && shown.signatures.length === 1 && shown.signatures[0]?.every(byte => byte === 0));
  await assert.rejects(check({ InsufficientFundsForRent: { account_index: 1 } }), /0\.0009 SOL/);
  await assert.rejects(check('InsufficientFundsForFee'), /network fee/);
  await assert.rejects(check({ InstructionError: [3, { Custom: 1 }] }, ['Program log: Error: insufficient funds']), /Not enough balance/);
  await assert.rejects(check({ InstructionError: [0, 'x'] }), /Nothing was sent/);
});

test('a missing transfer counts as expired only when every block it could be in was read', async () => {
  const signature = '1'.repeat(64), hash = (slot: number) => new PublicKey(Buffer.alloc(32, slot % 251 + 1)).toBase58();
  const transfer = { signature, blockhash: BLOCKHASH, slot: 1_000, lastValidBlockHeight: 500 };
  // 200 blocks exist, but the 155th is already past the last one that could hold it.
  const slots = Array.from({ length: 200 }, (_, index) => 1_000 + index), scanned = new Set<number>();
  type Status = { err: unknown; confirmationStatus: string } | null;
  const receipt = (err: unknown) => ({ meta: { err }, transaction: { signatures: [signature] } });
  const outcome = (over: { status?: Status; height?: number; valid?: boolean; slot?: number; oldest?: number; receipt?: unknown; endHeight?: number; missing?: number; landedAt?: number; noHistory?: boolean; limit?: number; blocks?: Map<number, never> } = {}) => getSolanaTransferOutcome({
    getSignatureStatuses: async () => ({ context: { slot: 1_400 }, value: [over.status ?? null] }),
    getBlockHeight: async () => over.height ?? 501,
    isBlockhashValid: async () => ({ context: { slot: over.slot ?? 1_400 }, value: over.valid ?? false }),
    getFirstAvailableBlock: async () => over.oldest ?? 0,
    getTransaction: async () => { if (over.noHistory) throw new Error('Transaction history is not available'); return over.receipt ?? null; },
    getBlocks: async () => slots.filter(slot => slot !== over.missing),
    getBlock: async (slot: number) => ({ blockhash: hash(slot), previousBlockhash: hash(slot - 1), parentSlot: slot - 1, blockHeight: over.endHeight ?? 501 }),
    getBlockSignatures: async (slot: number) => { if (over.limit !== undefined && over.limit-- <= 0) throw new Error('429'); scanned.add(slot); return { blockhash: hash(slot), previousBlockhash: hash(slot - 1), parentSlot: slot - 1, signatures: slot === over.landedAt ? [signature] : [] }; },
  } as never, transfer, over.blocks);
  assert.equal(await outcome(), 'expired');
  assert.equal(scanned.size, 155);
  for (const pending of [{ height: 500 }, { valid: true }, { slot: 1_000 }, { height: 500, status: { err: 'x', confirmationStatus: 'processed' } }]) assert.equal(await outcome(pending), 'pending');
  // Seen once, but in a block that never became final.
  assert.equal(await outcome({ status: { err: null, confirmationStatus: 'processed' } }), 'expired');
  // It can no longer land, but the node cannot rule out that it did.
  for (const gap of [{ oldest: 1_001 }, { missing: 1_050 }, { landedAt: 1_050 }, { endHeight: 500 }, { noHistory: true }, { receipt: { meta: null, transaction: { signatures: [signature] } } }]) assert.equal(await outcome(gap), 'unresolved');
  assert.equal(await outcome({ status: { err: null, confirmationStatus: 'confirmed' } }), 'confirmed');
  assert.equal(await outcome({ status: { err: { InstructionError: [3, 'x'] }, confirmationStatus: 'finalized' } }), 'failed');
  // A rate limit cuts the scan short. The next look continues where it stopped.
  const blocks = new Map<number, never>();
  assert.equal(await outcome({ blocks, limit: 100 }), 'unresolved');
  assert.equal(blocks.size, 100);
  assert.equal(await outcome({ blocks, limit: 55 }), 'expired');
  // The status cache forgot it, the transaction history did not.
  assert.equal(await outcome({ receipt: receipt(null) }), 'confirmed');
  assert.equal(await outcome({ receipt: receipt({ InstructionError: [3, 'x'] }) }), 'failed');
});
