#!/usr/bin/env bash
# Builds the three macOS (Apple silicon) local engines used by Uchqun:
#   llama-server      llama.cpp (free tier, GGUF)
#   ik-llama-server   ik_llama.cpp (Plus tier, GGUF)
#   mlx-server        Swift MLX HTTP helper (Plus tier, MLX model folders)
#
# Run on an Apple silicon Mac with Xcode (Metal toolchain) and CMake installed.
set -euo pipefail

if [[ "$(uname -s)" != "Darwin" ]]; then
  echo "error: desktop engines must be built on macOS (Apple silicon)." >&2
  exit 1
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
OUTPUT_DIR="${UCHQUN_ENGINE_OUTPUT:-$SCRIPT_DIR/../resources/engines}"
WORK_DIR="${UCHQUN_ENGINE_WORK:-${TMPDIR:-/tmp}/uchqun-engines-build}"
LLAMA_TAG="${LLAMA_CPP_TAG:-b11960}"
IK_COMMIT="${IK_LLAMA_CPP_COMMIT:-89bba35c8841618502b2be8273fb5265b405aca1}"
JOBS="$(sysctl -n hw.ncpu 2>/dev/null || echo 4)"
ARCH="$(uname -m)"
DEPLOYMENT_TARGET="${MACOSX_DEPLOYMENT_TARGET:-14.0}"

if [[ "$ARCH" != "arm64" ]]; then
  echo "error: engines must be built on Apple silicon (uname -m = $ARCH)." >&2
  exit 1
fi
for tool in cmake git xcodebuild xcrun; do
  if ! command -v "$tool" >/dev/null 2>&1; then
    echo "error: $tool is required. Install Xcode and CMake first." >&2
    exit 1
  fi
done
if ! xcrun -sdk macosx metal --version >/dev/null 2>&1; then
  echo "error: Metal toolchain is missing. Run: xcodebuild -downloadComponent MetalToolchain" >&2
  exit 1
fi

mkdir -p "$OUTPUT_DIR" "$WORK_DIR"

copy_metallibs() {
  local build_dir="$1"
  find "$build_dir" -type f -name '*.metallib' -print0 | while IFS= read -r -d '' lib; do
    cp -f "$lib" "$OUTPUT_DIR/"
  done
}

find_binary() {
  local build_dir="$1"
  local name="$2"
  local found
  found="$(find "$build_dir" -type f -name "$name" | head -n 1 || true)"
  if [[ -z "$found" ]]; then
    echo "error: build did not produce $name in $build_dir" >&2
    exit 1
  fi
  printf '%s' "$found"
}

echo "==> Building llama.cpp $LLAMA_TAG (free engine)"
if [[ ! -d "$WORK_DIR/llama.cpp/.git" ]]; then
  git clone --depth 1 --branch "$LLAMA_TAG" \
    https://github.com/ggml-org/llama.cpp.git "$WORK_DIR/llama.cpp"
fi
LLAMA_BUILD="$WORK_DIR/llama.cpp/build"
cmake -S "$WORK_DIR/llama.cpp" -B "$LLAMA_BUILD" \
  -DCMAKE_BUILD_TYPE=Release \
  -DCMAKE_OSX_ARCHITECTURES=arm64 \
  -DCMAKE_OSX_DEPLOYMENT_TARGET="$DEPLOYMENT_TARGET" \
  -DGGML_NATIVE=OFF \
  -DGGML_METAL=ON \
  -DGGML_METAL_EMBED_LIBRARY=ON \
  -DBUILD_SHARED_LIBS=OFF \
  -DLLAMA_CURL=OFF \
  -DLLAMA_OPENSSL=OFF \
  -DLLAMA_BUILD_TESTS=OFF \
  -DLLAMA_BUILD_EXAMPLES=OFF \
  -DLLAMA_BUILD_TOOLS=ON \
  -DLLAMA_BUILD_SERVER=ON \
  -DLLAMA_BUILD_UI=OFF \
  -DLLAMA_USE_PREBUILT_UI=OFF
cmake --build "$LLAMA_BUILD" --config Release --target llama-server -j "$JOBS"
LLAMA_BIN="$(find_binary "$LLAMA_BUILD" llama-server)"
install -m 0755 "$LLAMA_BIN" "$OUTPUT_DIR/llama-server"
copy_metallibs "$LLAMA_BUILD"

echo "==> Building ik_llama.cpp $IK_COMMIT (Plus engine)"
if [[ ! -d "$WORK_DIR/ik_llama.cpp/.git" ]]; then
  git clone https://github.com/ikawrakow/ik_llama.cpp.git "$WORK_DIR/ik_llama.cpp"
fi
git -C "$WORK_DIR/ik_llama.cpp" fetch --depth 1 origin "$IK_COMMIT"
git -C "$WORK_DIR/ik_llama.cpp" checkout --detach FETCH_HEAD
IK_BUILD="$WORK_DIR/ik_llama.cpp/build"
cmake -S "$WORK_DIR/ik_llama.cpp" -B "$IK_BUILD" \
  -DCMAKE_BUILD_TYPE=Release \
  -DCMAKE_OSX_ARCHITECTURES=arm64 \
  -DCMAKE_OSX_DEPLOYMENT_TARGET="$DEPLOYMENT_TARGET" \
  -DGGML_NATIVE=OFF \
  -DGGML_METAL=ON \
  -DGGML_METAL_EMBED_LIBRARY=ON \
  -DBUILD_SHARED_LIBS=OFF \
  -DLLAMA_CURL=OFF \
  -DLLAMA_BUILD_TESTS=OFF \
  -DLLAMA_BUILD_EXAMPLES=ON \
  -DLLAMA_BUILD_SERVER=ON
cmake --build "$IK_BUILD" --config Release --target llama-server -j "$JOBS"
IK_BIN="$(find_binary "$IK_BUILD" llama-server)"
install -m 0755 "$IK_BIN" "$OUTPUT_DIR/ik-llama-server"
copy_metallibs "$IK_BUILD"

echo "==> Building MLX Swift helper (Plus engine)"
MLX_DERIVED="$WORK_DIR/mlx-derived"
(
  cd "$SCRIPT_DIR/mlx"
  xcodebuild \
    -scheme mlx-server \
    -configuration Release \
    -destination 'platform=macOS,arch=arm64' \
    -derivedDataPath "$MLX_DERIVED" \
    -skipPackagePluginValidation \
    -skipMacroValidation \
    build
)
MLX_PRODUCTS="$MLX_DERIVED/Build/Products/Release"
if [[ ! -x "$MLX_PRODUCTS/mlx-server" ]]; then
  MLX_FOUND="$(find "$MLX_DERIVED/Build/Products" -type f -name mlx-server | head -n 1 || true)"
  if [[ -n "$MLX_FOUND" ]]; then
    MLX_PRODUCTS="$(dirname "$MLX_FOUND")"
  fi
fi
if [[ ! -x "$MLX_PRODUCTS/mlx-server" ]]; then
  echo "error: mlx-server was not built in $MLX_DERIVED" >&2
  exit 1
fi
install -m 0755 "$MLX_PRODUCTS/mlx-server" "$OUTPUT_DIR/mlx-server"
# mlx-swift looks up its Metal library (default.metallib) inside the resource
# bundle that sits next to the executable, so ship it in the engine folder.
find "$MLX_PRODUCTS" -maxdepth 1 -type d -name '*.bundle' -print0 | while IFS= read -r -d '' bundle; do
  rm -rf "$OUTPUT_DIR/$(basename "$bundle")"
  cp -R "$bundle" "$OUTPUT_DIR/"
done

echo "==> Verifying engine binaries"
for name in llama-server ik-llama-server mlx-server; do
  if [[ ! -x "$OUTPUT_DIR/$name" ]]; then
    echo "error: missing built binary $OUTPUT_DIR/$name" >&2
    exit 1
  fi
done
"$OUTPUT_DIR/llama-server" --version || true
"$OUTPUT_DIR/ik-llama-server" --version || true
"$OUTPUT_DIR/mlx-server" --version
printf '==> Engines ready in %s\n' "$OUTPUT_DIR"
ls -lh "$OUTPUT_DIR"
