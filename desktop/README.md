# Uchqun (desktop)

Standalone Electron desktop app for local AI on Windows and Apple silicon Macs.
It reuses the Uchqun Plus licensing rules from the mobile app, but runs each
engine as a local OpenAI-compatible HTTP server spawned by the Electron main
process.

## Engines

| Engine | Tier | Platforms | Model format | Notes |
| --- | --- | --- | --- | --- |
| `llama.cpp` (`llama-server`) | Free | Windows, macOS | GGUF file | Built from llama.cpp tag `b11960`. Metal on macOS (`-ngl 99`), CPU on Windows. |
| `ik_llama.cpp` (`ik-llama-server`) | Plus | Windows, macOS | GGUF file | Built from commit `89bba35c8841618502b2be8273fb5265b405aca1`. Default `-ngl 0` (optimized CPU kernels) on both platforms. |
| `NanoAttention` (`nano`) | Plus | Apple silicon Macs, macOS 15+ | MLX model folder | Prebuilt CLI from `justrach/nanoattention` v0.3.92 (Zig + Metal). Replaces the old `mlx-server` helper. |

On Windows the engine binaries are `llama-server.exe` and `ik-llama-server.exe`.
On macOS they are `llama-server`, `ik-llama-server` and `nano`.

Common flags for GGUF engines: `-m <model> --host 127.0.0.1 --port <free> -c 4096 -t <threads> -ngl <layers> --jinja -a uchqun-local`.
NanoAttention is a CLI engine, not an HTTP server. Each chat runs
`nano run <model-dir> --stats --context <ctx> --max-tokens <n> --temperature <t> --top-p <p> --top-k <k> [--system <text>]`
with the prompt on standard input and streams reply text from standard output.
It reads MLX checkpoint folders, but only these `model_type` families:
`lfm3`, `lfm2`, `qwen3_5`, `qwen3_5_text`, `qwen4_moe`, `qwen4_moe_text`, `nanbeige`, `inkling2_loop`.
Other MLX models (for example SmolLM or Qwen2.5) are rejected when added.
NanoAttention loads the model for each message (one process per chat request),
so the first token is slower than a resident server.

The app polls `GET /health` until the engine is ready (up to 180 s), then sends
chat requests to `POST /v1/chat/completions` with `stream: true` and forwards
SSE tokens to the renderer.

## Plus gating

- `ikllamacpp` and `nano` are Plus engines.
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

- Windows 10/11 x64 with Visual Studio 2022 (C++ workload), CMake and Git to
  build the native engines
- macOS 15+ on Apple silicon (arm64) with Xcode and the Metal toolchain to build
  the native engines and the macOS package (the NanoAttention binary needs macOS 15+)
- Node.js 22+ and Yarn 1.x

## Build engines

Native binaries are not stored in Git. Build them on the target platform:

Windows (PowerShell):

```powershell
pwsh desktop/engines/build-engines-win.ps1
```

This writes `llama-server.exe` and `ik-llama-server.exe` (CPU builds, static
MSVC runtime) into `desktop/resources/engines/`.

macOS (Apple silicon):

```bash
bash desktop/engines/build-engines.sh
```

This writes `llama-server`, `ik-llama-server` and `nano` into
`desktop/resources/engines/`. `nano` is the prebuilt NanoAttention v0.3.92
release binary, downloaded from GitHub (`nano-aarch64-macos.tar.gz`).

## Develop, test, package

```bash
cd desktop
yarn install
yarn typecheck
yarn build
yarn test
yarn start          # unpacked Electron run
yarn dist:mac       # unsigned dmg + zip for arm64 in desktop/release
yarn dist:win       # unsigned NSIS installer + portable exe for x64 in desktop/release
```

The Node test suite runs on any OS with a fake engine server and covers license
verification, model validation, engine gating, argument construction, streaming
chat, stop, engine switching and startup failures. The real native engines and
the installers are built and exercised in CI (`.github/workflows/desktop.yml`):
macOS on `macos-26`, Windows on `windows-latest`.

## Security notes

- Renderer runs with `contextIsolation: true`, `nodeIntegration: false`,
  `sandbox: true`; the preload script is bundled and exposes a small typed API.
- A strict CSP is set in `index.html`; navigation and new windows are denied.
- Engine binaries run as child processes bound to `127.0.0.1` with a random
  free port and are killed when unloaded or when the app quits.
- CI artifacts are unsigned. Sign the Windows installer and notarize the macOS
  app before distributing outside your own machine.
