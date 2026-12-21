# Uchqun (macOS)

Standalone Electron desktop app for local AI on Apple silicon Macs. It reuses
the Uchqun Plus licensing rules from the mobile app, but runs each engine as a
local OpenAI-compatible HTTP server spawned by the Electron main process.

## Engines

| Engine | Tier | Model format | Notes |
| --- | --- | --- | --- |
| `llama.cpp` (`llama-server`) | Free | GGUF file | Built from llama.cpp tag `b11960`. Metal on by default (`-ngl 99`). |
| `ik_llama.cpp` (`ik-llama-server`) | Plus | GGUF file | Built from commit `89bba35c8841618502b2be8273fb5265b405aca1`. Metal build, default `-ngl 0` (optimized CPU kernels) because Metal in the ik fork is inherited from upstream. |
| `MLX` (`mlx-server`) | Plus | MLX model folder | Swift executable using `mlx-swift-lm 3.33.0`, Apple silicon only. |

Common flags for GGUF engines: `-m <model> --host 127.0.0.1 --port <free> -c 4096 -t <threads> -ngl <layers> --jinja -a uchqun-local`.
MLX helper: `--model <dir> --host 127.0.0.1 --port <port>`.

The app polls `GET /health` until the engine is ready (up to 180 s), then sends
chat requests to `POST /v1/chat/completions` with `stream: true` and forwards
SSE tokens to the renderer.

## Plus gating

- `ikllamacpp` and `mlx` are Plus engines.
- License keys are Ed25519-signed: `base64url(payloadJSON).base64url(signature)`,
  payload `{v: 1, email, plan: "plus", exp?: ISO date}`.
- The public key is loaded from `UCHQUN_PLUS_PUBLIC_KEY` or
  `Resources/config/plus-public-key.pem` (source: `desktop/config/plus-public-key.pem`).
- The main process rejects Plus engine loads with `PLUS_REQUIRED` when Plus is
  not active; the renderer shows the Plus dialog as the first line of UX.
- Unpacked development builds accept `UCHQUN_PLUS_DEV_UNLOCK=1`. Packaged builds
  ignore it.

See `config/README.md` for key generation and signing commands.

## Requirements

- macOS 14+ on Apple silicon (arm64)
- Xcode with the Metal toolchain (build time)
- CMake and Git (build time)
- Node.js 22+ and Yarn 1.x

## Build engines

Native binaries are not stored in Git. Build them on an Apple silicon Mac:

```bash
bash desktop/engines/build-engines.sh
```

This writes `llama-server`, `ik-llama-server`, `mlx-server` and the
`mlx-swift_Cmlx.bundle` Metal resources into `desktop/resources/engines/`.
`engines/mlx` is built with `xcodebuild` because plain `swift build` does not
compile the Metal shaders that mlx-swift needs at runtime.

## Develop, test, package

```bash
cd desktop
yarn install
yarn typecheck
yarn build
yarn test
yarn start          # unpacked Electron run
yarn dist:mac       # unsigned dmg + zip for arm64 in desktop/release
```

The Node test suite runs on any OS with a fake engine server and covers license
verification, model validation, engine gating, argument construction, streaming
chat, stop, engine switching and startup failures. The real native engines and
the macOS package are built and exercised only on macOS (see
`.github/workflows/desktop.yml`, runner `macos-26`).

## Security notes

- Renderer runs with `contextIsolation: true`, `nodeIntegration: false`,
  `sandbox: true`; the preload script is bundled and exposes a small typed API.
- A strict CSP is set in `index.html`; navigation and new windows are denied.
- Engine binaries run as child processes bound to `127.0.0.1` with a random
  free port and are killed when unloaded or when the app quits.
- CI artifacts are unsigned. Sign and notarize with an Apple Developer ID
  before distributing outside your own machine.
