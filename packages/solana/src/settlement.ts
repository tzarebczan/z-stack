import { Buffer } from 'buffer';
import bs58 from 'bs58';
import { z } from 'zod';
import { SolanaAddressSchema } from './tokens';
import { PreparedSolanaSwapSchema, validateSignedSolanaSwap, type PreparedSolanaSwap } from './jupiter';
import type { SolanaRpc } from './wallet';

export type SolanaNonInclusionProof = {
  kind: 'finalized-block-signatures'; signature: string; blockhash: string;
  fromSlot: number; throughSlot: number; checkedBlocks: number;
  finalizedBlockHeight: number; lastValidBlockHeight: number; conservativeExpiryBlockHeight: number; throughBlockhash: string; blockhashValid: false;
};
const finalizedBlockHeaderSchema = z.object({ blockhash: SolanaAddressSchema, previousBlockhash: SolanaAddressSchema, parentSlot: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER), blockHeight: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER) });

export type SolanaBlockSignatures = Awaited<ReturnType<SolanaRpc['getBlockSignatures']>>;
/**
 * Reads every finalized block a transaction could have landed in and returns what was read, or
 * null when any part of that history is missing, inconsistent, or holds the signature. The caller
 * has already seen its blockhash invalid at the finalized `validitySlot`.
 * RPC-verified complete bounded finalized history, not a cryptographic light-client proof.
 */
export async function inspectSolanaAbsence(options: {
  rpc: Pick<SolanaRpc, 'getFirstAvailableBlock' | 'getBlocks' | 'getBlock' | 'getBlockSignatures'>;
  signature: string; fromSlot: number; expiryBlockHeight: number; validitySlot: number;
  /** Looks at no more blocks than this, when fewer are known to reach the expiry height. */
  maxBlocks?: number;
  /** Finalized blocks that an interrupted scan already read. New ones are added. */
  blocks?: Map<number, SolanaBlockSignatures>;
}) {
  try {
    const { rpc, signature, fromSlot, expiryBlockHeight, validitySlot, blocks: read = new Map<number, SolanaBlockSignatures>() } = options;
    if (bs58.decode(signature).length !== 64 || bs58.encode(bs58.decode(signature)) !== signature) return null;
    if (!Number.isSafeInteger(validitySlot) || validitySlot < fromSlot || await rpc.getFirstAvailableBlock() > fromSlot) return null;
    // Resume always inspects the original bounded validity window, including
    // after a reload days later. Newer unrelated blocks do not enlarge the scan.
    const windowEnd = Math.min(fromSlot + 299, validitySlot);
    const available = await rpc.getBlocks(fromSlot, windowEnd, 'finalized');
    if (!available.length || available.length > 300 || available.some((slot, index) => !Number.isSafeInteger(slot) || slot < fromSlot || slot > windowEnd || index > 0 && slot <= (available[index - 1] ?? slot))) return null;
    const slots = available.slice(0, options.maxBlocks), throughSlot = slots.at(-1);
    if (throughSlot === undefined) return null;
    const headerConfig = { commitment: 'finalized', transactionDetails: 'none', rewards: false, maxSupportedTransactionVersion: 0 } as const;
    const endHeader = finalizedBlockHeaderSchema.nullable().parse(await rpc.getBlock(throughSlot, headerConfig));
    if (!endHeader || endHeader.blockHeight <= expiryBlockHeight) return null;
    const missing = slots.filter(slot => !read.has(slot));
    for (let offset = 0; offset < missing.length; offset += 8) {
      await Promise.all(missing.slice(offset, offset + 8).map(async slot => { read.set(slot, await rpc.getBlockSignatures(slot, 'finalized')); }));
    }
    const blocks = slots.map(slot => read.get(slot));
    for (let index = 0; index < blocks.length; index++) {
      const block = blocks[index], previous = index ? blocks[index - 1] : null;
      if (!block || !Array.isArray(block.signatures) || block.signatures.length > 8192 || block.signatures.includes(signature)) return null;
      if (index === 0 ? block.parentSlot >= fromSlot : !previous || block.parentSlot !== slots[index - 1] || block.previousBlockhash !== previous.blockhash) return null;
    }
    const last = blocks.at(-1);
    if (!last || last.blockhash !== endHeader.blockhash || last.previousBlockhash !== endHeader.previousBlockhash || last.parentSlot !== endHeader.parentSlot) return null;
    // Re-read the exact finalized header instead of substituting today's tip.
    const confirmedHeader = finalizedBlockHeaderSchema.nullable().parse(await rpc.getBlock(throughSlot, headerConfig));
    if (!confirmedHeader || confirmedHeader.blockhash !== endHeader.blockhash || confirmedHeader.previousBlockhash !== endHeader.previousBlockhash || confirmedHeader.parentSlot !== endHeader.parentSlot || confirmedHeader.blockHeight !== endHeader.blockHeight) return null;
    return Object.freeze({ fromSlot, throughSlot, checkedBlocks: slots.length, finalizedBlockHeight: endHeader.blockHeight, throughBlockhash: endHeader.blockhash });
  } catch { return null; }
}

/** Unsupported/pruned history, a moving gap, any inclusion or an overlong range remains unknown. */
export async function proveSolanaNotIncluded(options: { rpc: SolanaRpc; prepared: PreparedSolanaSwap; signature: string }): Promise<SolanaNonInclusionProof | null> {
  try {
    const prepared = PreparedSolanaSwapSchema.parse(options.prepared), { lastValidBlockHeight, conservativeExpiryBlockHeight, preparedAtSlot } = prepared.review;
    const tx = validateSignedSolanaSwap(prepared, prepared.transaction, { requireOwnerSignature: false });
    // The exact message hash is independent of annotations such as providerQuoteId.
    if (!Buffer.from(tx.message.serialize()).equals(Buffer.from(prepared.message, 'base64'))) return null;
    const blockhash = tx.message.recentBlockhash;
    const { rpc, signature } = options;
    const status = (await rpc.getSignatureStatuses([signature], { searchTransactionHistory: true })).value[0];
    if (status || await rpc.getTransaction(signature, { commitment: 'finalized', maxSupportedTransactionVersion: 0 })) return null;
    const validity = await rpc.isBlockhashValid(blockhash, { commitment: 'finalized' });
    if (validity.value !== false) return null;
    const absence = await inspectSolanaAbsence({ rpc, signature, fromSlot: preparedAtSlot, expiryBlockHeight: conservativeExpiryBlockHeight, validitySlot: validity.context.slot });
    return absence && Object.freeze({ kind: 'finalized-block-signatures', signature, blockhash, ...absence, lastValidBlockHeight, conservativeExpiryBlockHeight, blockhashValid: false });
  } catch { return null; }
}
