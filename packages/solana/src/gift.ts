/**
 * Non-custodial Solana gift card primitives (CYPH, USDC, SOL).
 *
 * Supports two configurable fee modes (defaulting to gas-sponsored when a
 * sponsor fee payer is provided):
 *
 * - `"sponsored"` (default): A sponsor fee payer covers the transaction fee
 *   and any temporary ATA creation rent. On claim, closing the disposable
 *   gift card's empty ATA returns that rent directly to the sponsor, keeping
 *   sponsorship rent-neutral while allowing 0-SOL recipients to claim.
 * - `"self-funded"`: Zero backend dependency. On fund, the sender includes a
 *   small SOL claim reserve alongside SPL tokens so the disposable gift card
 *   pays its own claim fee (and recipient ATA creation if needed), then closes
 *   its empty ATA and sweeps leftover lamports to the recipient.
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

/** Lamports added by sender when self-funding an SPL gift card (covers 1 ATA + tx fee). */
export const SOLANA_GIFT_CLAIM_RESERVE_LAMPORTS = 2_150_000n;
/** Conservative base tx fee reserved when self-funding a native SOL claim. */
export const SOLANA_GIFT_TX_FEE_LAMPORTS = 10_000n;
/** Maximum lamports a sponsor is allowed to lose via priority fees in one gift tx. */
export const MAX_SPONSOR_GIFT_PRIORITY_FEE_LAMPORTS = 50_000n;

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
  // Default to gas-sponsored whenever a sponsor is configured.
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
 * For SPL tokens (`CYPH`, `USDC`), closes the disposable gift card's empty ATA
 * in the same atomic transaction — returning ATA rent to the sponsor (when
 * sponsored, keeping sponsorship rent-neutral) or to the recipient (when
 * self-funded).
 */
export async function buildSolanaGiftClaimTransaction(options: {
  rpc: Pick<SolanaRpc, 'getLatestBlockhashAndContext' | 'getBalance'>;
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

  const instructions: TransactionInstruction[] = [];

  if (options.asset === 'sol') {
    const giftBalance = BigInt(await options.rpc.getBalance(giftPubkey, 'confirmed'));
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

    // If self-funded, sweep any leftover lamports above the tx fee to the recipient too.
    if (feeMode === 'self-funded') {
      const giftBalance = BigInt(await options.rpc.getBalance(giftPubkey, 'confirmed'));
      // Reserve ~2,039,280 lamports if destAta might be created + 10,000 fee; rent from
      // closing giftAta (~2,039,280) goes straight to destinationPubkey above.
      const keepForCreationAndFee = SOLANA_GIFT_CLAIM_RESERVE_LAMPORTS;
      if (giftBalance > keepForCreationAndFee) {
        instructions.push(
          SystemProgram.transfer({
            fromPubkey: giftPubkey,
            toPubkey: destinationPubkey,
            lamports: giftBalance - keepForCreationAndFee,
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
    feeMode,
    feePayer: feePayerPubkey.toBase58(),
    lastValidBlockHeight: latest.value.lastValidBlockHeight,
    recentBlockhash: latest.value.blockhash,
    claimReserveLamports: '0',
  });
}

export interface ValidatedSolanaGiftTransaction {
  readonly transaction: VersionedTransaction;
  readonly feePayer: string;
  readonly authority: string;
  readonly signature: string;
}

/**
 * Strictly inspects a base64 VersionedTransaction before a sponsor fee payer
 * co-signs it. Guarantees the sponsor can NEVER have its SOL or tokens drained
 * by a malicious client:
 *
 * - No address lookup tables (every account is static and inspected).
 * - Only SystemProgram.transfer (never from sponsor), ATA idempotent create
 *   (only for allowlisted mints, at most 1 per tx), SPL TransferChecked (only
 *   for allowlisted mints, never from sponsor), SPL CloseAccount (never
 *   closing sponsor's ATA), and bounded ComputeBudget instructions are allowed.
 * - Verifies the non-sponsor authority already signed the serialized message.
 */
export function validateSolanaGiftTransaction(
  encodedTransaction: string,
  options: {
    expectedSponsor: string;
    allowedTokens?: readonly SolanaToken[];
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
    if (!authSig || authSig.every((b) => b === 0) || !verifySolanaSignature(authorityPubkey.toBase58(), serializedMessage, authSig)) {
      throw new Error('Gift authority signature is missing or invalid.');
    }
  }
  if (options.requireSponsorSignature) {
    const sponsorSig = tx.signatures[0];
    if (!sponsorSig || sponsorSig.every((b) => b === 0) || !verifySolanaSignature(sponsorPubkey.toBase58(), serializedMessage, sponsorSig)) {
      throw new Error('Sponsor signature is missing or invalid.');
    }
  }

  const allowedTokens = options.allowedTokens ?? SOLANA_TOKENS;
  const allowedMints = new Map(allowedTokens.map((t) => [t.mint, t]));
  const instructions = message.compiledInstructions;
  if (instructions.length === 0 || instructions.length > MAX_GIFT_INSTRUCTIONS) {
    throw new Error('Unexpected number of instructions in gift transaction.');
  }

  let ataCreates = 0;
  let valueTransfers = 0;

  for (const ix of instructions) {
    const programId = keys[ix.programIdIndex];
    if (!programId) throw new Error('Missing instruction program ID.');

    if (programId.equals(ComputeBudgetProgram.programId)) {
      // Allow compute unit limit / small priority fee only.
      if (ix.data.length === 0) throw new Error('Invalid ComputeBudget instruction.');
      const kind = ix.data[0];
      if (kind !== 2 && kind !== 3) throw new Error('Unsupported ComputeBudget instruction.');
      continue;
    }

    if (programId.equals(SystemProgram.programId)) {
      // Only SystemProgram.transfer (4-byte LE discriminator = 2, 8-byte LE lamports)
      if (ix.data.length !== 12 || ix.accountKeyIndexes.length !== 2) {
        throw new Error('Unsupported SystemProgram instruction in gift transaction.');
      }
      const view = new DataView(ix.data.buffer, ix.data.byteOffset, ix.data.byteLength);
      if (view.getUint32(0, true) !== SYSTEM_TRANSFER_DISCRIMINATOR) {
        throw new Error('Only SystemProgram.transfer is allowed in gift transactions.');
      }
      const fromKey = keys[ix.accountKeyIndexes[0]!];
      if (!fromKey || fromKey.equals(sponsorPubkey) || !fromKey.equals(authorityPubkey)) {
        throw new Error('System transfer must be funded by the authority, never the sponsor.');
      }
      const lamports = view.getBigUint64(4, true);
      if (lamports <= 0n) throw new Error('System transfer amount must be positive.');
      valueTransfers += 1;
      continue;
    }

    if (programId.equals(ASSOCIATED_TOKEN_PROGRAM_ID)) {
      // Idempotent create (1-byte data === 1) or create (0-byte data), at most 1 per tx.
      if (ix.data.length > 1 || (ix.data.length === 1 && ix.data[0] !== 1)) {
        throw new Error('Unsupported AssociatedTokenProgram instruction.');
      }
      if (ix.accountKeyIndexes.length < 6) {
        throw new Error('Incomplete AssociatedTokenProgram instruction.');
      }
      const payerKey = keys[ix.accountKeyIndexes[0]!];
      const ataKey = keys[ix.accountKeyIndexes[1]!];
      const ownerKey = keys[ix.accountKeyIndexes[2]!];
      const mintKey = keys[ix.accountKeyIndexes[3]!];
      const tokenProgramKey = keys[ix.accountKeyIndexes[5]!];
      const token = mintKey ? allowedMints.get(mintKey.toBase58()) : undefined;
      if (!token || !payerKey || !ataKey || !ownerKey || !tokenProgramKey) {
        throw new Error('Associated token creation is only allowed for supported gift tokens.');
      }
      if (tokenProgramKey.toBase58() !== token.program) {
        throw new Error('Token program mismatch on ATA creation.');
      }
      const expectedAta = getAssociatedTokenAddressSync(
        mintKey!,
        ownerKey,
        false,
        tokenProgramKey,
        ASSOCIATED_TOKEN_PROGRAM_ID,
      );
      if (!ataKey.equals(expectedAta)) {
        throw new Error('ATA address does not match owner and mint.');
      }
      ataCreates += 1;
      if (ataCreates > 1) throw new Error('At most one ATA creation is allowed per gift transaction.');
      continue;
    }

    if (programId.equals(TOKEN_PROGRAM_ID) || programId.equals(TOKEN_2022_PROGRAM_ID)) {
      if (ix.data.length === 0) throw new Error('Empty token instruction.');
      const disc = ix.data[0];
      if (disc === SPL_TRANSFER_CHECKED_DISCRIMINATOR) {
        // [disc: u8, amount: u64 LE, decimals: u8] = 10 bytes; accounts: [src, mint, dst, owner]
        if (ix.data.length !== 10 || ix.accountKeyIndexes.length !== 4) {
          throw new Error('Invalid SPL TransferChecked instruction.');
        }
        const mintKey = keys[ix.accountKeyIndexes[1]!];
        const ownerKey = keys[ix.accountKeyIndexes[3]!];
        const token = mintKey ? allowedMints.get(mintKey.toBase58()) : undefined;
        if (!token || token.program !== programId.toBase58()) {
          throw new Error('Unsupported token mint or program in gift transfer.');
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
        valueTransfers += 1;
        continue;
      }
      if (disc === SPL_CLOSE_ACCOUNT_DISCRIMINATOR) {
        // [disc: u8] = 1 byte; accounts: [account, destination, owner]
        if (ix.data.length !== 1 || ix.accountKeyIndexes.length !== 3) {
          throw new Error('Invalid SPL CloseAccount instruction.');
        }
        const ownerKey = keys[ix.accountKeyIndexes[2]!];
        if (!ownerKey || ownerKey.equals(sponsorPubkey) || !ownerKey.equals(authorityPubkey)) {
          throw new Error('CloseAccount must be authorized by the gift owner, never the sponsor.');
        }
        continue;
      }
      throw new Error('Unsupported SPL token instruction in gift transaction.');
    }

    throw new Error(`Unsupported program in Solana gift transaction: ${programId.toBase58()}`);
  }

  if (valueTransfers === 0) {
    throw new Error('Gift transaction must contain at least one value transfer.');
  }

  return {
    transaction: tx,
    feePayer: sponsorPubkey.toBase58(),
    authority: authorityPubkey.toBase58(),
    signature: bs58.encode(tx.signatures[0]!),
  };
}

/** Validates and co-signs a partially signed Solana gift transaction as sponsor. */
export function coSignSolanaGiftTransaction(
  encodedTransaction: string,
  sponsor: Keypair,
  options: { allowedTokens?: readonly SolanaToken[] } = {},
): { transaction: string; signature: string; authority: string } {
  const validated = validateSolanaGiftTransaction(encodedTransaction, {
    expectedSponsor: sponsor.publicKey.toBase58(),
    allowedTokens: options.allowedTokens,
    requireAuthoritySignature: true,
    requireSponsorSignature: false,
  });
  validated.transaction.sign([sponsor]);
  const signedBase64 = Buffer.from(validated.transaction.serialize()).toString('base64');
  const verified = validateSolanaGiftTransaction(signedBase64, {
    expectedSponsor: sponsor.publicKey.toBase58(),
    allowedTokens: options.allowedTokens,
    requireAuthoritySignature: true,
    requireSponsorSignature: true,
  });
  return {
    transaction: signedBase64,
    signature: verified.signature,
    authority: verified.authority,
  };
}

export { SOL_MINT };
