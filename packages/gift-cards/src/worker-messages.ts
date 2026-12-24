import type { BlockTransport } from '@z-stack/sdk';
import type { GiftTransportDescriptor, GiftTransportEvent, GiftTransportResponse } from './transport-bridge';
import type { GiftCard, GiftNetwork } from "./protocol";
import type { GiftAccount, GiftSpendResult, GiftTransaction, GiftWalletSnapshot } from "./service";
export type BrowserGiftOptions = {
  network: GiftNetwork; server: string | BlockTransport; namespace: string;
  regtestNu63Height?: number; regtestNu7Height?: number; wasmBasePath?: string;
  deepSync?: boolean; lightServerGraceMs?: number;
  /**
   * Prefix for the per-gift viewing database name, so the application can scope it to a
   * profile and find it again when the wallet is reset. Defaults to no prefix.
   */
  databasePrefix?: string;
  /**
   * Encrypts the per-gift viewing database at rest (AES-GCM 256 CryptoKey or 32 bytes).
   * Without it the database holds the gift's viewing key in the clear.
   */
  storageKey?: Uint8Array | CryptoKey;
  onProgress?: (progress: { stage: string; percent?: number }) => void;
};
export type WorkerConfiguration = Omit<BrowserGiftOptions, "onProgress" | "server"> & { server: string | GiftTransportDescriptor };
export type GiftWorkerRequest = GiftTransportResponse | ({ id: number } & (
  | { op: "create"; config: WorkerConfiguration }
  | { op: "derive"; config: WorkerConfiguration; card: GiftCard }
  | { op: "open"; config: WorkerConfiguration; card: GiftCard }
  | { op: "snapshot" | "sync" | "history" | "close" }
  | { op: "transaction"; txid: string }
  | { op: "fee"; to: string; amountZec: string }
  | { op: "send"; to: string; amountZec: string; maxFeeZat: string }
  | { op: "reserved-ack"; accepted: boolean }
));
export type GiftWorkerReply = GiftTransportEvent
  | { kind: "account"; id: number; value: GiftAccount }
  | { kind: "snapshot"; id: number; value: GiftWalletSnapshot }
  | { kind: "history"; id: number; value: GiftTransaction[] }
  | { kind: "transaction"; id: number; value: GiftTransaction | null }
  | { kind: "fee"; id: number; value: { feeZat: number } }
  | { kind: "spend"; id: number; value: GiftSpendResult }
  | { kind: "done"; id: number }
  | { kind: "error"; id: number; code: string; txid?: string }
  | { kind: "reserved"; id: number; txid: string }
  | { kind: "progress"; stage: string; percent?: number };
