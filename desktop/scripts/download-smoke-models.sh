#!/usr/bin/env bash
# Downloads tiny models for the macOS engine smoke benchmark.
#   GGUF: bartowski/Qwen2.5-0.5B-Instruct-GGUF Q4_K_M (~379 MB)
#   GGUF: MaziyarPanahi/SmolLM-135M-Instruct-GGUF Q4_K_M (~105 MB)
# NanoAttention is not part of this smoke run: it only loads specific model
# families (LFM3, LFM2, Qwen3.5, Qwen4 MoE, Nanbeige, Inkling), not SmolLM.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
OUT_DIR="${1:-$SCRIPT_DIR/../.smoke-models}"
GGUF_DIR="$OUT_DIR/gguf"
GGUF_URL="https://huggingface.co/bartowski/Qwen2.5-0.5B-Instruct-GGUF/resolve/main/Qwen2.5-0.5B-Instruct-Q4_K_M.gguf"
SMOLLM_GGUF_URL="https://huggingface.co/MaziyarPanahi/SmolLM-135M-Instruct-GGUF/resolve/main/SmolLM-135M-Instruct.Q4_K_M.gguf"

mkdir -p "$GGUF_DIR"

download() {
  local url="$1"
  local dest="$2"
  if [[ -s "$dest" ]]; then
    echo "cached: $dest"
    return
  fi
  echo "downloading: $url"
  curl -fL --retry 4 --retry-delay 2 --retry-all-errors -o "$dest.part" "$url"
  mv "$dest.part" "$dest"
}

download "$GGUF_URL" "$GGUF_DIR/Qwen2.5-0.5B-Instruct-Q4_K_M.gguf"
download "$SMOLLM_GGUF_URL" "$GGUF_DIR/SmolLM-135M-Instruct.Q4_K_M.gguf"

du -sh "$GGUF_DIR"
