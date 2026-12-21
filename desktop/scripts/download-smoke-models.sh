#!/usr/bin/env bash
# Downloads tiny models for the macOS engine smoke benchmark.
#   MLX:  mlx-community/Qwen2.5-0.5B-Instruct-4bit (~265 MB)
#   GGUF: bartowski/Qwen2.5-0.5B-Instruct-GGUF Q4_K_M (~379 MB)
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
OUT_DIR="${1:-$SCRIPT_DIR/../.smoke-models}"
MLX_DIR="$OUT_DIR/mlx"
GGUF_DIR="$OUT_DIR/gguf"
MLX_BASE="https://huggingface.co/mlx-community/Qwen2.5-0.5B-Instruct-4bit/resolve/main"
GGUF_URL="https://huggingface.co/bartowski/Qwen2.5-0.5B-Instruct-GGUF/resolve/main/Qwen2.5-0.5B-Instruct-Q4_K_M.gguf"

mkdir -p "$MLX_DIR" "$GGUF_DIR"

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

for file in \
  added_tokens.json \
  config.json \
  merges.txt \
  model.safetensors \
  model.safetensors.index.json \
  special_tokens_map.json \
  tokenizer.json \
  tokenizer_config.json \
  vocab.json; do
  download "$MLX_BASE/$file" "$MLX_DIR/$file"
done

download "$GGUF_URL" "$GGUF_DIR/Qwen2.5-0.5B-Instruct-Q4_K_M.gguf"

du -sh "$MLX_DIR" "$GGUF_DIR"
