/**
 * Plain wallet-to-wallet transfers of SOL and the supported tokens, paid for by the sender.
 *
 * `reviewSolanaTransfer` reads what a transfer will cost, `buildSolanaTransfer` signs it,
 * `checkSolanaTransfer` runs it against current chain state without sending it, and
 * `getSolanaTransferOutcome` follows it afterwards. The caller owns broadcasting and must record the signature first: a signed transfer may
 * land until its blockhash expires, whatever the broadcast call reports.
 */
import { Buffer } from 'buffer';
import bs58 from 'bs58';
import { ComputeBudgetProgram, PublicKey, SystemProgram, TransactionMessage, VersionedTransaction, type Keypair, type TransactionInstruction } from '@solana/web3.js';
import { ASSOCIATED_TOKEN_PROGRAM_ID, createAssociatedTokenAccountIdempotentInstruction, createTransferCheckedInstruction, getAssociatedTokenAddressSync, unpackAccount } from '@solana/spl-token';
import { AtomicAmountSchema, SOLANA_CYPH, SOLANA_USDC, SolanaAddressSchema, type SolanaToken } from './tokens';
import type { SolanaRpc } from './wallet';

export type SolanaTransferAsset = 'sol' | 'usdc' | 'cyph';

const TOKENS: Readonly<Record<'usdc' | 'cyph', SolanaToken>> = Object.freeze({ usdc: SOLANA_USDC, cyph: SOLANA_CYPH });
const SIGNATURE_FEE_LAMPORTS = 5_000n;
/** A small tip so a transfer still lands while the network is busy. */
const COMPUTE_UNIT_PRICE_MICRO_LAMPORTS = 50_000n;
const COMPUTE_UNITS = Object.freeze({ sol: 1_000, token: 120_000 });
/** Rent for an account without data. A new or drained SOL account must hold this much, or nothing. */
export const SOLANA_ACCOUNT_RENT_LAMPORTS = 890_880n;

/** What the sender pays the network, whether or not the transfer succeeds. */
export function solanaTransferFeeLamports(asset: SolanaTransferAsset): bigint {
  const units = BigInt(asset === 'sol' ? COMPUTE_UNITS.sol : COMPUTE_UNITS.token);
  return SIGNATURE_FEE_LAMPORTS + (units * COMPUTE_UNIT_PRICE_MICRO_LAMPORTS + 999_999n) / 1_000_000n;
}

export type SolanaTransferReview = {
  readonly feeLamports: string;
  /** SOL the sender locks to open the recipient's token account. "0" when it already exists. */
  readonly accountRentLamports: string;
  /** SOL the sender owns. */
  readonly senderLamports: string;
  /** What the transfer can spend: SOL after fees, or the sender's own token account. */
  readonly spendable: string;
};

function parties(sender: string, recipient: string) {
  const from = new PublicKey(SolanaAddressSchema.parse(sender));
  const parsed = SolanaAddressSchema.safeParse(recipient);
  if (!parsed.success) throw new Error('Enter a valid Solana address.');
  const to = new PublicKey(parsed.data);
  if (to.equals(from)) throw new Error('This is your own address.');
  // Token accounts, mints and programs are not wallets. Tokens sent to one can be lost.
  if (!PublicKey.isOnCurve(to.toBytes())) throw new Error('This is not a wallet address. Ask for the recipient\'s main Solana address.');
  return { from, to };
}
function tokenAccounts(token: SolanaToken, from: PublicKey, to: PublicKey) {
  const mint = new PublicKey(token.mint), program = new PublicKey(token.program);
  const account = (owner: PublicKey) => getAssociatedTokenAddressSync(mint, owner, false, program, ASSOCIATED_TOKEN_PROGRAM_ID);
  return { mint, program, source: account(from), destination: account(to) };
}

/** Reads the cost and the spendable balance. Signs and sends nothing. */
export async function reviewSolanaTransfer(options: {
  rpc: Pick<SolanaRpc, 'getMultipleAccountsInfo' | 'getMinimumBalanceForRentExemption'>;
  sender: string;
  recipient: string;
  asset: SolanaTransferAsset;
}): Promise<SolanaTransferReview> {
  const { from, to } = parties(options.sender, options.recipient);
  const fee = solanaTransferFeeLamports(options.asset);
  if (options.asset === 'sol') {
    const [sender, recipient] = await options.rpc.getMultipleAccountsInfo([from, to], 'confirmed');
    requireWallet(recipient);
    const lamports = BigInt(sender?.lamports ?? 0);
    return Object.freeze({ feeLamports: fee.toString(), accountRentLamports: '0', senderLamports: lamports.toString(), spendable: (lamports > fee ? lamports - fee : 0n).toString() });
  }
  const token = TOKENS[options.asset];
  const { program, source, destination } = tokenAccounts(token, from, to);
  const [sender, recipient, sourceInfo, destinationInfo] = await options.rpc.getMultipleAccountsInfo([from, to, source, destination], 'confirmed');
  requireWallet(recipient);
  const held = sourceInfo ? unpackAccount(source, sourceInfo, program) : null;
  if (held && (!held.owner.equals(from) || held.mint.toBase58() !== token.mint)) throw new Error('The token account does not belong to this wallet.');
  // The recipient's account needs as much room as the sender's: token extensions add to it.
  const rent = destinationInfo ? 0 : await options.rpc.getMinimumBalanceForRentExemption(sourceInfo?.data.length ?? 165, 'confirmed');
  if (!Number.isSafeInteger(rent) || rent < 0) throw new Error('Unsafe rent amount.');
  return Object.freeze({ feeLamports: fee.toString(), accountRentLamports: String(rent), senderLamports: String(sender?.lamports ?? 0), spendable: String(held && !held.isFrozen ? held.amount : 0n) });
}
/** An address someone never used is fine. One that holds a program's data is not a wallet. */
function requireWallet(info: { owner: PublicKey } | null | undefined): void {
  if (info && !info.owner.equals(SystemProgram.programId)) throw new Error('This is not a wallet address. Ask for the recipient\'s main Solana address.');
}

export type SignedSolanaTransfer = {
  readonly transaction: string;
  /** Known before broadcast, so the transfer can be followed even if the broadcast call fails. */
  readonly signature: string;
  readonly blockhash: string;
  /** The slot the blockhash was read at. The transfer cannot be in an earlier block. */
  readonly slot: number;
  readonly lastValidBlockHeight: number;
};

export async function buildSolanaTransfer(options: {
  rpc: Pick<SolanaRpc, 'getLatestBlockhashAndContext'>;
  signer: Keypair;
  recipient: string;
  asset: SolanaTransferAsset;
  amountAtomic: string;
}): Promise<SignedSolanaTransfer> {
  const { from, to } = parties(options.signer.publicKey.toBase58(), options.recipient);
  const amount = BigInt(AtomicAmountSchema.parse(options.amountAtomic));
  if (amount <= 0n) throw new Error('Enter an amount to send.');
  const instructions: TransactionInstruction[] = [
    ComputeBudgetProgram.setComputeUnitLimit({ units: options.asset === 'sol' ? COMPUTE_UNITS.sol : COMPUTE_UNITS.token }),
    ComputeBudgetProgram.setComputeUnitPrice({ microLamports: COMPUTE_UNIT_PRICE_MICRO_LAMPORTS }),
  ];
  if (options.asset === 'sol') instructions.push(SystemProgram.transfer({ fromPubkey: from, toPubkey: to, lamports: amount }));
  else {
    const token = TOKENS[options.asset];
    const { mint, program, source, destination } = tokenAccounts(token, from, to);
    instructions.push(
      createAssociatedTokenAccountIdempotentInstruction(from, destination, to, mint, program, ASSOCIATED_TOKEN_PROGRAM_ID),
      createTransferCheckedInstruction(source, mint, destination, from, amount, token.decimals, [], program),
    );
  }
  const latest = await options.rpc.getLatestBlockhashAndContext('confirmed');
  const transaction = new VersionedTransaction(new TransactionMessage({ payerKey: from, recentBlockhash: latest.value.blockhash, instructions }).compileToV0Message());
  transaction.sign([options.signer]);
  const signature = transaction.signatures[0];
  if (!signature) throw new Error('The transfer was not signed.');
  return Object.freeze({ transaction: Buffer.from(transaction.serialize()).toString('base64'), signature: bs58.encode(signature), blockhash: latest.value.blockhash, slot: latest.context.slot, lastValidBlockHeight: latest.value.lastValidBlockHeight });
}

/** Runs a signed transfer against current state. Throws a readable reason when it would fail. */
export async function checkSolanaTransfer(rpc: Pick<SolanaRpc, 'simulateTransaction'>, transfer: SignedSolanaTransfer): Promise<void> {
  const transaction = VersionedTransaction.deserialize(Buffer.from(transfer.transaction, 'base64'));
  const { value } = await rpc.simulateTransaction(transaction, { sigVerify: false, commitment: 'confirmed' });
  if (!value.err) return;
  const reason = JSON.stringify(value.err) + (value.logs ?? []).join('\n');
  if (/InsufficientFundsForRent/.test(reason)) throw new Error('A Solana account must keep about 0.0009 SOL or be emptied. Send a little more or less SOL.');
  if (/InsufficientFundsForFee|insufficient lamports|AccountNotFound/.test(reason)) throw new Error('Not enough SOL to pay the network fee.');
  if (/insufficient funds/i.test(reason)) throw new Error('Not enough balance for this amount.');
  if (/frozen/i.test(reason)) throw new Error('This token account is frozen by its issuer.');
  throw new Error('Solana would reject this transfer. Nothing was sent.');
}

export type SolanaTransferOutcome = 'pending' | 'confirmed' | 'failed' | 'expired';

/**
 * What became of a transfer that may have been broadcast. `expired` means it did not land
 * and no longer can, so its funds can be spent again. Anything short of that evidence, such
 * as a node that is behind or has pruned the blocks in question, stays `pending`.
 */
export async function getSolanaTransferOutcome(
  rpc: Pick<SolanaRpc, 'getSignatureStatuses' | 'getBlockHeight' | 'isBlockhashValid' | 'getFirstAvailableBlock' | 'getTransaction'>,
  transfer: Pick<SignedSolanaTransfer, 'signature' | 'blockhash' | 'slot' | 'lastValidBlockHeight'>,
): Promise<SolanaTransferOutcome> {
  const status = async () => {
    const { context, value } = await rpc.getSignatureStatuses([transfer.signature], { searchTransactionHistory: true });
    const found = value[0];
    if (!found) return { slot: context.slot, outcome: null };
    const settled = found.confirmationStatus === 'confirmed' || found.confirmationStatus === 'finalized';
    return { slot: context.slot, outcome: !settled ? 'pending' as const : found.err ? 'failed' as const : 'confirmed' as const };
  };
  const first = await status();
  if (first.outcome) return first.outcome;
  if (await rpc.getBlockHeight('finalized') <= transfer.lastValidBlockHeight) return 'pending';
  const validity = await rpc.isBlockhashValid(transfer.blockhash, { commitment: 'finalized' });
  if (validity.value !== false || validity.context.slot <= transfer.slot) return 'pending';
  if (await rpc.getFirstAvailableBlock() > transfer.slot) return 'pending';
  // Ask again now that the blockhash is dead, and only believe a node that has seen as much.
  const last = await status();
  if (last.outcome) return last.outcome;
  if (last.slot < validity.context.slot) return 'pending';
  const receipt = await rpc.getTransaction(transfer.signature, { commitment: 'finalized', maxSupportedTransactionVersion: 0 });
  return receipt ? 'pending' : 'expired';
}
