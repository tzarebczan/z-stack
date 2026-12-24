/**
 * Plain wallet-to-wallet transfers of SOL and the supported tokens, paid for by the sender.
 *
 * `reviewSolanaTransfer` reads what a transfer will cost, `checkSolanaTransfer` runs it unsigned
 * against current chain state, `buildSolanaTransfer` signs it, and `getSolanaTransferOutcome`
 * follows it afterwards. Whoever holds the signed bytes can send them, so the caller must save
 * them before they go anywhere: a signed transfer may land until its blockhash expires, whatever
 * the broadcast call reports.
 */
import { Buffer } from 'buffer';
import bs58 from 'bs58';
import { ComputeBudgetProgram, PublicKey, SystemInstruction, SystemProgram, TransactionInstruction, TransactionMessage, VersionedTransaction, type Keypair } from '@solana/web3.js';
import { ASSOCIATED_TOKEN_PROGRAM_ID, createAssociatedTokenAccountIdempotentInstruction, createTransferCheckedInstruction, decodeTransferCheckedInstruction, getAssociatedTokenAddressSync, unpackAccount } from '@solana/spl-token';
import { AtomicAmountSchema, SOLANA_CYPH, SOLANA_USDC, SolanaAddressSchema, type SolanaToken } from './tokens';
import { verifySolanaSignature } from './account';
import { inspectSolanaAbsence, type SolanaBlockSignatures } from './settlement';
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
type AccountInfo = Awaited<ReturnType<SolanaRpc['getMultipleAccountsInfo']>>[number];
/** An address keeps its token account's address, but the account can be handed to someone else. */
function requireRecipientAccount(token: SolanaToken, { destination, program }: ReturnType<typeof tokenAccounts>, to: PublicKey, info: NonNullable<AccountInfo>): void {
  const account = unpackAccount(destination, info, program);
  if (!account.owner.equals(to) || account.mint.toBase58() !== token.mint) throw new Error(`The ${token.symbol} account of this address belongs to someone else. Ask for another address.`);
  if (!account.isInitialized || account.isFrozen) throw new Error(`The ${token.symbol} account of this address cannot receive payments.`);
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
  const accounts = tokenAccounts(token, from, to), { program, source, destination } = accounts;
  const [sender, recipient, sourceInfo, destinationInfo] = await options.rpc.getMultipleAccountsInfo([from, to, source, destination], 'confirmed');
  requireWallet(recipient);
  if (destinationInfo) requireRecipientAccount(token, accounts, to, destinationInfo);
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

/**
 * What this wallet can send right now, in atomic units. Tokens count only the wallet's own
 * associated account, which is the one a transfer spends from, and only while it is not frozen.
 */
export async function getSolanaSpendable(options: { rpc: Pick<SolanaRpc, 'getMultipleAccountsInfo'>; owner: string }): Promise<Readonly<Record<SolanaTransferAsset, string>>> {
  const owner = new PublicKey(SolanaAddressSchema.parse(options.owner));
  const { usdc, cyph } = { usdc: tokenAccounts(TOKENS.usdc, owner, owner), cyph: tokenAccounts(TOKENS.cyph, owner, owner) };
  const [wallet, usdcInfo, cyphInfo] = await options.rpc.getMultipleAccountsInfo([owner, usdc.source, cyph.source], 'confirmed');
  const held = (token: SolanaToken, { source, program }: ReturnType<typeof tokenAccounts>, info: typeof usdcInfo) => {
    if (!info) return '0';
    const account = unpackAccount(source, info, program);
    if (!account.owner.equals(owner) || account.mint.toBase58() !== token.mint) throw new Error('The token account does not belong to this wallet.');
    return String(account.isFrozen ? 0n : account.amount);
  };
  return Object.freeze({ sol: String(wallet?.lamports ?? 0), usdc: held(TOKENS.usdc, usdc, usdcInfo), cyph: held(TOKENS.cyph, cyph, cyphInfo) });
}

export type SolanaTransferOrder = {
  recipient: string;
  asset: SolanaTransferAsset;
  amountAtomic: string;
  /**
   * Whether the sender agreed to pay for opening the recipient's token account. Without it the
   * transfer fails when that account does not exist, instead of charging for it.
   */
  openRecipientAccount: boolean;
};

function budget(asset: SolanaTransferAsset): TransactionInstruction[] {
  return [
    ComputeBudgetProgram.setComputeUnitLimit({ units: asset === 'sol' ? COMPUTE_UNITS.sol : COMPUTE_UNITS.token }),
    ComputeBudgetProgram.setComputeUnitPrice({ microLamports: COMPUTE_UNIT_PRICE_MICRO_LAMPORTS }),
  ];
}
function compile(from: PublicKey, blockhash: string, instructions: TransactionInstruction[]) {
  return new TransactionMessage({ payerKey: from, recentBlockhash: blockhash, instructions }).compileToV0Message();
}
function transferMessage(sender: string, order: SolanaTransferOrder, blockhash: string) {
  const { from, to } = parties(sender, order.recipient);
  const amount = BigInt(AtomicAmountSchema.parse(order.amountAtomic));
  if (amount <= 0n) throw new Error('Enter an amount to send.');
  const instructions = budget(order.asset);
  if (order.asset === 'sol') instructions.push(SystemProgram.transfer({ fromPubkey: from, toPubkey: to, lamports: amount }));
  else {
    const token = TOKENS[order.asset];
    const { mint, program, source, destination } = tokenAccounts(token, from, to);
    if (order.openRecipientAccount) instructions.push(createAssociatedTokenAccountIdempotentInstruction(from, destination, to, mint, program, ASSOCIATED_TOKEN_PROGRAM_ID));
    instructions.push(createTransferCheckedInstruction(source, mint, destination, from, amount, token.decimals, [], program));
  }
  return compile(from, blockhash, instructions);
}

/**
 * Runs a transfer against current state and throws a readable reason when it would fail. The
 * transaction it shows the node is unsigned, so the node cannot send it.
 */
export async function checkSolanaTransfer(options: SolanaTransferOrder & { rpc: Pick<SolanaRpc, 'getLatestBlockhashAndContext' | 'simulateTransaction' | 'getMultipleAccountsInfo'>; sender: string }): Promise<void> {
  // Opening the account names its owner on-chain. Without that step, only this looks.
  if (options.asset !== 'sol' && !options.openRecipientAccount) {
    const { from, to } = parties(options.sender, options.recipient), token = TOKENS[options.asset], accounts = tokenAccounts(token, from, to);
    const [info] = await options.rpc.getMultipleAccountsInfo([accounts.destination], 'confirmed');
    if (!info) throw new Error('The recipient\'s account was closed. Review this payment again.');
    requireRecipientAccount(token, accounts, to, info);
  }
  const latest = await options.rpc.getLatestBlockhashAndContext('confirmed');
  const transaction = new VersionedTransaction(transferMessage(options.sender, options, latest.value.blockhash));
  const { value } = await options.rpc.simulateTransaction(transaction, { sigVerify: false, commitment: 'confirmed' });
  if (!value.err) return;
  const reason = JSON.stringify(value.err) + (value.logs ?? []).join('\n');
  if (/InsufficientFundsForRent/.test(reason)) throw new Error('A Solana account must keep about 0.0009 SOL or be emptied. Send a little more or less SOL.');
  if (/InsufficientFundsForFee|insufficient lamports|AccountNotFound/.test(reason)) throw new Error('Not enough SOL to pay the network fee.');
  if (/insufficient funds/i.test(reason)) throw new Error('Not enough balance for this amount.');
  if (/frozen/i.test(reason)) throw new Error('This token account is frozen by its issuer.');
  throw new Error('Solana would reject this transfer. Nothing was sent.');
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

/** Signs a transfer. Only the blockhash request reaches the node. */
export async function buildSolanaTransfer(options: SolanaTransferOrder & { rpc: Pick<SolanaRpc, 'getLatestBlockhashAndContext'>; signer: Keypair }): Promise<SignedSolanaTransfer> {
  const sender = options.signer.publicKey.toBase58();
  transferMessage(sender, options, PublicKey.default.toBase58());
  const latest = await options.rpc.getLatestBlockhashAndContext('confirmed');
  const transaction = new VersionedTransaction(transferMessage(sender, options, latest.value.blockhash));
  transaction.sign([options.signer]);
  const signature = transaction.signatures[0];
  if (!signature) throw new Error('The transfer was not signed.');
  return Object.freeze({ transaction: Buffer.from(transaction.serialize()).toString('base64'), signature: bs58.encode(signature), blockhash: latest.value.blockhash, slot: latest.context.slot, lastValidBlockHeight: latest.value.lastValidBlockHeight });
}

/**
 * Accepts only the shape `buildSolanaTransfer` makes: one signed, sender-paid transfer of a
 * supported asset. A server that broadcasts for its users can call this so it does not relay
 * anything else. A token transfer that opens no account names only the token account it pays, not
 * that account's owner, so the wallet that builds it is what checks the owner.
 */
export function readSolanaTransfer(transaction: string): { sender: string; asset: SolanaTransferAsset; amountAtomic: string; signature: string } {
  const refuse = () => new Error('This is not a supported Solana transfer.');
  try {
    const bytes = Buffer.from(transaction, 'base64'), tx = VersionedTransaction.deserialize(bytes), message = tx.message;
    const from = message.staticAccountKeys[0], signed = tx.signatures[0];
    if (bytes.toString('base64') !== transaction || !from || !signed || tx.signatures.length !== 1 || message.addressTableLookups.length) throw refuse();
    const signature = bs58.encode(signed);
    if (!verifySolanaSignature(from.toBase58(), message.serialize(), signature)) throw refuse();
    const instructions = TransactionMessage.decompile(message).instructions, move = instructions.at(-1);
    if (!move) throw refuse();
    let asset: SolanaTransferAsset, amount: bigint, expected: TransactionInstruction[];
    if (move.programId.equals(SystemProgram.programId)) {
      const { toPubkey, lamports } = SystemInstruction.decodeTransfer(move);
      parties(from.toBase58(), toPubkey.toBase58());
      asset = 'sol'; amount = BigInt(lamports);
      expected = [SystemProgram.transfer({ fromPubkey: from, toPubkey, lamports: amount })];
    } else {
      const { keys, data } = decodeTransferCheckedInstruction(move, move.programId), mint = keys.mint.pubkey;
      const found = (['usdc', 'cyph'] as const).find(id => TOKENS[id].mint === mint.toBase58() && TOKENS[id].program === move.programId.toBase58());
      if (!found) throw refuse();
      asset = found; amount = data.amount;
      const token = TOKENS[found], open = instructions.length === 4 ? instructions[2]?.keys[2]?.pubkey : undefined;
      if (open) parties(from.toBase58(), open.toBase58());
      const { source, program } = tokenAccounts(token, from, from), destination = open ? tokenAccounts(token, from, open).destination : keys.destination.pubkey;
      expected = [
        ...(open ? [createAssociatedTokenAccountIdempotentInstruction(from, destination, open, mint, program, ASSOCIATED_TOKEN_PROGRAM_ID)] : []),
        createTransferCheckedInstruction(source, mint, destination, from, amount, token.decimals, [], program),
      ];
    }
    const rebuilt = compile(from, message.recentBlockhash, [...budget(asset), ...expected]);
    if (amount <= 0n || !Buffer.from(rebuilt.serialize()).equals(Buffer.from(message.serialize()))) throw refuse();
    return Object.freeze({ sender: from.toBase58(), asset, amountAtomic: amount.toString(), signature });
  } catch { throw refuse(); }
}

/** A blockhash is good for 150 blocks, so the block after its last valid height is among these. */
const VALIDITY_BLOCKS = 155;
/** `unresolved`: it can no longer land, but the node could not show whether it did. */
export type SolanaTransferOutcome = 'pending' | 'confirmed' | 'failed' | 'expired' | 'unresolved';

/**
 * What became of a transfer that may have been broadcast. `expired` means every finalized block
 * it could have landed in was read and it is in none of them, so its funds can be spent again.
 * A node that cannot show all of them leaves an expired transfer `unresolved`. Reading them takes
 * some 160 requests: pass the same `blocks` again to continue a scan that a rate limit cut short.
 */
export async function getSolanaTransferOutcome(
  rpc: Pick<SolanaRpc, 'getSignatureStatuses' | 'getBlockHeight' | 'isBlockhashValid' | 'getFirstAvailableBlock' | 'getTransaction' | 'getBlocks' | 'getBlock' | 'getBlockSignatures'>,
  transfer: Pick<SignedSolanaTransfer, 'signature' | 'blockhash' | 'slot' | 'lastValidBlockHeight'>,
  blocks?: Map<number, SolanaBlockSignatures>,
): Promise<SolanaTransferOutcome> {
  const status = (await rpc.getSignatureStatuses([transfer.signature], { searchTransactionHistory: true })).value[0];
  if (status?.confirmationStatus === 'confirmed' || status?.confirmationStatus === 'finalized') return status.err ? 'failed' : 'confirmed';
  if (await rpc.getBlockHeight('finalized') <= transfer.lastValidBlockHeight) return 'pending';
  const validity = await rpc.isBlockhashValid(transfer.blockhash, { commitment: 'finalized' });
  if (validity.value !== false || validity.context.slot <= transfer.slot) return 'pending';
  // It can no longer land. From here on a node without history leaves it unresolved, not pending.
  // Status lookups can miss what the transaction history still has.
  const receipt = await rpc.getTransaction(transfer.signature, { commitment: 'finalized', maxSupportedTransactionVersion: 0 }).catch(() => undefined);
  if (receipt === undefined) return 'unresolved';
  if (receipt) return !receipt.meta || receipt.transaction.signatures[0] !== transfer.signature ? 'unresolved' : receipt.meta.err ? 'failed' : 'confirmed';
  const absence = await inspectSolanaAbsence({ rpc, signature: transfer.signature, fromSlot: transfer.slot, expiryBlockHeight: transfer.lastValidBlockHeight, validitySlot: validity.context.slot, maxBlocks: VALIDITY_BLOCKS, blocks });
  return absence ? 'expired' : 'unresolved';
}
