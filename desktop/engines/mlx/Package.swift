// swift-tools-version: 6.0
import PackageDescription

let package = Package(
    name: "mlx-server",
    platforms: [.macOS(.v14)],
    products: [
        .executable(name: "mlx-server", targets: ["mlx-server"]),
    ],
    dependencies: [
        .package(url: "https://github.com/ml-explore/mlx-swift-lm.git", exact: "3.33.0"),
        .package(url: "https://github.com/huggingface/swift-transformers.git", exact: "1.4.0"),
    ],
    targets: [
        .executableTarget(
            name: "mlx-server",
            dependencies: [
                .product(name: "MLXLLM", package: "mlx-swift-lm"),
                .product(name: "MLXLMCommon", package: "mlx-swift-lm"),
                .product(name: "MLXHuggingFace", package: "mlx-swift-lm"),
                .product(name: "Tokenizers", package: "swift-transformers"),
            ],
            path: "Sources/mlx-server"
        ),
    ],
    swiftLanguageModes: [.v5]
)
