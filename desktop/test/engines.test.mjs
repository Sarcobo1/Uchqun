import test from 'node:test';
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import * as path from 'node:path';
import {createRequire} from 'node:module';
import {fileURLToPath} from 'node:url';

const require = createRequire(import.meta.url);
const {EngineManager} = require('../dist/main/engineManager.js');

const testDir = path.dirname(fileURLToPath(import.meta.url));
const fakeScript = path.join(testDir, 'fake-engine-server.mjs');
const fakeNanoScript = path.join(testDir, 'fake-nano.mjs');

const PARAMS = {temperature: 0.5, topP: 0.9, topK: 30, maxTokens: 256};
const USER_MESSAGE = [{role: 'user', content: 'hi'}];

const makeHarness = t => {
  const root = mkdtempSync(path.join(tmpdir(), 'uchqun-engine-test-'));
  const engineRoot = path.join(root, 'engines');
  mkdirSync(engineRoot, {recursive: true});

  const ggufPath = path.join(root, 'tiny.gguf');
  writeFileSync(ggufPath, 'GGUF-FAKE');
  const mlxDir = path.join(root, 'mlx-model');
  mkdirSync(mlxDir);
  writeFileSync(
    path.join(mlxDir, 'config.json'),
    JSON.stringify({model_type: 'lfm3'}),
  );
  writeFileSync(path.join(mlxDir, 'model.safetensors'), 'fake');
  writeFileSync(path.join(mlxDir, 'tokenizer.json'), '{}');

  const now = new Date().toISOString();
  const ggufModel = {
    id: 'model-gguf',
    name: 'tiny',
    path: ggufPath,
    kind: 'gguf',
    size: 10,
    addedAt: now,
  };
  const mlxModel = {
    id: 'model-mlx',
    name: 'mlx-model',
    path: mlxDir,
    kind: 'mlx',
    size: 20,
    addedAt: now,
  };

  const harness = {
    root,
    engineRoot,
    ggufModel,
    mlxModel,
    argsFile: path.join(root, 'args.json'),
    requestFile: path.join(root, 'request.json'),
    logs: [],
    managers: [],
  };
  t.after(async () => {
    for (const manager of harness.managers) {
      await manager.dispose().catch(() => {});
    }
    rmSync(root, {recursive: true, force: true});
  });

  harness.create = (options = {}) => {
    const env = {...process.env};
    delete env.FAKE_ENGINE_MODE;
    delete env.UCHQUN_LLAMA_BIN;
    delete env.UCHQUN_IK_LLAMA_BIN;
    delete env.UCHQUN_NANO_BIN;
    Object.assign(
      env,
      options.noBinaryOverride
        ? {}
        : {
            UCHQUN_LLAMA_BIN: fakeScript,
            UCHQUN_IK_LLAMA_BIN: fakeScript,
            UCHQUN_NANO_BIN: fakeNanoScript,
          },
      {
        FAKE_ENGINE_ARGS_FILE: harness.argsFile,
        FAKE_ENGINE_REQUEST_FILE: harness.requestFile,
        ...(options.env || {}),
      },
    );
    const manager = new EngineManager({
      engineRoot,
      platform: options.platform ?? 'darwin',
      arch: options.arch ?? 'arm64',
      env,
      canUseEngine: options.canUseEngine,
      onLog: line => harness.logs.push(line),
      healthTimeoutMs: options.healthTimeoutMs ?? 15000,
    });
    harness.managers.push(manager);
    return manager;
  };

  return harness;
};

const readJson = file => JSON.parse(readFileSync(file, 'utf8'));
const argValue = (args, flag) => args[args.indexOf(flag) + 1];

test('listEngines reports gating, support and binary availability', t => {
  const h = makeHarness(t);
  const manager = h.create({platform: 'win32', arch: 'x64'});
  const free = manager.listEngines(false);
  const llama = free.find(engine => engine.id === 'llamacpp');
  const ik = free.find(engine => engine.id === 'ikllamacpp');
  const nano = free.find(engine => engine.id === 'nano');

  assert.equal(llama.supported, true);
  assert.equal(llama.available, true);
  assert.equal(llama.locked, false);
  assert.equal(ik.locked, true);
  assert.equal(ik.available, true);
  assert.equal(nano.locked, true);
  assert.equal(nano.supported, false);
  assert.equal(nano.available, false);
  assert.match(nano.reason, /Apple silicon/);

  const plus = manager.listEngines(true);
  assert.equal(plus.find(engine => engine.id === 'ikllamacpp').locked, false);
  assert.equal(plus.find(engine => engine.id === 'nano').locked, false);

  const noBinary = h.create({
    platform: 'darwin',
    env: {UCHQUN_LLAMA_BIN: '/definitely/missing/llama-server'},
  });
  const llamaMissing = noBinary
    .listEngines(false)
    .find(engine => engine.id === 'llamacpp');
  assert.equal(llamaMissing.available, false);
  assert.match(llamaMissing.reason, /not found/);
});

test('Windows uses .exe engine binaries and Linux is unsupported', t => {
  const h = makeHarness(t);
  const windows = h.create({
    platform: 'win32',
    arch: 'x64',
    noBinaryOverride: true,
  });
  const winLlama = windows
    .listEngines(false)
    .find(engine => engine.id === 'llamacpp');
  const winIk = windows
    .listEngines(false)
    .find(engine => engine.id === 'ikllamacpp');
  assert.match(winLlama.binaryPath, /llama-server\.exe$/);
  assert.match(winIk.binaryPath, /ik-llama-server\.exe$/);
  assert.equal(
    windows.listEngines(false).find(engine => engine.id === 'nano').supported,
    false,
  );

  const linux = h.create({platform: 'linux', arch: 'x64'});
  for (const engine of linux.listEngines(false)) {
    assert.equal(engine.supported, false);
    if (engine.id === 'nano') {
      assert.match(engine.reason, /Apple silicon/);
    } else {
      assert.match(engine.reason, /macOS and Windows/);
    }
  }
});

test('loadModel rejects Plus engines with PLUS_REQUIRED when locked', async t => {
  const h = makeHarness(t);
  const manager = h.create({canUseEngine: engine => !engine.premium});

  await assert.rejects(
    () =>
      manager.loadModel({engineId: 'ikllamacpp', model: h.ggufModel}),
    /PLUS_REQUIRED/,
  );
  await assert.rejects(
    () => manager.loadModel({engineId: 'nano', model: h.mlxModel}),
    /PLUS_REQUIRED/,
  );
  assert.equal(existsSync(h.argsFile), false);
  assert.equal(manager.getLoaded().loaded, false);
});

test('loadModel enforces model kind, platform and binary checks', async t => {
  const h = makeHarness(t);
  const manager = h.create({canUseEngine: () => true});

  await assert.rejects(
    () => manager.loadModel({engineId: 'llamacpp', model: h.mlxModel}),
    /MODEL_MISMATCH/,
  );
  await assert.rejects(
    () => manager.loadModel({engineId: 'nano', model: h.ggufModel}),
    /MODEL_MISMATCH/,
  );
  await assert.rejects(
    () =>
      manager.loadModel({engineId: 'unknown', model: h.ggufModel}),
    /ENGINE_UNAVAILABLE/,
  );

  const notApple = h.create({
    platform: 'win32',
    arch: 'x64',
    canUseEngine: () => true,
  });
  await assert.rejects(
    () => notApple.loadModel({engineId: 'nano', model: h.mlxModel}),
    /Apple silicon/,
  );

  const missing = h.create({
    canUseEngine: () => true,
    env: {UCHQUN_LLAMA_BIN: '/definitely/missing/llama-server'},
  });
  await assert.rejects(
    () => missing.loadModel({engineId: 'llamacpp', model: h.ggufModel}),
    /ENGINE_UNAVAILABLE/,
  );

  const missingModel = h.create({canUseEngine: () => true});
  await assert.rejects(
    () =>
      missingModel.loadModel({
        engineId: 'llamacpp',
        model: {...h.ggufModel, path: path.join(h.root, 'gone.gguf')},
      }),
    /MODEL_MISSING/,
  );
});

test('llama.cpp free engine starts, streams tokens and records request', async t => {
  const h = makeHarness(t);
  const manager = h.create({canUseEngine: () => true});

  const loaded = await manager.loadModel({
    engineId: 'llamacpp',
    model: h.ggufModel,
  });
  assert.equal(loaded.loaded, true);
  assert.equal(loaded.engineId, 'llamacpp');
  assert.equal(loaded.modelId, h.ggufModel.id);
  assert.ok(loaded.port > 0);
  assert.equal(manager.getLoaded().engineId, 'llamacpp');

  const recorded = readJson(h.argsFile);
  assert.equal(argValue(recorded.args, '-m'), h.ggufModel.path);
  assert.equal(argValue(recorded.args, '--host'), '127.0.0.1');
  assert.equal(argValue(recorded.args, '--port'), String(loaded.port));
  assert.equal(argValue(recorded.args, '-c'), '4096');
  assert.equal(argValue(recorded.args, '-ngl'), '99');
  assert.equal(argValue(recorded.args, '-a'), 'uchqun-local');
  assert.ok(recorded.args.includes('--jinja'));

  const tokens = [];
  const result = await manager.chat(
    {messages: USER_MESSAGE, params: PARAMS},
    token => tokens.push(token),
  );
  assert.equal(result.text, 'Hello, local world!');
  assert.equal(result.finishReason, 'stop');
  assert.equal(tokens.join(''), result.text);
  assert.ok(tokens.length >= 3);

  const body = readJson(h.requestFile);
  assert.equal(body.stream, true);
  assert.equal(body.model, 'uchqun-local');
  assert.equal(body.temperature, PARAMS.temperature);
  assert.equal(body.top_p, PARAMS.topP);
  assert.equal(body.top_k, PARAMS.topK);
  assert.equal(body.max_tokens, PARAMS.maxTokens);
  assert.deepEqual(body.messages, USER_MESSAGE);

  const unloaded = await manager.unloadModel();
  assert.equal(unloaded.loaded, false);
  await assert.rejects(
    () => manager.chat({messages: USER_MESSAGE, params: PARAMS}, () => {}),
    /NO_MODEL/,
  );
});

test('ik_llama.cpp uses CPU by default (-ngl 0) and NanoAttention runs its CLI', async t => {
  const h = makeHarness(t);
  const manager = h.create({canUseEngine: () => true});

  await manager.loadModel({engineId: 'llamacpp', model: h.ggufModel});
  let recorded = readJson(h.argsFile);
  assert.equal(argValue(recorded.args, '-ngl'), '99');

  await manager.loadModel({engineId: 'ikllamacpp', model: h.ggufModel});
  recorded = readJson(h.argsFile);
  assert.equal(argValue(recorded.args, '-m'), h.ggufModel.path);
  assert.equal(argValue(recorded.args, '-ngl'), '0');
  assert.equal(argValue(recorded.args, '-a'), 'uchqun-local');
  assert.ok(recorded.args.includes('--jinja'));
  assert.equal(manager.getLoaded().engineId, 'ikllamacpp');

  const nanoLoaded = await manager.loadModel({
    engineId: 'nano',
    model: h.mlxModel,
  });
  assert.equal(nanoLoaded.engineId, 'nano');
  assert.equal(nanoLoaded.modelId, h.mlxModel.id);
  const cached = await manager.loadModel({
    engineId: 'nano',
    model: h.mlxModel,
  });
  assert.equal(cached.engineId, 'nano');

  const nanoTokens = [];
  const result = await manager.chat(
    {messages: USER_MESSAGE, params: PARAMS},
    token => nanoTokens.push(token),
  );
  assert.equal(result.text, 'Hello, local world!');
  assert.equal(result.finishReason, 'stop');
  assert.equal(nanoTokens.join(''), result.text);

  recorded = readJson(h.argsFile);
  assert.equal(recorded.args[0], 'run');
  assert.equal(recorded.args[1], h.mlxModel.path);
  assert.equal(argValue(recorded.args, '--context'), '4096');
  assert.equal(argValue(recorded.args, '--max-tokens'), String(PARAMS.maxTokens));
  assert.equal(argValue(recorded.args, '--temperature'), String(PARAMS.temperature));
  assert.equal(readJson(h.requestFile).prompt, 'hi');
});

test('Plus gating switches on and off at load time', async t => {
  const h = makeHarness(t);
  let unlocked = false;
  const manager = h.create({
    canUseEngine: engine => !engine.premium || unlocked,
  });

  await assert.rejects(
    () => manager.loadModel({engineId: 'ikllamacpp', model: h.ggufModel}),
    /PLUS_REQUIRED/,
  );
  unlocked = true;
  const loaded = await manager.loadModel({
    engineId: 'ikllamacpp',
    model: h.ggufModel,
  });
  assert.equal(loaded.engineId, 'ikllamacpp');
  await manager.unloadModel();

  unlocked = false;
  await assert.rejects(
    () => manager.loadModel({engineId: 'ikllamacpp', model: h.ggufModel}),
    /PLUS_REQUIRED/,
  );
});

test('chat streams then stops on stopChat and accepts the next request', async t => {
  const h = makeHarness(t);
  const manager = h.create({canUseEngine: () => true});
  await manager.loadModel({engineId: 'llamacpp', model: h.ggufModel});

  const tokens = [];
  const startedAt = Date.now();
  const result = await manager.chat(
    {messages: [{role: 'user', content: 'slow please'}], params: PARAMS},
    token => {
      tokens.push(token);
      if (tokens.length === 1) {
        manager.stopChat();
      }
    },
  );
  const elapsed = Date.now() - startedAt;
  assert.equal(result.finishReason, 'stopped');
  assert.ok(result.text.startsWith('slow'));
  assert.ok(tokens.length < 10, `got too many tokens: ${tokens.length}`);
  assert.ok(elapsed < 3000, `stop took too long: ${elapsed}ms`);
  assert.equal(tokens.join(''), result.text);

  const next = await manager.chat(
    {messages: USER_MESSAGE, params: PARAMS},
    () => {},
  );
  assert.equal(next.text, 'Hello, local world!');
  assert.equal(next.finishReason, 'stop');
});

test('a second chat while streaming is rejected as BUSY', async t => {
  const h = makeHarness(t);
  const manager = h.create({canUseEngine: () => true});
  await manager.loadModel({engineId: 'llamacpp', model: h.ggufModel});

  let busyError = null;
  let triggered = false;
  const first = await manager.chat(
    {messages: [{role: 'user', content: 'slow'}], params: PARAMS},
    () => {
      if (triggered) {
        return;
      }
      triggered = true;
      manager
        .chat({messages: USER_MESSAGE, params: PARAMS}, () => {})
        .catch(error => {
          busyError = error;
        })
        .finally(() => manager.stopChat());
    },
  );
  assert.equal(triggered, true);
  assert.equal(first.finishReason, 'stopped');
  assert.match(String(busyError), /BUSY/);
});

test('engine error responses and chat error mode surface ENGINE_ERROR', async t => {
  const h = makeHarness(t);
  const failing = h.create({
    canUseEngine: () => true,
    env: {FAKE_ENGINE_MODE: 'chat-error'},
  });
  await failing.loadModel({engineId: 'llamacpp', model: h.ggufModel});
  await assert.rejects(
    () => failing.chat({messages: USER_MESSAGE, params: PARAMS}, () => {}),
    /ENGINE_ERROR/,
  );
});

test('engine start failure and health timeout are reported with logs', async t => {
  const h = makeHarness(t);
  const crashing = h.create({
    canUseEngine: () => true,
    env: {FAKE_ENGINE_MODE: 'exit'},
  });
  await assert.rejects(
    () => crashing.loadModel({engineId: 'llamacpp', model: h.ggufModel}),
    error =>
      /ENGINE_START_FAILED/.test(error.message) &&
      /exited with code 3/.test(error.message),
  );

  const stuck = h.create({
    canUseEngine: () => true,
    healthTimeoutMs: 500,
    env: {FAKE_ENGINE_MODE: 'nohealth'},
  });
  const startedAt = Date.now();
  await assert.rejects(
    () => stuck.loadModel({engineId: 'llamacpp', model: h.ggufModel}),
    /ENGINE_START_TIMEOUT/,
  );
  assert.ok(Date.now() - startedAt < 5000);
  assert.equal(stuck.getLoaded().loaded, false);
});
