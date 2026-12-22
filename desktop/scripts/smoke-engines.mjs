import {appendFileSync, existsSync, statSync} from 'node:fs';
import * as path from 'node:path';
import {execFileSync} from 'node:child_process';
import {createRequire} from 'node:module';
import {fileURLToPath} from 'node:url';

const require = createRequire(import.meta.url);
const {EngineManager} = require('../dist/main/engineManager.js');

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const desktopDir = path.resolve(scriptDir, '..');
const engineRoot = path.resolve(
  process.env.UCHQUN_SMOKE_ENGINE_DIR ||
    path.join(desktopDir, 'resources', 'engines'),
);
const ggufPath = path.resolve(
  process.env.UCHQUN_SMOKE_GGUF ||
    path.join(
      desktopDir,
      '.smoke-models',
      'gguf',
      'Qwen2.5-0.5B-Instruct-Q4_K_M.gguf',
    ),
);
const smolGgufPath = path.resolve(
  process.env.UCHQUN_SMOKE_SMOLLM_GGUF ||
    path.join(
      desktopDir,
      '.smoke-models',
      'gguf',
      'SmolLM-135M-Instruct.Q4_K_M.gguf',
    ),
);
const mlxDir = path.resolve(
  process.env.UCHQUN_SMOKE_MLX_DIR ||
    path.join(desktopDir, '.smoke-models', 'mlx'),
);

const PROMPT = 'Count from 1 to 100, separated by commas.';
const PARAMS = {temperature: 0, topP: 1, topK: 40};
const WARMUP_MAX_TOKENS = 8;
const BENCH_MAX_TOKENS = 64;

const now = new Date().toISOString();
const ggufModel = {
  id: 'smoke-gguf',
  name: 'Qwen2.5-0.5B-Instruct-Q4_K_M',
  path: ggufPath,
  kind: 'gguf',
  size: existsSync(ggufPath) ? statSync(ggufPath).size : 0,
  addedAt: now,
};
const smolGgufModel = {
  id: 'smoke-gguf-smollm',
  name: 'SmolLM-135M-Instruct-Q4_K_M',
  path: smolGgufPath,
  kind: 'gguf',
  size: existsSync(smolGgufPath) ? statSync(smolGgufPath).size : 0,
  addedAt: now,
};
const mlxModel = {
  id: 'smoke-mlx',
  name: 'SmolLM-135M-Instruct-4bit',
  path: mlxDir,
  kind: 'mlx',
  size: 0,
  addedAt: now,
};

const machineInfo = () => {
  const read = (cmd, args) => {
    try {
      return execFileSync(cmd, args, {encoding: 'utf8'}).trim();
    } catch {
      return '';
    }
  };
  return {
    arch: read('uname', ['-m']),
    cpu: read('sysctl', ['-n', 'machdep.cpu.brand_string']),
    memoryGb: (
      Number(read('sysctl', ['-n', 'hw.memsize']) || 0) /
      (1024 * 1024 * 1024)
    ).toFixed(1),
  };
};

const round = value => Math.round(value * 100) / 100;

async function generate(manager, maxTokens) {
  let chunks = 0;
  let chars = 0;
  let firstTokenAt = null;
  const startedAt = performance.now();
  const result = await manager.chat(
    {messages: [{role: 'user', content: PROMPT}], params: {...PARAMS, maxTokens}},
    token => {
      if (!token) {
        return;
      }
      if (firstTokenAt === null) {
        firstTokenAt = performance.now();
      }
      chunks += 1;
      chars += token.length;
    },
  );
  const finishedAt = performance.now();
  return {
    text: result.text,
    finishReason: result.finishReason,
    chunks,
    chars,
    firstTokenAt,
    startedAt,
    finishedAt,
  };
}

async function benchmarkEngine(manager, engineId, label, model, options) {
  const loadStartedAt = performance.now();
  await manager.loadModel({engineId, model, options});
  const loadMs = performance.now() - loadStartedAt;

  const warmup = await generate(manager, WARMUP_MAX_TOKENS);
  console.log(
    `${engineId} warmup: chunks=${warmup.chunks} chars=${warmup.chars} ` +
      `finish=${warmup.finishReason} text=${JSON.stringify(warmup.text.slice(0, 60))}`,
  );
  if (!warmup.text.trim() && warmup.chunks === 0) {
    throw new Error(`${engineId}: warmup returned no streamed text`);
  }

  const run = await generate(manager, BENCH_MAX_TOKENS);
  if (!run.text.trim()) {
    throw new Error(
      `${engineId}: benchmark returned empty text (chunks=${run.chunks} finish=${run.finishReason})`,
    );
  }
  if (run.chunks < 2) {
    throw new Error(
      `${engineId}: expected streamed tokens, got ${run.chunks} chunk(s)`,
    );
  }

  const totalMs = run.finishedAt - run.startedAt;
  const firstTokenMs =
    run.firstTokenAt === null ? totalMs : run.firstTokenAt - run.startedAt;
  const decodeMs = Math.max(1, run.finishedAt - run.firstTokenAt);
  const decodeChunks = Math.max(1, run.chunks - 1);
  const decodeChunksPerSec = decodeChunks / (decodeMs / 1000);
  const endToEndChunksPerSec = run.chunks / (totalMs / 1000);

  return {
    engineId,
    label,
    model: model.name,
    loadMs: Math.round(loadMs),
    chunks: run.chunks,
    chars: run.chars,
    firstTokenMs: Math.round(firstTokenMs),
    totalMs: Math.round(totalMs),
    decodeChunksPerSec: round(decodeChunksPerSec),
    endToEndChunksPerSec: round(endToEndChunksPerSec),
    finishReason: run.finishReason,
    sample: run.text.replace(/\s+/g, ' ').trim().slice(0, 80),
  };
}

async function main() {
  if (process.platform !== 'darwin' || process.arch !== 'arm64') {
    throw new Error(
      `smoke benchmark must run on Apple silicon macOS (got ${process.platform}/${process.arch})`,
    );
  }
  for (const [label, target] of [
    ['engine directory', engineRoot],
    ['GGUF model', ggufPath],
    ['SmolLM GGUF model', smolGgufPath],
    ['MLX model directory', mlxDir],
  ]) {
    if (!existsSync(target)) {
      throw new Error(`${label} not found: ${target}`);
    }
  }

  const info = machineInfo();
  console.log(
    `Machine: arch=${info.arch} cpu="${info.cpu}" memory=${info.memoryGb}GB`,
  );
  console.log(
    `Models: gguf=${path.basename(ggufPath)} smollm_gguf=${path.basename(smolGgufPath)} mlx=${path.basename(mlxDir)}`,
  );

  const manager = new EngineManager({
    engineRoot,
    platform: 'darwin',
    arch: 'arm64',
    // Smoke test unlocks Plus engines explicitly; gating is covered by unit tests.
    canUseEngine: () => true,
    healthTimeoutMs: 300_000,
    onLog: line => {
      if (process.env.UCHQUN_SMOKE_VERBOSE === '1') {
        console.log(`[engine] ${line}`);
      }
    },
  });

  const jobs = [
    {
      engineId: 'llamacpp',
      label: 'llamacpp (Metal)',
      model: ggufModel,
      options: {ctxSize: 1024, gpuLayers: 99},
    },
    {
      engineId: 'ikllamacpp',
      label: 'ikllamacpp (CPU)',
      model: ggufModel,
      options: {ctxSize: 1024, gpuLayers: 0},
    },
    {
      engineId: 'llamacpp',
      label: 'llamacpp (Metal)',
      model: smolGgufModel,
      options: {ctxSize: 1024, gpuLayers: 99},
    },
    {
      engineId: 'llamacpp',
      label: 'llamacpp (CPU)',
      model: smolGgufModel,
      options: {ctxSize: 1024, gpuLayers: 0},
    },
    {
      engineId: 'ikllamacpp',
      label: 'ikllamacpp (CPU)',
      model: smolGgufModel,
      options: {ctxSize: 1024, gpuLayers: 0},
    },
    {
      engineId: 'mlx',
      label: 'mlx (Metal)',
      model: mlxModel,
      options: {},
    },
  ];

  const results = [];
  const failures = [];
  try {
    for (const job of jobs) {
      try {
        const result = await benchmarkEngine(
          manager,
          job.engineId,
          job.label || job.engineId,
          job.model,
          job.options,
        );
        results.push(result);
        console.log(
          `SMOKE_RESULT ${result.engineId} load_ms=${result.loadMs} ` +
            `first_token_ms=${result.firstTokenMs} tokens=${result.chunks} ` +
            `total_ms=${result.totalMs} decode_tok_s=${result.decodeChunksPerSec} ` +
            `e2e_tok_s=${result.endToEndChunksPerSec} finish=${result.finishReason}`,
        );
        console.log(`  sample: ${result.sample}`);
      } catch (error) {
        const label = job.label || job.engineId;
        failures.push({engineId: label, message: String(error)});
        console.error(`SMOKE_FAIL ${label}: ${error}`);
        console.error(`--- ${label} logs tail ---`);
        console.error(manager.logsTail());
      } finally {
        await manager.unloadModel().catch(() => {});
      }
    }
  } finally {
    await manager.dispose().catch(() => {});
  }

  if (results.length > 0) {
    const lines = [
      '### Uchqun native engine smoke benchmark',
      '',
      `Machine: ${info.cpu || info.arch}, ${info.memoryGb} GB RAM (${info.arch})`,
      '',
      '| Engine | Model | Load (s) | First token (ms) | Tokens | Decode (tok/s) | End-to-end (tok/s) |',
      '| --- | --- | ---: | ---: | ---: | ---: | ---: |',
      ...results.map(
        r =>
                    `| ${r.label} | ${r.model} | ${(r.loadMs / 1000).toFixed(2)} | ` +
            `${r.firstTokenMs} | ${r.chunks} | ${r.decodeChunksPerSec} | ${r.endToEndChunksPerSec} |`,
      ),
      '',
      'Tokens are counted from streamed chunks. Decode speed excludes the first-token wait.',
      '',
    ];
    const summary = lines.join('\n');
    if (process.env.GITHUB_STEP_SUMMARY) {
      appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary + '\n');
    }
    console.log(summary);
  }

  if (failures.length > 0) {
    throw new Error(
      `engine smoke benchmark failed: ${failures
        .map(failure => failure.engineId)
        .join(', ')}`,
    );
  }
}

main()
  .then(() => process.exit(0))
  .catch(error => {
    console.error(String(error));
    process.exit(1);
  });
