# Accounts: sign-in, recovery shares and multi-device setups

**Status:** design. The core layer (shares, recovery words, `analyze`, `independence`) is built and tested in `packages/accounts`; the client and server layers are next.
**First user:** PQ Wallet (`wallet.pq.watch`). Coffer may move to it later.

`@z-stack/accounts` is chain-neutral. It protects a wallet secret (the seed entropy behind a BIP-39 phrase) by splitting it into shares held by different *holders*: this device, the app's server, a passkey, a security key, recovery words on paper. A user opens the wallet with any *k* of their *n* holders.

## Decisions

| Question | Decision (2026-12-06) |
|---|---|
| Shared accounts with Coffer? | No. Each app has its own Google client, share storage and passkey relying party. |
| Where does the API run? | As Hono routes under `/api` on the app's own Worker (`wallet.pq.watch/api`). |
| What is split? | The 16- or 32-byte seed entropy, not the phrase text. One share is 25 words for a 24-word wallet (14 for a 12-word wallet). Coffer splits the phrase as JSON, which is ~140 words. |
| Multi-device? | An advanced option, designed below. The default stays Coffer's 2-of-3. |
| 25th word? | Optional, as in the PQ Wallet handoff §5. It is never part of a share. |

## Two questions, two layers

Users mean two different things by "multisig":

1. **Who can open my wallet?** This package answers it. Shares are rebuilt into the secret on one device. That device then signs every payment alone.
2. **Who must approve each payment?** The chain plugin answers it. For Bitcoin that is descriptor multisig (PQ Wallet handoff §4): every cosigner holds its own key, and no device ever holds all of them.

**A share set protects one key. A spending policy combines keys.** A Bitcoin 2-of-3 can use both: each software cosigner key gets its own share set.

The UI never calls a share set "multisig". It uses two different sentences:

- Share set: *"Opening this wallet needs 2 of: this phone, PQ Wallet, your recovery words."*
- Spending policy: *"Each payment needs 2 of: Phone key, YubiKey key, Ledger."*

## Holders

| Holder | Where the share lives | Sealed by | Notes |
|---|---|---|---|
| `device` | This browser's IndexedDB | A non-extractable WebCrypto key | Lost with the browser profile. One per device. |
| `passkey` | Ciphertext on the server or device | The passkey's PRF output (`@z-stack/passkey`) | A synced passkey works on every device in that sync ecosystem. |
| `security-key` | Ciphertext on the server or device | The key's PRF (`hmac-secret`) | Not synced. Survives losing every phone. |
| `server` | The app's API, encrypted at rest | Released after Google sign-in | Can never open the wallet alone. At most one server share per set. |
| `paper` | Recovery words, written down | Nothing | 25 words. Offline and outside any account. |

A later version may add `person` (a share sealed to a trusted contact's device, for social recovery).

**Rules that `analyze()` enforces:**

1. No holder may reach the threshold alone, so *k* ≥ 2.
2. The server holds at most one share.
3. Holders that live in the same place count as one. Two passkeys from the same sync provider are one place. A device share and a cached server share must never be stored together. For that reason Coffer's "persistent session" mode is not supported.

## Presets

| Preset | Holders | Who it suits |
|---|---|---|
| **Standard** (default) | 2 of: this device, the app's server, recovery words | Everyone. This is Coffer's model. |
| **Passkey** | 2 of: a synced passkey, the app's server, recovery words | People who switch devices often. A new device needs no setup step. |
| **No server** | 2 of: this device, a second device or security key, recovery words | People who don't want the app able to help. The app cannot recover anything for them. |
| **Custom** | Any holders, 2 ≤ k ≤ n ≤ 8 | The advanced screen. |

## The "what if" view

A custom share set is hard to reason about from a list, so the setup screen shows its consequences. `analyze(policy)` returns:

- for each single holder, whether the wallet still opens without it, and with which holders;
- the smallest sets of holders that open the wallet;
- warnings.

It renders as plain lines that update live as holders and the threshold change:

```
Lose this phone       → still opens with PQ Wallet + recovery words  ✓
Lose recovery words   → still opens with this phone + PQ Wallet      ✓
PQ Wallet shuts down  → still opens with this phone + recovery words ✓
Lose phone and words  → can't open                                   ✗
```

| Warning | Level | Meaning |
|---|---|---|
| `single-holder-opens` | error | One holder reaches the threshold alone. |
| `two-server-shares` | error | More than one share sits with the server. |
| `same-place` | error | Two holders live in one place (same sync ecosystem, or one origin's storage), so together they act as one holder that reaches the threshold. |
| `no-spare` | warning | *n* = *k*, so losing any one holder locks the user out. |
| `server-required` | warning | Every opening set includes the server, so the wallet depends on the app staying online. |
| `all-online` | warning | No paper or security key, so every holder can be lost with online accounts. |
| `large-threshold` | warning | *k* > 4. Every opening needs that many holders present. |

## Multi-device spending (advanced, Bitcoin)

In a spending policy each device holds its own key. PQ Wallet builds it with the handoff §4 policy builder: templates, the spending-paths table, and PSBTs that move between devices by QR, file or the encrypted mailbox.

Share sets and spending policies interact in one dangerous way. A 2-of-3 is not really multisig if one phone can open two of its keys. `independence(keys)` checks this. Each key lists the share set that protects it, or `hardware` for a hardware signer. For every physical place, the function counts the keys an attacker who holds that place could open. The count includes the server's share too, because a stolen phone is usually still signed in to Google. If any place reaches the spending threshold, it returns error `one-place-can-pay`:

> *This phone can open the Phone key and the Laptop key, so this phone alone can pay. Protect the Laptop key with a security key or a different device.*

The builder runs this check before the wallet is saved. The policy-builder lints in handoff §4.2 run alongside it.

**Out of scope for v1:** the server as a policy cosigner (a server key that signs within limits after Google sign-in) and FROST for Zcash. Zcash has no script multisig, so on Zcash only share sets apply.

## Adding and removing holders

**Add a holder.** One device rebuilds the secret from *k* shares, then computes a new share on the *same* polynomial (`extendShares`). Every existing share stays valid, including the paper one. Adding a laptop never means rewriting recovery words.

**Remove a holder.** This means rotation: a new polynomial and new shares for every remaining holder, while the secret stays the same. The server swaps its share atomically, keyed to a set version. With *k* = 2 a line through the secret and the paper share is unique, so **the recovery words always change**. The UI says so before it starts.

**Honest limit.** A removed holder's old share still opens the wallet together with any other *old* share someone kept, such as the old recovery sheet. Rotation protects against a lost holder only if the old sheet is destroyed and the server has dropped its old share. When a device is stolen and may still be signed in, the app offers both steps:

1. **Rotate now.** The server drops the old share at once, so the thief's device share plus the server share no longer open anything. The user then writes the new recovery words.
2. **Move funds to a new wallet.** This is the only real revocation, and the recommended step when the old recovery sheet can't be found.

## Recovery words format

| Wallet | Payload | Words |
|---|---|---|
| 24-word (32-byte entropy) | 256 bits | 25 |
| 12-word (16-byte entropy) | 128 bits | 14 |

Bit layout: `payload ‖ x (8 bits, the share's x-coordinate) ‖ zero padding ‖ checksum (11 bits)`. The checksum is the first 11 bits of `SHA-256("z-stack/accounts/share-words/v1" ‖ payload ‖ x)`. Words come from the BIP-39 English wordlist.

- **The lengths are not BIP-39 lengths** (12, 15, 18, 21, 24), so a share can never be mistaken for a recovery phrase. A wallet that is handed a share where it expects a phrase rejects it.
- **A mistyped word fails that share's checksum** (2047 times in 2048), and the error names the share.
- **Mixed-up shares** (from two wallets, or from before and after a rotation) combine into a wrong secret without any error. Every set therefore has a *tag*, the first 8 bytes of `SHA-256("z-stack/accounts/tag/v1" ‖ secret)`, which the device record and the server both store. `open()` compares the rebuilt secret against it. The tag reveals nothing useful, because the secret is 128 or 256 random bits.
- **Why not just write down the 24 words?** The phrase alone is the whole wallet, while a share alone reveals nothing. Exporting the phrase stays available behind authentication.

## The 25th word

The BIP-39 passphrase is an optional, separate factor: mode A is typed, mode B is wrapped by the user's authenticators (handoff §5). Shares protect only the entropy. Opening with shares but without the passphrase gives a different, empty wallet. The UI shows the key fingerprint so the user can see which wallet opened.

## Developer API

The package has three layers. Only the client and server layers do I/O.

**Core** (pure, synchronous apart from randomness, runs in Node and in browsers):

```ts
import { splitSecret, combineShares, extendShares, secretTag, encodeShareWords, decodeShareWords, analyze, independence, presets } from "@z-stack/accounts";

const tag = secretTag(entropy);                               // stored by the device and the server
const [device, server, paper] = await splitSecret(entropy, { threshold: 2, count: 3 });
const words = encodeShareWords(paper);                        // 25 words for the paper holder
const laptop = await extendShares([device, server], tag);     // a new holder; the words stay valid
const secret = await combineShares([laptop, decodeShareWords(words)], tag);
const report = analyze(presets.standard("PQ Wallet"));        // drives the "what if" view
```

**Client** (browser):

```ts
import { createAccounts, presets, holders } from "@z-stack/accounts/client";

const accounts = createAccounts({
  api: "/api",
  google: { clientId: GOOGLE_CLIENT_ID },
  passkey: { rpName: "PQ Wallet" },
});

// Default: one call. The UI shows the recovery words once and asks for them back.
await accounts.signIn();                                    // Google PKCE, scope openid
const { recoveryWords } = await accounts.create(entropy, presets.standard());

// Advanced: any holders.
await accounts.create(entropy, {
  threshold: 2,
  holders: [holders.device("This laptop"), holders.securityKey("YubiKey"), holders.paper("Home safe"), holders.paper("Parents' house")],
});

const { secret } = await accounts.open();                   // tries the cheapest set first: device + server
await accounts.addHolder(holders.passkey("iCloud Keychain"));
await accounts.removeHolder(id);                            // rotation; returns the new recovery words
```

**Server** (Workers):

```ts
import { accountsRoutes } from "@z-stack/accounts/server";

app.route("/api", accountsRoutes({ store, google: { clientId, clientSecret }, sessionKey }));
```

| Route | Purpose |
|---|---|
| `POST /api/auth/google/token` | Exchanges a PKCE code for a session. Stores only the Google `sub`. |
| `POST /api/auth/refresh`, `POST /api/auth/logout` | Session lifetime. |
| `GET /api/shares` | Returns this account's server share, set version and tag. |
| `PUT /api/shares` | Stores or rotates the server share. Compare-and-swap on the set version. |
| `DELETE /api/account` | Deletes the account and its share. |

`store` is an interface (`get`, `put` with an expected version, `delete`), so an app can back it with D1, KV or a Durable Object.

**Server invariant, tested:** the test lists every value the server stores for an account and checks that no combination of them rebuilds the secret.

## Not in v1

- non-PRF passkeys (with them a server can rebuild the wallet alone);
- Coffer's persistent session mode, password mode and Drive backup;
- passkey as the sign-in method;
- the server as a spending cosigner, and social recovery;
- a codec for Coffer's existing shares (added when Coffer moves over).
