# PQ compact-block vectors

`vectors.json` checks that a wallet engine finds its post-quantum (ZIP 333) transparent
coins, and their spends, in compact blocks. The blocks are public mainnet data. No keys
are involved: a wallet watches 32-byte commitments.

Each case starts with nothing read and runs its `steps` in order.

| Field | Meaning |
| --- | --- |
| `source` | Real mainnet blocks, or how the case was derived from them |
| `activation` | First height to read |
| `scanned` | The wallet's scanned tip |
| `watch` | Watched commitments, hex |
| `apply` | `CompactBlock` protobuf messages, hex, in height order |
| `pqData` | `false`: the server did not state that it filled in the PQ fields. Do not count these blocks as read |
| `rewind` | Keep blocks up to `height`. `hash` is that block's hash, or `null` if the wallet no longer knows it |
| `error` | The step must fail and change nothing |
| `expect` | Coverage and coins after the step. `coverage: null` means nothing was read |
| `complete` | Coverage reaches `scanned`. When `false`, never show the balance as zero |

`txid` uses explorer byte order. Block hashes use wire order. `spentBy` and
`spentHeight` are absent on unspent coins.

`capture.mjs` regenerates the file from a light server. It works out the expected
results with its own reader, so they do not depend on z-engine.
