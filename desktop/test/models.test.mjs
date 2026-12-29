import test from 'node:test';
import assert from 'node:assert/strict';
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import * as path from 'node:path';
import {createRequire} from 'node:module';

const require = createRequire(import.meta.url);
const {
  ModelStore,
  validateGGUFFile,
  validateMLXDirectory,
} = require('../dist/main/models.js');

const tempDir = t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'uchqun-models-test-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  return dir;
};

const makeGGUF = (dir, name = 'tiny-model.gguf', content = 'GGUF-DATA') => {
  const file = path.join(dir, name);
  writeFileSync(file, content);
  return file;
};

const makeMLXDir = (dir, name = 'mlx-model') => {
  const modelDir = path.join(dir, name);
  mkdirSync(modelDir, {recursive: true});
  writeFileSync(
    path.join(modelDir, 'config.json'),
    JSON.stringify({model_type: 'lfm3', hidden_size: 64}),
  );
  writeFileSync(path.join(modelDir, 'model.safetensors'), 'weights');
  writeFileSync(path.join(modelDir, 'tokenizer.json'), '{}');
  return modelDir;
};

test('validateGGUFFile checks existence, type, extension and size', t => {
  const dir = tempDir(t);
  assert.match(validateGGUFFile(path.join(dir, 'nope.gguf')).error, /does not exist/);
  const folder = path.join(dir, 'folder.gguf');
  mkdirSync(folder);
  assert.match(validateGGUFFile(folder).error, /Select a GGUF/);
  const wrongExt = path.join(dir, 'model.bin');
  writeFileSync(wrongExt, 'data');
  assert.match(validateGGUFFile(wrongExt).error, /\.gguf/);
  const empty = path.join(dir, 'empty.gguf');
  writeFileSync(empty, '');
  assert.match(validateGGUFFile(empty).error, /empty/);

  const valid = makeGGUF(dir, 'my-model.gguf', '1234567890');
  const result = validateGGUFFile(valid);
  assert.equal(result.ok, true);
  assert.equal(result.name, 'my-model');
  assert.equal(result.size, 10);
});

test('validateMLXDirectory checks config, weights and tokenizer files', t => {
  const dir = tempDir(t);
  assert.match(
    validateMLXDirectory(path.join(dir, 'missing')).error,
    /does not exist/,
  );
  const file = makeGGUF(dir, 'not-a-dir.gguf');
  assert.match(validateMLXDirectory(file).error, /Select an MLX/);

  const noConfig = path.join(dir, 'no-config');
  mkdirSync(noConfig);
  assert.match(validateMLXDirectory(noConfig).error, /config\.json/);

  const badJson = path.join(dir, 'bad-json');
  mkdirSync(badJson);
  writeFileSync(path.join(badJson, 'config.json'), '{not json');
  assert.match(validateMLXDirectory(badJson).error, /valid JSON/);

  const noType = path.join(dir, 'no-type');
  mkdirSync(noType);
  writeFileSync(path.join(noType, 'config.json'), JSON.stringify({}));
  assert.match(validateMLXDirectory(noType).error, /model_type/);

  const noWeights = path.join(dir, 'no-weights');
  mkdirSync(noWeights);
  writeFileSync(
    path.join(noWeights, 'config.json'),
    JSON.stringify({model_type: 'lfm3'}),
  );
  writeFileSync(path.join(noWeights, 'tokenizer.json'), '{}');
  assert.match(validateMLXDirectory(noWeights).error, /safetensors/);

  const noTokenizer = path.join(dir, 'no-tokenizer');
  mkdirSync(noTokenizer);
  writeFileSync(
    path.join(noTokenizer, 'config.json'),
    JSON.stringify({model_type: 'lfm3'}),
  );
  writeFileSync(path.join(noTokenizer, 'model.safetensors'), 'weights');
  assert.match(validateMLXDirectory(noTokenizer).error, /tokenizer/);

  const valid = makeMLXDir(dir, 'good-mlx');
  mkdirSync(path.join(valid, 'nested'));
  writeFileSync(path.join(valid, 'nested', 'extra.safetensors'), 'abc');
  const result = validateMLXDirectory(valid);
  assert.equal(result.ok, true);
  assert.equal(result.name, 'good-mlx');
  assert.equal(result.modelType, 'lfm3');
  assert.ok(result.size > 0);

  const unsupportedType = makeMLXDir(dir, 'unsupported-type');
  writeFileSync(
    path.join(unsupportedType, 'config.json'),
    JSON.stringify({model_type: 'llama'}),
  );
  assert.match(validateMLXDirectory(unsupportedType).error, /NanoAttention/);

  const altTokenizer = makeMLXDir(dir, 'tokenizer-config');
  rmSync(path.join(altTokenizer, 'tokenizer.json'));
  writeFileSync(
    path.join(altTokenizer, 'tokenizer_config.json'),
    JSON.stringify({tokenizer_class: 'LlamaTokenizer'}),
  );
  assert.equal(validateMLXDirectory(altTokenizer).ok, true);
});

test('ModelStore adds, deduplicates, removes and persists models', t => {
  const dir = tempDir(t);
  const storePath = path.join(dir, 'data', 'models.json');
  const gguf = makeGGUF(dir, 'tiny.gguf');
  const mlxDir = makeMLXDir(dir);

  const store = new ModelStore(storePath);
  assert.deepEqual(store.list(), []);

  const ggufRecord = store.add(gguf, 'gguf');
  assert.equal(ggufRecord.kind, 'gguf');
  assert.equal(ggufRecord.name, 'tiny');
  assert.equal(ggufRecord.path, path.resolve(gguf));
  assert.ok(ggufRecord.id);

  const duplicate = store.add(gguf, 'gguf');
  assert.equal(duplicate.id, ggufRecord.id);
  assert.equal(store.list().length, 1);

  const mlxRecord = store.add(mlxDir, 'mlx');
  assert.equal(mlxRecord.kind, 'mlx');
  assert.equal(mlxRecord.modelType, 'lfm3');
  assert.equal(store.list().length, 2);
  assert.equal(store.get(ggufRecord.id).name, 'tiny');

  assert.throws(
    () => store.add(path.join(dir, 'missing.gguf'), 'gguf'),
    /does not exist/,
  );
  assert.throws(
    () => store.add(makeGGUF(dir, 'wrong.bin'), 'gguf'),
    /\.gguf/,
  );

  const reloaded = new ModelStore(storePath);
  assert.equal(reloaded.list().length, 2);
  assert.equal(reloaded.get(mlxRecord.id).name, 'mlx-model');

  assert.equal(reloaded.remove(ggufRecord.id), true);
  assert.equal(reloaded.remove('missing-id'), false);
  assert.equal(reloaded.list().length, 1);

  const afterRemove = new ModelStore(storePath);
  assert.equal(afterRemove.list().length, 1);
  assert.equal(afterRemove.list()[0].id, mlxRecord.id);
});

test('ModelStore ignores a corrupt store file', t => {
  const dir = tempDir(t);
  const storePath = path.join(dir, 'models.json');
  writeFileSync(storePath, '{broken');
  const store = new ModelStore(storePath);
  assert.deepEqual(store.list(), []);
  const record = store.add(makeGGUF(dir), 'gguf');
  assert.equal(new ModelStore(storePath).list().length, 1);
  assert.equal(record.name, 'tiny-model');
});
