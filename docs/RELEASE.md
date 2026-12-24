# Package builds and verification

The current preview is [`0.1.0-alpha.18`](https://github.com/tzarebczan/z-stack/releases/tag/v0.1.0-alpha.18),
with NU8 and post-quantum transparent support, NU7 consensus and downloadable archives. Alpha.1 and alpha.2 predate NU7. Packages are not published to npm or Cargo. The browser SDK includes
production WASM engines, so an app consuming built packages does not need Rust. See the
[walkthrough](GETTING-STARTED.md) and [support limits](SUPPORT.md).

The alpha.18 preview includes the optional gift-card archive introduced in alpha.10.
Alpha.12 through alpha.14 were source versions without downloadable releases. Alpha.9
predates gift cards and remains available with its original assets and checksums.

## Build archives and a preview bundle

Install the toolchains listed in [CONTRIBUTING.md](../CONTRIBUTING.md), then run:

```sh
pnpm install --frozen-lockfile
pnpm build:sdk
pnpm release:check
pnpm pack:sdk
pnpm pack:base
pnpm pack:gift-cards
pnpm bundle:preview
```

The Zcash package set is `@z-stack/core`, `@z-stack/passkey` and `@z-stack/sdk`.
Optional `@z-stack/base` has its own archive and runtime license inventory; a
Zcash-only app does not install it. Optional `@z-stack/gift-cards` has a dependency-free
root and a browser entry with an optional SDK peer. Keep all five package versions, the workspace
and `SDK_VERSION` aligned. Pin exact alpha versions in consuming apps.

Archives contain built JavaScript, declarations, source maps and retained legal
notices. The SDK also includes both production WASM engines, workers and integrity
manifests. `workspace:*` dependencies become exact versions when packed. Internal
experiments and the repository-only `@z-stack/source` condition are excluded.
Stub engines are rejected by the packing checks.

The preview bundle adds runnable templates, the setup helper, offline API docs,
license provenance, `PREVIEW.json` and an internal `SHA256SUMS` inventory. Build it
from a clean committed revision. Bundle assembly rebuilds TypeScript packages,
refreshes the API reference and repacks all archives before recording the revision.
The packing gate verifies both WASM source fingerprints; changed Rust inputs need
fresh single-threaded and threaded builds first. Ignored same-version archives
cannot establish provenance on their own. `--allow-dirty` produces a marked local rehearsal,
which must not be treated as a release artifact. After unpacking a bundle, run
`sha256sum --quiet -c SHA256SUMS` inside `z-stack-preview/`, then scaffold and build an app
outside the SDK checkout. None of these commands publishes to a registry.

## Local checks

`pnpm release:check` verifies licenses, documentation links, patch provenance,
types, generated API docs, regressions and external archive consumers. Consumers
build the examples, check server-safe imports and render React under browser API
traps. Optional Base, gift-card, and combined examples have separate archive checks.

For Rust or engine changes, also run:

```sh
cargo fmt --all -- --check
cargo test -p z-engine --features native --lib
cargo check -p z-wasm --target wasm32-unknown-unknown
```

Rebuild both WASM variants after Rust changes. TypeScript-only changes can reuse
existing engines with `pnpm build:packages`. Keep dependency updates deliberate;
do not substitute a newer crypto engine during routine packaging.

## NU7 acceptance

Use [Zakura 1.6.0](https://github.com/zakura-core/zakura/releases/tag/v1.6.0)
or a compatible later validator and a matching light server. This legacy NU7
fixture is not the NU8 acceptance path: NU8 regtest needs zakurad 1.10.1 or
later with zingod 1.3.0 (see [PQ-TRANSPARENT.md](PQ-TRANSPARENT.md#regtest-verification-performed-2026-12-16)
and [UPSTREAM.md](UPSTREAM.md)). The official
Zaino 0.10.1 image passed `ironwood_turnstile_shield_send` before NU7, but rejects
the published NU7 branch ID on this fixture; see the
[official release check](../infra/nu7/README.md#official-release-check).
Use the digest-pinned [NU7 container](../infra/nu7/README.md#download-the-container)
with `Z_STACK_NU7_ZAINO_IMAGE`, or build the adapted server and set `ZAINOD`.
Verify downloaded binaries against their release checksums. A local server is
optional for SDK integration and separate from the prebuilt wallet WASM.
After building/packing the SDK, choose a separate local chain directory and run
the following. For the container server, replace the `ZAINOD` line with
`Z_STACK_NU7_ZAINO_IMAGE` set to the documented verified digest:

```sh
export ZAKURAD=/path/to/zakurad
export ZAINOD=/path/to/zaino-nu7/target/debug/zainod
export Z_STACK_REGTEST_DIR=/path/to/disposable-nu7-chain
export Z_STACK_REGTEST_NU6_3=150
export Z_STACK_REGTEST_NU7=250
pnpm regtest:native:up
pnpm regtest:mine 300
pnpm test:funded-demos
pnpm regtest:native:down
```

The browser demos read both activation heights from the validator and configure
every WASM instance. Omitting `Z_STACK_REGTEST_NU7` leaves NU7 unscheduled in the
engine. Do not reuse a chain directory with another activation schedule;
`--fresh` deletes its chain data. Stop the owned fixture even if a test fails.

For additional native-engine acceptance, start a separate fresh fixture with the
same activation settings. Run these tests sequentially before manually mining
past the upgrade heights; the first exercises the prior branch, and the second
crosses into NU7 and spends shielded notes:

```sh
export Z_STACK_REGTEST_DIR=/path/to/disposable-native-nu7-chain
pnpm regtest:native:up
Z_STACK_REGTEST=1 cargo test -p z-engine --features native --test regtest \
  ironwood_turnstile_shield_send --release -- --ignored --nocapture
Z_STACK_REGTEST=1 cargo test -p z-engine --features native --test regtest \
  nu7_shielded_roundtrip --release -- --ignored --nocapture
pnpm regtest:native:down
```

## NU8 post-quantum transparent acceptance

NU8 needs zakurad 1.10.1 or later (Coffer bootstrap currently needs 1.10.0, so use
1.10.2 here) and zingod 1.3.0, not Zaino. Verify the downloaded binaries against
their release checksums. `scripts/regtest-native.mjs` starts zingod when `ZINGOD`
is set, and zingod reads the activation schedule from the validator, so the
validator and the client must agree on all three heights:

```sh
export ZAKURAD=/path/to/zakurad ZINGOD=/path/to/zingod
export Z_STACK_REGTEST_DIR=/path/to/disposable-nu8-chain
export Z_STACK_REGTEST_NU6_3=150 Z_STACK_REGTEST_NU7=170 Z_STACK_REGTEST_NU8=200
pnpm regtest:native:up
Z_STACK_REGTEST=1 cargo test -p z-engine --test pq_regtest -- --ignored --nocapture --test-threads=1
pnpm regtest:native:down
```

`pq_regtest` mines past NU8 itself, moves the faucet's coinbase through the shielded
pool to ordinary legacy transparent funds (PQ spending never selects coinbase),
migrates 0.5 ZEC to a PQ receiver, spends part of it to a legacy address, and
drains the rest with a send-max. It passes on a fresh chain and on a reused one.

The validator and light server use fixed loopback ports (29232, 28233, 28137,
28080). If an earlier fixture, such as one under `~/.local/share/z-stack/regtest`,
is still running, the new validator panics on the bind and `up` can still report
the old chain's height as ready. Check `ss -ltnp` for those ports before `up`.

## Browser acceptance

Install Playwright Chromium, Firefox and WebKit, then run:

```sh
pnpm test:packages:browser
pnpm test:base:browser
pnpm test:gift-cards:browser
```

These checks use fresh archive consumers, real single-threaded/threaded engines,
disposable regtest keys and controlled chain/provider fixtures. They cover worker
startup, storage, create/restore/sync/reload, recovery and lifecycle. They are not
funded mainnet, physical mobile, physical passkey or hardware-wallet certification.

## Funded regtest acceptance

Use the isolated loopback fixture, never a production seed:

```sh
pnpm regtest:up
pnpm test:regtest
node scripts/test-packages.mjs --funded-regtest
pnpm test:funded-demos
pnpm regtest:down
```

Stop the fixture even if a test fails. Do not run competing funded tests against
the same faucet. `test:funded-demos` works with either the compose or native
fixture and reads its activation height from the chain. Those fixtures have
different activation schedules;
match each client's `Z_STACK_REGTEST_NU6_3` to the fixture. Override
`Z_STACK_ZEBRA_RPC` and `Z_STACK_REGTEST_LWD` only for another deliberately isolated
local fixture. See [node tooling](NODE.md).

For funded gift-card qualification, build and pack the matching source packages
and use an already running, funded, disposable regtest fixture. The script uses
the public test phrase, creates isolated browser wallets, mines blocks, and
submits real transactions. Save a local descriptor with this shape:

```json
{
  "lightUrl": "http://127.0.0.1:18132",
  "rpcUrl": "http://127.0.0.1:18232",
  "cookiePath": "/path/to/disposable-chain/.cookie"
}
```

Both endpoints must be loopback. The cookie belongs to that owned fixture. Match
the client's activation heights to the validator and run browsers sequentially:

```sh
export Z_STACK_GIFT_FIXTURE_STATE=/path/to/owned-gift-fixture.json
export Z_STACK_REGTEST_NU6_3=150
export Z_STACK_REGTEST_NU7=250
node scripts/test-gift-cards-funded.mjs --browser=chromium
node scripts/test-gift-cards-funded.mjs --browser=firefox
node scripts/test-gift-cards-funded.mjs --browser=webkit
```

This check covers lost funding acknowledgements, reload, retained receipts,
duplicate funding and claim prevention, six scanned confirmations, exact face
amount redemption, a mined claim, a shortened-tip claim reorg followed by mining
the same claim again, and main-wallet address preservation. It does not replace
deep-fork, quota, physical device, or mainnet qualification. Stop the
owned fixture after testing, including after a failure.

The browser fixture uses compact transparent scanning and a loopback validator
submission fallback. Keep that fallback out of production gateways. Combined
Zcash/Base acceptance additionally needs an isolated Anvil EVM; its mock token
and fee oracle do not validate Circle's contract, live OP Stack fees, bundlers or
paymasters. See [Base testing](BASE-WALLET.md).

Before distributing a candidate, test a separate application with its exact
source revision or package archives pinned. Record engine hashes, actual
checks and limitations in the change review. Compiling with typed WASM stubs is
not an engine runtime test. Passing checks is not an independent security audit.

## Version changes

Alpha contract changes increment the alpha number and belong in the
[changelog](../CHANGELOG.md), with migration guidance for integrators. Before 1.0,
breaking supported-API changes increment the minor version. `/engine` and `/lab`
remain experimental and may change between previews. Registry publication is a
separate distribution step; Cargo consumers must also account for the workspace
patch boundary described in [UPSTREAM.md](UPSTREAM.md).

## Automated preview publication

When a commit that raises the synchronized release version lands on `main`, the
`release` workflow publishes the preview automatically. The detection step
compares the version in `packages/sdk/package.json` — verified consistent across
the package set, the Cargo workspace and `SDK_VERSION` — against the git tag and
GitHub release state:

- **No tag or release exists for `v<version>`** — the pipeline publishes.
- **The version is already published and its tag is on this main ancestry** —
  the run skips quietly, so later feature pushes never retrigger or overwrite.
- **A draft exists, a tag exists without a release, or a published release's
  tag is not on this main ancestry** — the run fails fast. Publication is
  immutable; inspect and resolve the leftover state manually instead of
  overwriting it.

A version bump must add its `## <version>` section to the
[changelog](../CHANGELOG.md); detection and the release-notes extraction refuse
a version without changelog entries.

The pipeline then:

1. Builds both production WASM engines **fresh, with no cache**, from the exact
   source commit — a version bump invalidates the engine source fingerprint
   because the workspace `Cargo.toml` and `Cargo.lock` are fingerprint inputs,
   and the packing gate rejects stale engines.
2. Verifies engine integrity, builds all packages and runs the full
   `pnpm release:check` gate.
3. Packs all seven archives and the preview bundle, creates the full-set outer
   checksums and verifies the staged assets end-to-end (checksums, sidecar,
   internal bundle inventory, nested archives, scaffolded browser-wallet build).
4. Creates a **draft** prerelease with the assets and release notes derived
   from the changelog section, downloads every asset back, repeats the full
   verification against the downloaded bytes, composes the
   `release-verification` and `download-verification` receipts, attaches them
   with their checksums and verifies those round-trip too.
5. Only then publishes the release. If verification fails at any point the
   draft is never published; delete the draft manually before re-running.

To rehearse the entire pipeline without publishing, run the `release` workflow
manually with the `dry-run` input enabled (the default): everything except tag
and release creation executes, and the staged assets plus the verification
receipt are uploaded as a workflow artifact for inspection.

Nothing runs automatically after publication. The `nu7-container` workflow that
used to attach a container receipt was retired because its funded acceptance
targeted the NU7 fixture, not the NU8 stack. Application deploys remain
application-owned and separate.

## Assemble downloadable release assets manually (fallback)

Use this path when the automated workflow is unavailable or when cutting a
release by hand, as the alphas before automation were. The filenames below use
the checkout's current version for local rehearsal.
Update the synchronized package versions and filenames, and verify
that committed revision before publishing. Keep existing published assets and
tags unchanged. A Cargo workspace version change also changes the WASM
source fingerprint, so rebuild both engines after the version bump.

From a clean, signed, verified source commit, run the build/check commands above,
then pack all nine packages and the preview bundle (`bundle:preview` also packs Solana, swaps, Aleo and Bitcoin). The bundle uses the release version in its filename,
records the source revision in `PREVIEW.json`, and has a matching one-file `.sha256` sidecar. Create the full-set outer checksums in `artifacts/`:

```sh
pnpm pack:sdk
pnpm pack:base
pnpm pack:gift-cards
pnpm bundle:preview
cd artifacts
sha256sum z-stack-core-0.1.0-alpha.18.tgz z-stack-passkey-0.1.0-alpha.18.tgz \
  z-stack-sdk-0.1.0-alpha.18.tgz z-stack-base-0.1.0-alpha.18.tgz \
  z-stack-gift-cards-0.1.0-alpha.18.tgz z-stack-solana-0.1.0-alpha.18.tgz \
  z-stack-swaps-0.1.0-alpha.18.tgz z-stack-aleo-0.1.0-alpha.18.tgz \
  z-stack-bitcoin-0.1.0-alpha.18.tgz \
  z-stack-preview-0.1.0-alpha.18.tgz > SHA256SUMS-alpha.18
sha256sum --quiet -c SHA256SUMS-alpha.18
# macOS: generate with shasum -a 256; verify with shasum -q -a 256 -c SHA256SUMS-alpha.18.
```

Use a directory with exactly one preview bundle for this version. Upload these
eight archives, the preview `.sha256` sidecar and the full-set checksums to a new prerelease tag matching the selected version, targeting
the verified commit. Download them again and compare all hashes before publishing.
Scaffold an app from the downloaded bundle as the final acceptance check. Publishing
a GitHub prerelease does not publish to npm or Cargo. Keep source tags and signed
commits separate from checksums: neither authenticates a compromised host by itself.

## Build a custom preview

From a clean SDK source revision:

```sh
pnpm release:check
pnpm pack:sdk
pnpm pack:base
pnpm pack:gift-cards
pnpm bundle:preview
```

The optional `z-stack-zaino-image.json` asset is a container build receipt, separate
from the SDK archives. `SHA256SUMS-alpha.18` covers only its named files; a passing
checksum does not verify additional downloads. Verify the receipt's GitHub artifact
attestation separately with `gh attestation verify z-stack-zaino-image.json --repo tzarebczan/z-stack`, then use its immutable image digest. The SDK preview does not
need this container or receipt.

## Optional gift-card package checks

`pnpm pack:sdk` continues to produce only the core/passkey/SDK set. Build and pack
the gift-card API explicitly with `pnpm build:gift-cards` and `pnpm pack:gift-cards`.
Alpha.15 preview bundles include that fifth package alongside Base. The
published alpha.9 preview does not include it.

```sh
pnpm check:gift-cards
pnpm test:gift-cards
node scripts/test-gift-cards-package.mjs --archives=artifacts
node scripts/test-gift-cards-package.mjs --browser --browsers=chromium,firefox,webkit --archives=artifacts
```

The pure archive consumer installs without SDK/core/passkey or a registry lookup
for unpublished peers. The browser consumer explicitly installs the same SDK
archive, compiles the emitted gift worker URL, and executes real engine key
derivation in its isolated worker. Keep funded payment, reorg, and lost-reply
qualification separate from that package smoke test. The application still owns
its authorization and encrypted recovery vault. See [gift-card integration](GIFT-CARDS.md).
