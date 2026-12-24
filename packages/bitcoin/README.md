# @z-stack/bitcoin

An optional Bitcoin wallet for z-stack integrations. It derives the standard native SegWit account (BIP-84,
`bc1q…`) from the wallet's recovery phrase, reads its balance and history from an
[Esplora](https://github.com/Blockstream/esplora/blob/master/API.md) HTTP API, and signs payments that the user has
reviewed. Keys, derivation and signing come from the audited scure and noble libraries. It does not need the Zcash
engine.

## Accounts

```ts
import { BitcoinAccount, deriveBitcoinXpub } from "@z-stack/bitcoin";

const xpub = deriveBitcoinXpub(mnemonic); // m/84'/0'/0'
const account = new BitcoinAccount(xpub);
account.address(0, 0).address; // first receiving address
```

The extended public key is enough to show balances and addresses without unlocking. It cannot spend, but it reveals
every address of the account, past and future. Store it like a viewing key and do not send it to a server.

## Balance and history

```ts
import { BitcoinScanner, createEsploraSource } from "@z-stack/bitcoin";

const source = createEsploraSource({ url: "https://esplora.example/api" });
const scanner = new BitcoinScanner(account, source);

const snapshot = await scanner.scan();
snapshot.total; // everything held or about to arrive, in satoshis
snapshot.spendable; // confirmed coins and the wallet's own change
snapshot.receive.address; // the next address nobody has paid yet
snapshot.activity; // newest first

await scanner.scan({ depth: "recent" }); // cheap refresh, for polling
```

The first scan looks at every address until 20 in a row are unused. Later ones re-read only addresses that changed.
A scan that fails changes nothing.

`snapshot.issuable` says how many addresses of each chain you may give out: every scan reads those, and a recovery from
the phrase finds them even if payments with fewer than six confirmations disappear. `snapshot.receive` keeps to it.

To recover an account with many addresses, use `scan({ depth: "extend" })`. It goes on after the last used address, so call it again
after a failure, or after adding watched addresses. After a failure, end with a full scan: an address that was read in
the earlier attempt may have been paid again since.

An empty wallet's full scan takes 41 requests. To start faster next time, save `snapshot.next` after a full scan and
pass it to a new scanner: `scan({ depth: "recent", resume: saved })` reads the used addresses and three more on each
chain. Do a full scan now and then, in case the same phrase is used in another wallet that is further ahead.

The server sees which addresses are asked for together, along with the caller's IP address. Ask for consent before
the first request, or put a proxy that you run in between.

## Payments

```ts
import {
  loadPreviousTransactions,
  prepareBitcoinPayment,
  signBitcoinPayment,
  withBitcoinSigner,
} from "@z-stack/bitcoin";

const { normal } = await source.feeRates();
const payment = prepareBitcoinPayment({ account, snapshot, recipient, amount: 150_000n, feeRate: normal });
// Show payment.recipient, payment.amount and payment.fee, and let the user confirm them.

const previous = await loadPreviousTransactions(source, payment);
const signed = await withBitcoinSigner(mnemonic, (signer) =>
  signBitcoinPayment(payment, { account, signer, previous }),
);

await save(signed); // before broadcasting
await source.broadcast(signed.hex);
```

- `amount: "max"` sends everything that is left after the fee.
- Signing checks the coins against the full transactions they come from, so a server that misstates a value cannot
  make the wallet overpay.
- Save the signed transaction before you broadcast it. `submission_unknown` means that there was no clear answer: the
  payment may have gone out. Broadcast the same bytes again. Never build a new payment to replace an uncertain one,
  since the network could then accept both.
- Pass saved transactions to `scan({ pending })` until they confirm. The balance is then right even while a server
  does not list them. Broadcast those in `snapshot.unlisted` again. Those in `snapshot.replaced` can no longer confirm.

Errors are `BitcoinError`, with a stable `code` and a message that can be shown to users.

## Addresses outside the account

`account.watch(address)` counts an address as the same wallet's, such as one with a script of its own. Scans then read
it, `snapshot.total` and `activity` include it, and its coins are in `snapshot.watchedCoins`. Payments never use those:
this package has no keys for them. Watch addresses in the order in which they are given out.

## Raising a fee

```ts
if (canBumpBitcoinFee(account, snapshot, txid)) {
  const bump = prepareBitcoinFeeBump({ account, snapshot, txid, feeRate: fast });
  // Review, sign, save and broadcast it like any payment.
}
```

The replacement pays the same recipient the same amount. The higher fee comes out of the change, or from another
confirmed coin if the change is too small. Both spend the same coins, so only one can confirm. Signing checks that
against the original's raw bytes. While neither is confirmed, pass both to `scan`: the original as before, and
`{ tx: replacement.tx, replaces: [txid] }`. The snapshot counts the one that can still confirm.

## Test networks

`BITCOIN_TESTNET` and `BITCOIN_REGTEST` select another network wherever a function takes one. An account key of one
network is refused on another.
