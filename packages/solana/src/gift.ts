/**
 * Non-custodial Solana gift card primitives (CYPH, USDC, SOL).
 *
 * Supports two configurable fee modes (defaulting to gas-sponsored when a
 * sponsor fee payer is provided):
 *
 * - `"sponsored"` (default): A sponsor fee payer covers the transaction fee
 *   and any temporary ATA creation rent. On claim, closing the disposable
 *   gift card's empty ATA returns that rent directly to the sponsor, keeping
 *   claim sponsorship rent-neutral while allowing 0-SOL recipients to claim.
 * - `"self-funded"`: Zero backend dependency. On fund, the sender includes a
 *   SOL claim reserve alongside SPL tokens so the disposable gift card pays
 *   its own claim fee (and recipient ATA creation if needed), then closes its
 *   empty ATA and drains leftover lamports cleanly to 0 (no rent dust).
 */

import { entropyToMnemonic } from '@scure/bip39';
import { wordlist } from '@scure/bip39/wordlists/english.js';
import { Buffer } from 'buffer';
import bs58 from 'bs58';
import {
  ComputeBudgetProgram,
  Keypair,
  PublicKey,
  SystemProgram,
  TransactionInstruction,
  TransactionMessage,
  VersionedTransaction,
} from '@solana/web3.js';
import {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  TOKEN_2022_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
  createAssociatedTokenAccountIdempotentInstruction,
  createCloseAccountInstruction,
  createTransferCheckedInstruction,
  getAssociatedTokenAddressSync,
} from '@solana/spl-token';
import { deriveSolanaAddress, verifySolanaSignature, withSolanaSigner } from './account';
import {
  AtomicAmountSchema,
  SOLANA_CYPH,
  SOLANA_TOKENS,
  SOLANA_USDC,
  SOL_MINT,
  SolanaAddressSchema,
  type SolanaToken,
} from './tokens';
import type { SolanaRpc } from './wallet';

export type SolanaGiftFeeMode = 'sponsored' | 'self-funded';
export type SolanaGiftAsset = 'sol' | 'usdc' | 'cyph';
export type SolanaGiftTxKind = 'fund' | 'claim';

/** Exact 1-signature Solana base transaction fee (lamports). */
export const SOLANA_GIFT_TX_FEE_LAMPORTS = 5_000n;
/** Lamports added by sender when self-funding an SPL gift card (covers 1 ATA + tx fee). */
export const SOLANA_GIFT_CLAIM_RESERVE_LAMPORTS = 2_150_000n;
/** Maximum priority fee lamports a sponsor may pay in a single gift transaction. */
export const MAX_SPONSOR_GIFT_PRIORITY_FEE_LAMPORTS = 50_000n;
const MAX_COMPUTE_UNIT_LIMIT = 400_000;

const SYSTEM_TRANSFER_DISCRIMINATOR = 2;
const SPL_TRANSFER_CHECKED_DISCRIMINATOR = 12;
const SPL_CLOSE_ACCOUNT_DISCRIMINATOR = 9;
const MAX_GIFT_INSTRUCTIONS = 6;

const GIFT_TOKEN_BY_ASSET: Readonly<Record<'usdc' | 'cyph', SolanaToken>> = Object.freeze({
  usdc: SOLANA_USDC,
  cyph: SOLANA_CYPH,
});

export function solanaGiftTokenForAsset(asset: SolanaGiftAsset): SolanaToken | null {
  return asset === 'sol' ? null : GIFT_TOKEN_BY_ASSET[asset];
}

export function resolveSolanaGiftFeeMode(options: {
  feeMode?: SolanaGiftFeeMode;
  sponsor?: string | null;
}): SolanaGiftFeeMode {
  if (options.feeMode === 'self-funded') return 'self-funded';
  if (options.feeMode === 'sponsored') {
    if (!options.sponsor) throw new Error('Sponsored Solana gift mode requires a sponsor fee payer.');
    return 'sponsored';
  }
  return options.sponsor ? 'sponsored' : 'self-funded';
}

export function solanaGiftMnemonicFromEntropy(entropy: Uint8Array): string {
  if (!(entropy instanceof Uint8Array) || ![16, 20, 24, 28, 32].includes(entropy.length)) {
    throw new Error('Gift card entropy must be 16 to 32 bytes.');
  }
  return entropyToMnemonic(entropy, wordlist);
}

export function deriveSolanaGiftAddress(entropy: Uint8Array): string {
  return deriveSolanaAddress(solanaGiftMnemonicFromEntropy(entropy));
}

export async function withSolanaGiftSigner<T>(
  entropy: Uint8Array,
  run: (signer: Keypair) => T | Promise<T>,
): Promise<T> {
  return withSolanaSigner(solanaGiftMnemonicFromEntropy(entropy), run);
}

export interface BuiltSolanaGiftTransaction {
  readonly transaction: string;
  readonly kind: SolanaGiftTxKind;
  readonly feeMode: SolanaGiftFeeMode;
  readonly feePayer: string;
  readonly lastValidBlockHeight: number;
  readonly recentBlockhash: string;
  readonly claimReserveLamports: string;
}

/**
 * Builds and signs (partially if sponsored, fully if self-funded) a transaction
 * funding a disposable Solana gift card address with CYPH, USDC, or SOL.
 */
export async function buildSolanaGiftFundTransaction(options: {
  rpc: Pick<SolanaRpc, 'getLatestBlockhashAndContext'>;
  signer: Keypair;
  giftAddress: string;
  asset: SolanaGiftAsset;
  amountAtomic: bigint | string;
  feeMode?: SolanaGiftFeeMode;
  sponsor?: string | null;
  claimReserveLamports?: bigint;
  tokens?: readonly SolanaToken[];
}): Promise<BuiltSolanaGiftTransaction> {
  const giftPubkey = new PublicKey(SolanaAddressSchema.parse(options.giftAddress));
  const ownerPubkey = options.signer.publicKey;
  if (giftPubkey.equals(ownerPubkey)) throw new Error('Gift destination must differ from sender.');

  const amount = BigInt(AtomicAmountSchema.parse(String(options.amountAtomic)));
  if (amount <= 0n) throw new Error('Enter a valid gift amount.');

  const feeMode = resolveSolanaGiftFeeMode({
    feeMode: options.feeMode,
    sponsor: options.sponsor,
  });
  const feePayerPubkey =
    feeMode === 'sponsored'
      ? new PublicKey(SolanaAddressSchema.parse(options.sponsor!))
      : ownerPubkey;
  if (feeMode === 'sponsored' && (feePayerPubkey.equals(ownerPubkey) || feePayerPubkey.equals(giftPubkey))) {
    throw new Error('Sponsor fee payer must be distinct from sender and gift address.');
  }

  const instructions: TransactionInstruction[] = [];
  let claimReserve = 0n;

  if (options.asset === 'sol') {
    const reserve = feeMode === 'self-funded' ? SOLANA_GIFT_TX_FEE_LAMPORTS : 0n;
    const totalLamports = amount + reserve;
    if (totalLamports > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new Error('Gift SOL amount exceeds safe integer bounds.');
    }
    claimReserve = reserve;
    instructions.push(
      SystemProgram.transfer({
        fromPubkey: ownerPubkey,
        toPubkey: giftPubkey,
        lamports: totalLamports,
      }),
    );
  } else {
    const token =
      options.tokens?.find((t) => t.symbol.toLowerCase() === options.asset) ??
      GIFT_TOKEN_BY_ASSET[options.asset];
    const mint = new PublicKey(token.mint);
    const programId = new PublicKey(token.program);
    const senderAta = getAssociatedTokenAddressSync(mint, ownerPubkey, false, programId, ASSOCIATED_TOKEN_PROGRAM_ID);
    const giftAta = getAssociatedTokenAddressSync(mint, giftPubkey, false, programId, ASSOCIATED_TOKEN_PROGRAM_ID);

    instructions.push(
      createAssociatedTokenAccountIdempotentInstruction(
        feePayerPubkey,
        giftAta,
        giftPubkey,
        mint,
        programId,
        ASSOCIATED_TOKEN_PROGRAM_ID,
      ),
      createTransferCheckedInstruction(
        senderAta,
        mint,
        giftAta,
        ownerPubkey,
        amount,
        token.decimals,
        [],
        programId,
      ),
    );

    if (feeMode === 'self-funded') {
      claimReserve = options.claimReserveLamports ?? SOLANA_GIFT_CLAIM_RESERVE_LAMPORTS;
      if (claimReserve > 0n) {
        instructions.push(
          SystemProgram.transfer({
            fromPubkey: ownerPubkey,
            toPubkey: giftPubkey,
            lamports: claimReserve,
          }),
        );
      }
    }
  }

  const latest = await options.rpc.getLatestBlockhashAndContext('confirmed');
  const message = new TransactionMessage({
    payerKey: feePayerPubkey,
    recentBlockhash: latest.value.blockhash,
    instructions,
  }).compileToV0Message();

  const tx = new VersionedTransaction(message);
  tx.sign([options.signer]);

  return Object.freeze({
    transaction: Buffer.from(tx.serialize()).toString('base64'),
    kind: 'fund',
    feeMode,
    feePayer: feePayerPubkey.toBase58(),
    lastValidBlockHeight: latest.value.lastValidBlockHeight,
    recentBlockhash: latest.value.blockhash,
    claimReserveLamports: claimReserve.toString(),
  });
}

/**
 * Builds and signs (partially if sponsored, fully if self-funded) a transaction
 * sweeping 100% of a disposable Solana gift card into `destination`.
 *
 * - For native SOL self-funded claims, sweeps `balance - 5_000` (exact 1-sig fee)
 *   so the disposable account drains cleanly to 0 lamports without `InsufficientFundsForRent`.
 * - For SPL tokens (`CYPH`, `USDC`), closes the disposable gift card's empty ATA
 *   in the same atomic transaction — returning ATA rent to the sponsor (when
 *   sponsored) or to the recipient (when self-funded). If a self-funded SPL card
 *   is claimed in sponsored mode, any leftover SOL reserve is also swept to `destination`.
 */
export async function buildSolanaGiftClaimTransaction(options: {
  rpc: Pick<SolanaRpc, 'getLatestBlockhashAndContext' | 'getBalance'> &
    Partial<Pick<SolanaRpc, 'getMultipleAccountsInfo' | 'getMinimumBalanceForRentExemption'>>;
  giftSigner: Keypair;
  destination: string;
  asset: SolanaGiftAsset;
  amountAtomic: bigint | string;
  feeMode?: SolanaGiftFeeMode;
  sponsor?: string | null;
  tokens?: readonly SolanaToken[];
}): Promise<BuiltSolanaGiftTransaction> {
  const destinationPubkey = new PublicKey(SolanaAddressSchema.parse(options.destination));
  const giftPubkey = options.giftSigner.publicKey;
  if (destinationPubkey.equals(giftPubkey)) {
    throw new Error('Claim destination must differ from the gift card address.');
  }

  const amount = BigInt(AtomicAmountSchema.parse(String(options.amountAtomic)));
  if (amount <= 0n) throw new Error('This gift card has no spendable balance.');

  const feeMode = resolveSolanaGiftFeeMode({
    feeMode: options.feeMode,
    sponsor: options.sponsor,
  });
  const feePayerPubkey =
    feeMode === 'sponsored'
      ? new PublicKey(SolanaAddressSchema.parse(options.sponsor!))
      : giftPubkey;
  if (
    feeMode === 'sponsored' &&
    (feePayerPubkey.equals(giftPubkey) || feePayerPubkey.equals(destinationPubkey))
  ) {
    throw new Error('Sponsor fee payer must be distinct from gift and destination.');
  }

  const instructions: TransactionInstruction[] = [];
  const giftBalance = BigInt(await options.rpc.getBalance(giftPubkey, 'confirmed'));

  if (options.asset === 'sol') {
    const sweepLamports =
      feeMode === 'sponsored'
        ? giftBalance
        : giftBalance > SOLANA_GIFT_TX_FEE_LAMPORTS
          ? giftBalance - SOLANA_GIFT_TX_FEE_LAMPORTS
          : 0n;
    if (sweepLamports <= 0n) {
      throw new Error('This gift card does not have enough SOL to cover its claim fee.');
    }
    instructions.push(
      SystemProgram.transfer({
        fromPubkey: giftPubkey,
        toPubkey: destinationPubkey,
        lamports: sweepLamports,
      }),
    );
  } else {
    const token =
      options.tokens?.find((t) => t.symbol.toLowerCase() === options.asset) ??
      GIFT_TOKEN_BY_ASSET[options.asset];
    const mint = new PublicKey(token.mint);
    const programId = new PublicKey(token.program);
    const giftAta = getAssociatedTokenAddressSync(mint, giftPubkey, false, programId, ASSOCIATED_TOKEN_PROGRAM_ID);
    const destAta = getAssociatedTokenAddressSync(mint, destinationPubkey, false, programId, ASSOCIATED_TOKEN_PROGRAM_ID);
    const rentDestination = feeMode === 'sponsored' ? feePayerPubkey : destinationPubkey;

    instructions.push(
      createAssociatedTokenAccountIdempotentInstruction(
        feePayerPubkey,
        destAta,
        destinationPubkey,
        mint,
        programId,
        ASSOCIATED_TOKEN_PROGRAM_ID,
      ),
      createTransferCheckedInstruction(
        giftAta,
        mint,
        destAta,
        giftPubkey,
        amount,
        token.decimals,
        [],
        programId,
      ),
      createCloseAccountInstruction(giftAta, rentDestination, giftPubkey, [], programId),
    );

    if (feeMode === 'sponsored') {
      // If the card was originally self-funded, sweep any leftover SOL reserve to recipient too.
      if (giftBalance > 0n) {
        instructions.push(
          SystemProgram.transfer({
            fromPubkey: giftPubkey,
            toPubkey: destinationPubkey,
            lamports: giftBalance,
          }),
        );
      }
    } else {
      // Self-funded SPL claim: check if destAta already exists so we drain giftPubkey to 0 lamports cleanly.
      let destAtaRent = 0n;
      if (options.rpc.getMultipleAccountsInfo) {
        const infos = await options.rpc.getMultipleAccountsInfo([destAta], 'confirmed');
        if (!infos[0]) {
          const ataSpace = token.program === TOKEN_2022_PROGRAM_ID.toBase58() ? 170 : 165;
          destAtaRent = options.rpc.getMinimumBalanceForRentExemption
            ? BigInt(await options.rpc.getMinimumBalanceForRentExemption(ataSpace, 'confirmed'))
            : SOLANA_GIFT_CLAIM_RESERVE_LAMPORTS - SOLANA_GIFT_TX_FEE_LAMPORTS;
        }
      } else {
        destAtaRent = SOLANA_GIFT_CLAIM_RESERVE_LAMPORTS - SOLANA_GIFT_TX_FEE_LAMPORTS;
      }
      const requiredLamports = destAtaRent + SOLANA_GIFT_TX_FEE_LAMPORTS;
      if (giftBalance < requiredLamports) {
        throw new Error('This gift card does not have enough SOL reserve to self-fund its claim.');
      }
      const leftover = giftBalance - requiredLamports;
      if (leftover > 0n) {
        instructions.push(
          SystemProgram.transfer({
            fromPubkey: giftPubkey,
            toPubkey: destinationPubkey,
            lamports: leftover,
          }),
        );
      }
    }
  }

  const latest = await options.rpc.getLatestBlockhashAndContext('confirmed');
  const message = new TransactionMessage({
    payerKey: feePayerPubkey,
    recentBlockhash: latest.value.blockhash,
    instructions,
  }).compileToV0Message();

  const tx = new VersionedTransaction(message);
  tx.sign([options.giftSigner]);

  return Object.freeze({
    transaction: Buffer.from(tx.serialize()).toString('base64'),
    kind: 'claim',
    feeMode,
    feePayer: feePayerPubkey.toBase58(),
    lastValidBlockHeight: latest.value.lastValidBlockHeight,
    recentBlockhash: latest.value.blockhash,
    claimReserveLamports: '0',
  });
}

export interface ValidatedSolanaGiftTransaction {
  readonly transaction: VersionedTransaction;
  readonly kind: SolanaGiftTxKind;
  readonly feePayer: string;
  readonly authority: string;
  readonly signature: string;
  /** The gift authority's signature: identifies this exact message across resubmissions. */
  readonly authoritySignature: string;
  readonly maxPriorityFeeLamports: bigint;
  readonly createsAta: boolean;
}

/**
 * Strictly validates a base64 VersionedTransaction against exact `fund` or
 * `claim` gift templates before a sponsor co-signs it:
 *
 * - C1 defense: decodes ComputeBudget instructions, rejects duplicates,
 *   requires explicit unit limit whenever price is set, and enforces
 *   `units * microLamports / 1_000_000 <= MAX_SPONSOR_GIFT_PRIORITY_FEE_LAMPORTS`.
 * - C2 defense:
 *   - No address lookup tables.
 *   - `fund` forbids `CloseAccount` completely.
 *   - `ATA.create` (at most 1) MUST match `TransferChecked.destination`, and its
 *     owner MUST differ from `authority` and `sponsor`.
 *   - `claim` for SPL tokens REQUIRES `CloseAccount` closing the exact
 *     `TransferChecked.source` ATA and sending 100% of its rent to `sponsor`.
 *   - `SystemProgram.transfer` MUST be funded by `authority`, never `sponsor`,
 *     and never be a self-transfer (`from !== to`).
 */
export function validateSolanaGiftTransaction(
  encodedTransaction: string,
  options: {
    expectedSponsor: string;
    kind: SolanaGiftTxKind;
    allowedTokens?: readonly SolanaToken[];
    maxPriorityFeeLamports?: bigint;
    requireAuthoritySignature?: boolean;
    requireSponsorSignature?: boolean;
  },
): ValidatedSolanaGiftTransaction {
  const bytes = Buffer.from(encodedTransaction, 'base64');
  if (bytes.length === 0 || bytes.length > 2048 || bytes.toString('base64') !== encodedTransaction) {
    throw new Error('Invalid Solana gift transaction encoding.');
  }
  const tx = VersionedTransaction.deserialize(bytes);
  const message = tx.message;
  if (message.addressTableLookups.length > 0) {
    throw new Error('Gift transactions cannot use address lookup tables.');
  }

  const keys = message.staticAccountKeys;
  const header = message.header;
  const sponsorPubkey = new PublicKey(SolanaAddressSchema.parse(options.expectedSponsor));
  if (keys.length === 0 || !keys[0]!.equals(sponsorPubkey)) {
    throw new Error('Transaction fee payer does not match the configured sponsor.');
  }
  if (header.numRequiredSignatures !== 2) {
    throw new Error('Sponsored gift transactions must require exactly sponsor + authority signatures.');
  }
  const authorityPubkey = keys[1]!;
  if (authorityPubkey.equals(sponsorPubkey)) {
    throw new Error('Authority signer cannot equal the sponsor.');
  }

  const serializedMessage = message.serialize();
  if (options.requireAuthoritySignature !== false) {
    const authSig = tx.signatures[1];
    if (
      !authSig ||
      authSig.every((b) => b === 0) ||
      !verifySolanaSignature(authorityPubkey.toBase58(), serializedMessage, authSig)
    ) {
      throw new Error('Gift authority signature is missing or invalid.');
    }
  }
  if (options.requireSponsorSignature) {
    const sponsorSig = tx.signatures[0];
    if (
      !sponsorSig ||
      sponsorSig.every((b) => b === 0) ||
      !verifySolanaSignature(sponsorPubkey.toBase58(), serializedMessage, sponsorSig)
    ) {
      throw new Error('Sponsor signature is missing or invalid.');
    }
  }

  const allowedTokens = options.allowedTokens ?? SOLANA_TOKENS;
  const allowedMints = new Map(allowedTokens.map((t) => [t.mint, t]));
  const instructions = message.compiledInstructions;
  if (instructions.length === 0 || instructions.length > MAX_GIFT_INSTRUCTIONS) {
    throw new Error('Unexpected number of instructions in gift transaction.');
  }

  let computeUnitLimit: number | null = null;
  let computeUnitPriceMicroLamports: bigint | null = null;
  let ataCreate: { ata: PublicKey; owner: PublicKey; mint: PublicKey; token: SolanaToken } | null = null;
  let splTransfer: {
    source: PublicKey;
    destination: PublicKey;
    mint: PublicKey;
    token: SolanaToken;
  } | null = null;
  let splClose: { account: PublicKey; destination: PublicKey; programId: PublicKey } | null = null;
  let solTransfer: { from: PublicKey; to: PublicKey; lamports: bigint } | null = null;

  for (const ix of instructions) {
    const programId = keys[ix.programIdIndex];
    if (!programId) throw new Error('Missing instruction program ID.');

    if (programId.equals(ComputeBudgetProgram.programId)) {
      const view = new DataView(ix.data.buffer, ix.data.byteOffset, ix.data.byteLength);
      if (ix.data.length === 5 && ix.data[0] === 2) {
        if (computeUnitLimit !== null) throw new Error('Duplicate SetComputeUnitLimit instruction.');
        const limit = view.getUint32(1, true);
        if (limit === 0 || limit > MAX_COMPUTE_UNIT_LIMIT) {
          throw new Error('Compute unit limit exceeds allowed gift transaction bound.');
        }
        computeUnitLimit = limit;
        continue;
      }
      if (ix.data.length === 9 && ix.data[0] === 3) {
        if (computeUnitPriceMicroLamports !== null) {
          throw new Error('Duplicate SetComputeUnitPrice instruction.');
        }
        computeUnitPriceMicroLamports = view.getBigUint64(1, true);
        continue;
      }
      throw new Error('Unsupported ComputeBudget instruction.');
    }

    if (programId.equals(SystemProgram.programId)) {
      if (solTransfer !== null) throw new Error('At most one SOL transfer is allowed per gift tx.');
      if (ix.data.length !== 12 || ix.accountKeyIndexes.length !== 2) {
        throw new Error('Unsupported SystemProgram instruction in gift transaction.');
      }
      const view = new DataView(ix.data.buffer, ix.data.byteOffset, ix.data.byteLength);
      if (view.getUint32(0, true) !== SYSTEM_TRANSFER_DISCRIMINATOR) {
        throw new Error('Only SystemProgram.transfer is allowed in gift transactions.');
      }
      const fromKey = keys[ix.accountKeyIndexes[0]!];
      const toKey = keys[ix.accountKeyIndexes[1]!];
      if (!fromKey || !toKey || fromKey.equals(sponsorPubkey) || !fromKey.equals(authorityPubkey)) {
        throw new Error('System transfer must be funded by the authority, never the sponsor.');
      }
      if (toKey.equals(fromKey) || toKey.equals(sponsorPubkey)) {
        throw new Error('System transfer destination must differ from authority and sponsor.');
      }
      const lamports = view.getBigUint64(4, true);
      if (lamports <= 0n) throw new Error('System transfer amount must be positive.');
      solTransfer = { from: fromKey, to: toKey, lamports };
      continue;
    }

    if (programId.equals(ASSOCIATED_TOKEN_PROGRAM_ID)) {
      if (ataCreate !== null) throw new Error('At most one ATA creation is allowed per gift transaction.');
      if (ix.data.length > 1 || (ix.data.length === 1 && ix.data[0] !== 1)) {
        throw new Error('Unsupported AssociatedTokenProgram instruction.');
      }
      if (ix.accountKeyIndexes.length !== 6) {
        throw new Error('Unexpected account count on AssociatedTokenProgram instruction.');
      }
      const payerKey = keys[ix.accountKeyIndexes[0]!];
      const ataKey = keys[ix.accountKeyIndexes[1]!];
      const ownerKey = keys[ix.accountKeyIndexes[2]!];
      const mintKey = keys[ix.accountKeyIndexes[3]!];
      const systemKey = keys[ix.accountKeyIndexes[4]!];
      const tokenProgramKey = keys[ix.accountKeyIndexes[5]!];
      const token = mintKey ? allowedMints.get(mintKey.toBase58()) : undefined;
      if (
        !token ||
        !payerKey ||
        !ataKey ||
        !ownerKey ||
        !mintKey ||
        !systemKey ||
        !tokenProgramKey ||
        !systemKey.equals(SystemProgram.programId)
      ) {
        throw new Error('Associated token creation is only allowed for supported gift tokens.');
      }
      if (!payerKey.equals(sponsorPubkey)) {
        throw new Error('ATA creation payer must be the sponsor.');
      }
      if (ownerKey.equals(authorityPubkey) || ownerKey.equals(sponsorPubkey)) {
        throw new Error('ATA owner must be the distinct recipient, not the signer or sponsor.');
      }
      if (tokenProgramKey.toBase58() !== token.program) {
        throw new Error('Token program mismatch on ATA creation.');
      }
      const expectedAta = getAssociatedTokenAddressSync(
        mintKey,
        ownerKey,
        false,
        tokenProgramKey,
        ASSOCIATED_TOKEN_PROGRAM_ID,
      );
      if (!ataKey.equals(expectedAta)) {
        throw new Error('ATA address does not match owner and mint.');
      }
      ataCreate = { ata: ataKey, owner: ownerKey, mint: mintKey, token };
      continue;
    }

    if (programId.equals(TOKEN_PROGRAM_ID) || programId.equals(TOKEN_2022_PROGRAM_ID)) {
      if (ix.data.length === 0) throw new Error('Empty token instruction.');
      const disc = ix.data[0];
      if (disc === SPL_TRANSFER_CHECKED_DISCRIMINATOR) {
        if (splTransfer !== null) throw new Error('At most one SPL transfer is allowed per gift tx.');
        if (ix.data.length !== 10 || ix.accountKeyIndexes.length !== 4) {
          throw new Error('Invalid SPL TransferChecked instruction.');
        }
        const sourceKey = keys[ix.accountKeyIndexes[0]!];
        const mintKey = keys[ix.accountKeyIndexes[1]!];
        const destKey = keys[ix.accountKeyIndexes[2]!];
        const ownerKey = keys[ix.accountKeyIndexes[3]!];
        const token = mintKey ? allowedMints.get(mintKey.toBase58()) : undefined;
        if (!token || !sourceKey || !mintKey || !destKey || token.program !== programId.toBase58()) {
          throw new Error('Unsupported token mint or program in gift transfer.');
        }
        if (sourceKey.equals(destKey)) {
          throw new Error('Token transfer source and destination must differ.');
        }
        if (!ownerKey || ownerKey.equals(sponsorPubkey) || !ownerKey.equals(authorityPubkey)) {
          throw new Error('Token transfer owner must be the authority, never the sponsor.');
        }
        const view = new DataView(ix.data.buffer, ix.data.byteOffset, ix.data.byteLength);
        const amount = view.getBigUint64(1, true);
        const decimals = ix.data[9];
        if (amount <= 0n || decimals !== token.decimals) {
          throw new Error('Invalid token transfer amount or decimals.');
        }
        splTransfer = { source: sourceKey, destination: destKey, mint: mintKey, token };
        continue;
      }
      if (disc === SPL_CLOSE_ACCOUNT_DISCRIMINATOR) {
        if (splClose !== null) throw new Error('At most one CloseAccount is allowed per gift tx.');
        if (ix.data.length !== 1 || ix.accountKeyIndexes.length !== 3) {
          throw new Error('Invalid SPL CloseAccount instruction.');
        }
        const accountKey = keys[ix.accountKeyIndexes[0]!];
        const destKey = keys[ix.accountKeyIndexes[1]!];
        const ownerKey = keys[ix.accountKeyIndexes[2]!];
        if (!accountKey || !destKey || !ownerKey || ownerKey.equals(sponsorPubkey) || !ownerKey.equals(authorityPubkey)) {
          throw new Error('CloseAccount must be authorized by the gift owner, never the sponsor.');
        }
        splClose = { account: accountKey, destination: destKey, programId };
        continue;
      }
      throw new Error('Unsupported SPL token instruction in gift transaction.');
    }

    throw new Error(`Unsupported program in Solana gift transaction: ${programId.toBase58()}`);
  }

  // C1: Enforce priority fee ceiling strictly.
  const maxPriority = options.maxPriorityFeeLamports ?? MAX_SPONSOR_GIFT_PRIORITY_FEE_LAMPORTS;
  let priorityFeeLamports = 0n;
  if (computeUnitPriceMicroLamports !== null) {
    if (computeUnitLimit === null) {
      throw new Error('SetComputeUnitPrice requires an explicit SetComputeUnitLimit.');
    }
    priorityFeeLamports = (BigInt(computeUnitLimit) * computeUnitPriceMicroLamports + 999_999n) / 1_000_000n;
    if (priorityFeeLamports > maxPriority) {
      throw new Error('Priority fee exceeds maximum sponsored gift fee.');
    }
  }

  // C2: Enforce exact fund vs claim templates.
  if (!splTransfer && !solTransfer) {
    throw new Error('Gift transaction must transfer SOL or a supported SPL token.');
  }

  // Token transfers must spend the authority's own associated token account. Without this,
  // a sponsored transaction could move tokens out of any account the signer controls.
  if (splTransfer) {
    const canonicalSource = getAssociatedTokenAddressSync(
      splTransfer.mint,
      authorityPubkey,
      false,
      new PublicKey(splTransfer.token.program),
      ASSOCIATED_TOKEN_PROGRAM_ID,
    );
    if (!splTransfer.source.equals(canonicalSource)) {
      throw new Error("Token transfer must spend the signer's associated token account.");
    }
    // The builders always include the idempotent ATA instruction. Requiring it binds the
    // transfer destination to a named owner instead of an arbitrary token account.
    if (!ataCreate) {
      throw new Error('Sponsored token gift transactions must name the destination owner.');
    }
  }

  if (options.kind === 'fund') {
    if (splClose !== null) {
      throw new Error('CloseAccount is not permitted in sponsored gift funding transactions.');
    }
    if (splTransfer) {
      if (solTransfer !== null) {
        throw new Error('Sponsored SPL funding cannot bundle an extra SOL transfer.');
      }
      if (ataCreate) {
        if (!ataCreate.ata.equals(splTransfer.destination) || !ataCreate.mint.equals(splTransfer.mint)) {
          throw new Error('ATA creation must match the funded gift token destination.');
        }
      }
    } else if (ataCreate !== null) {
      throw new Error('Native SOL gift funding cannot create a token account.');
    }
  } else {
    // kind === 'claim'
    if (splTransfer) {
      if (!splClose) {
        throw new Error('Sponsored SPL claim must close the empty gift ATA back to the sponsor.');
      }
      if (!splClose.account.equals(splTransfer.source)) {
        throw new Error('CloseAccount must close the exact gift ATA being swept.');
      }
      if (!splClose.destination.equals(sponsorPubkey)) {
        throw new Error('CloseAccount rent must return to the sponsor fee payer.');
      }
      if (splClose.programId.toBase58() !== splTransfer.token.program) {
        throw new Error('CloseAccount token program mismatch.');
      }
      if (ataCreate) {
        if (!ataCreate.ata.equals(splTransfer.destination) || !ataCreate.mint.equals(splTransfer.mint)) {
          throw new Error('ATA creation must match the claim destination.');
        }
        if (solTransfer && !solTransfer.to.equals(ataCreate.owner)) {
          throw new Error('Leftover SOL sweep must go to the same recipient as the token claim.');
        }
      }
    } else {
      if (ataCreate !== null || splClose !== null) {
        throw new Error('Native SOL gift claim cannot create or close token accounts.');
      }
    }
  }

  return {
    transaction: tx,
    kind: options.kind,
    feePayer: sponsorPubkey.toBase58(),
    authority: authorityPubkey.toBase58(),
    signature: bs58.encode(tx.signatures[0]!),
    // Stable for a given message whether or not the sponsor has signed yet, so a
    // resubmission of the same transaction can be recognized and charged once.
    authoritySignature: bs58.encode(tx.signatures[1]!),
    maxPriorityFeeLamports: priorityFeeLamports,
    createsAta: ataCreate !== null,
  };
}

/** Validates and co-signs a partially signed Solana gift transaction as sponsor. */
export function coSignSolanaGiftTransaction(
  encodedTransaction: string,
  sponsor: Keypair,
  options: {
    kind: SolanaGiftTxKind;
    allowedTokens?: readonly SolanaToken[];
    maxPriorityFeeLamports?: bigint;
  },
): {
  transaction: string;
  signature: string;
  authority: string;
  authoritySignature: string;
  createsAta: boolean;
} {
  const validated = validateSolanaGiftTransaction(encodedTransaction, {
    expectedSponsor: sponsor.publicKey.toBase58(),
    kind: options.kind,
    allowedTokens: options.allowedTokens,
    maxPriorityFeeLamports: options.maxPriorityFeeLamports,
    requireAuthoritySignature: true,
    requireSponsorSignature: false,
  });
  validated.transaction.sign([sponsor]);
  const signedBase64 = Buffer.from(validated.transaction.serialize()).toString('base64');
  const verified = validateSolanaGiftTransaction(signedBase64, {
    expectedSponsor: sponsor.publicKey.toBase58(),
    kind: options.kind,
    allowedTokens: options.allowedTokens,
    maxPriorityFeeLamports: options.maxPriorityFeeLamports,
    requireAuthoritySignature: true,
    requireSponsorSignature: true,
  });
  return {
    transaction: signedBase64,
    signature: verified.signature,
    authority: verified.authority,
    authoritySignature: verified.authoritySignature,
    createsAta: verified.createsAta,
  };
}

export { SOL_MINT };
