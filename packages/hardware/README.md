# @z-stack/hardware

One signer interface for Bitcoin-family PSBTs on Ledger, Trezor, Jade and
Keystone. It has no runtime dependencies and holds no keys: a signer moves
bytes to the device and back. Build the PSBT and verify every returned
signature in your wallet engine.

This package is separate from the Zcash hardware support in `@z-stack/sdk`,
which signs shielded PCZTs on Ledger and Keystone.

## Install

The package is not in the preview archives yet. Until it is, depend on a pinned
commit and resolve its TypeScript source with the `@z-stack/source` condition
(`resolve.conditions` in Vite, `customConditions` in `tsconfig.json`):

```json
"@z-stack/hardware": "github:tzarebczan/z-stack#<commit>&path:/packages/hardware"
```

## Signers

| Device | Transport | You supply | Returns |
|---|---|---|---|
| Jade | Web Serial (USB) or any byte pipe | nothing; the CBOR protocol is built in | signed PSBT |
| Ledger | WebHID | `ledger-bitcoin`'s `AppClient` and policy class | signatures |
| Trezor | Trezor Connect | a `@trezor/connect` instance and the decoded transaction | signatures |
| Keystone | animated QR | your QR show-and-scan flow | signed PSBT |

Every signer has the same shape:

```ts
type BitcoinSigner = {
  device: "ledger" | "trezor" | "jade" | "keystone";
  fingerprint(): Promise<string>;
  xpub(path: string, network: BitcoinNetwork): Promise<string>;
  // Trezor only: fingerprint and account xpub in one request, so Connect opens one window.
  account?(path: string, network: BitcoinNetwork): Promise<{ fingerprint: string; xpub: string }>;
  signPsbt(request: SignPsbtRequest): Promise<{ psbt: Uint8Array } | { signatures: InputSignature[] }>;
  // Bitcoin signed message; returns r || s as hex. Not available on Keystone.
  signMessage(path: string, message: string, network: BitcoinNetwork): Promise<string>;
};
```

## Jade

```ts
import { JADE_USB_FILTERS, jadeSigner, webSerialJade } from "@z-stack/hardware";

const port = await navigator.serial.requestPort({ filters: JADE_USB_FILTERS });
const jade = jadeSigner(await webSerialJade(port), { network: "mainnet" });
const xpub = await jade.xpub("m/84'/0'/0'", "mainnet");
const signed = await jade.signPsbt({ network: "mainnet", psbt });
```

The first call unlocks the device. Jade asks its host to relay the blind
PIN-server exchange; the default relay uses `fetch`, and `options.http`
replaces it.

## Ledger

```ts
import TransportWebHID from "@ledgerhq/hw-transport-webhid";
import { AppClient, DefaultWalletPolicy } from "ledger-bitcoin";
import { ledgerSigner } from "@z-stack/hardware";

const app = new AppClient(await TransportWebHID.create());
const ledger = ledgerSigner(app, (template, key) => new DefaultWalletPolicy(template, key));
const signed = await ledger.signPsbt({ network: "mainnet", psbt, account });
```

`account` names the BIP44, 49, 84 or 86 account the PSBT spends from; the
signer derives the standard policy from its path. For a registered policy pass
`options.policy`, which returns the policy and the HMAC the device issued.

## Trezor

```ts
import TrezorConnect from "@trezor/connect-web";
import { trezorSigner } from "@z-stack/hardware";

await TrezorConnect.init({ manifest: { appUrl, email, appName } });
const trezor = trezorSigner(TrezorConnect);
const signed = await trezor.signPsbt({ network: "mainnet", psbt, tx });
```

Trezor firmware does not read PSBTs. `tx` is the same transaction decoded by
your wallet engine: inputs with their paths and amounts, and outputs.

## Keystone

```ts
import { keystoneSigner } from "@z-stack/hardware";

const keystone = keystoneSigner({
  account, // scanned from the device
  sign: (psbt) => showQrAndScanReply(psbt), // UR type crypto-psbt
});
```

## Errors

Signers reject with `HardwareError`. Its `code` is one of
`hardware_cancelled`, `hardware_locked`, `hardware_unsupported`,
`hardware_transport` or `hardware_rejected`.

## Tested against

Unit tests cover the CBOR codec, the Jade protocol against a scripted device,
and each adapter against a fake vendor client. `test/jade-emulator.test.ts`
runs against Jade's QEMU image when `JADE_TCP` is set. No signer has been run
on a physical device yet.
