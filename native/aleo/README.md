# Aleo proving in Android and iOS apps

Native code proves on all cores and with an app's memory, wherever a web view can do neither. A page in the app's web view
uses it through `@z-stack/aleo`:

```ts
import { createAleoNativeProver, findAleoNativeApp } from "@z-stack/aleo";

const app = findAleoNativeApp(); // null outside of an app
if (app && !app.obstacle) await executeUsdcxTransfer({ ...transfer, local: { prover: createAleoNativeProver(app), feePayer } });
```

| Directory | What it is |
| --- | --- |
| [`crates/aleo-prover/native`](../../crates/aleo-prover/native) | The prover, as a library with C and JNI functions |
| `android` | `AleoProverHost`, which runs a page's calls, and `AleoWebBridge`, which connects it to a `WebView`. Android 9 or newer |
| `ios` | The same as a Swift package, for `WKWebView`. iOS 16 or newer |

```sh
node scripts/build-aleo-native.mjs android [--emulator]   # needs the NDK
node scripts/build-aleo-native.mjs ios [--mac]            # needs a Mac
node scripts/build-aleo-native.mjs test-page              # for the tests, which prove a transfer:
(cd native/aleo/android && ./gradlew connectedDebugAndroidTest)
(cd native/aleo/ios && swift test)
```

- **Who may prove.** The bridge answers only the main page of the one origin it is given. The page sends signed
  authorizations, and pins the programs it proves with. An authorization says who pays whom and what, and holds keys that
  reveal the account's transfers (`sk_tag`, `tvk`), but never the key that spends.
- **Memory.** A private transfer peaks at about 1.3 GB, so the bridge reports `low_memory` on devices with less than 3 GB.
  An iOS app should have the `com.apple.developer.kernel.increased-memory-limit` entitlement. Memory is freed when the page's
  prover is idle or disposed of, and when the page goes away.
- **Cancelling.** A cancelled proof ends at its next sum or transform, usually well within a second.
- **Setup files.** Up to 91 MB of public files are kept in the app's cache, where the system may delete them. The prover
  checks each against a hash that is built in, whichever mirror it came from.
- **Background.** Neither system lets an app prove for long in the background. `onActive` tells when to keep the screen on.
