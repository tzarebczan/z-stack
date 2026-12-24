// swift-tools-version: 5.10
import PackageDescription

// `node scripts/build-aleo-native.mjs ios` makes the framework.
let package = Package(
    name: "AleoProver",
    platforms: [.iOS(.v16), .macOS(.v13)],
    products: [.library(name: "AleoProver", targets: ["AleoProver"])],
    targets: [
        .binaryTarget(name: "AleoProverFFI", path: "build/AleoProverFFI.xcframework"),
        .target(name: "AleoProver", dependencies: ["AleoProverFFI"]),
        // Not named "Resources": Xcode cannot sign a bundle for iOS that has a folder of that name.
        .testTarget(name: "AleoProverTests", dependencies: ["AleoProver"], resources: [.copy("Files")]),
    ]
)
