import {existsSync, readdirSync, readFileSync, statSync} from 'node:fs';
import * as path from 'node:path';
import {randomUUID} from 'node:crypto';

import {readJsonFile, writeJsonFile} from './settings';
import type {ModelKind, ModelRecord} from '../shared/types';

export interface ValidateResult {
  ok: boolean;
  error?: string;
  size?: number;
  name?: string;
  modelType?: string;
}

const walkSize = (dirPath: string): number => {
  let total = 0;
  let entries;
  try {
    entries = readdirSync(dirPath, {withFileTypes: true});
  } catch {
    return 0;
  }
  for (const entry of entries) {
    const full = path.join(dirPath, entry.name);
    if (entry.isSymbolicLink()) {
      continue;
    }
    if (entry.isDirectory()) {
      total += walkSize(full);
    } else if (entry.isFile()) {
      try {
        total += statSync(full).size;
      } catch {
        // skip unreadable entries
      }
    }
  }
  return total;
};

export const validateGGUFFile = (filePath: string): ValidateResult => {
  try {
    if (!existsSync(filePath)) {
      return {ok: false, error: 'Model file does not exist.'};
    }
    const stat = statSync(filePath);
    if (!stat.isFile()) {
      return {ok: false, error: 'Select a GGUF model file.'};
    }
    if (!filePath.toLowerCase().endsWith('.gguf')) {
      return {ok: false, error: 'Model file must be a .gguf file.'};
    }
    if (stat.size <= 0) {
      return {ok: false, error: 'Model file is empty.'};
    }
    return {
      ok: true,
      size: stat.size,
      name: path.basename(filePath).replace(/\.gguf$/i, ''),
    };
  } catch (error) {
    return {
      ok: false,
      error: `Could not read model file: ${
        error instanceof Error ? error.message : String(error)
      }`,
    };
  }
};

// Model families that the nanoattention engine can load from an MLX checkpoint
// folder. Source: justrach/nanoattention v0.3.92 src/mega/frontend.zig.
export const NANO_SUPPORTED_MODEL_TYPES = [
  'lfm3',
  'lfm2',
  'qwen3_5',
  'qwen3_5_text',
  'qwen4_moe',
  'qwen4_moe_text',
  'nanbeige',
  'inkling2_loop',
] as const;

export const validateMLXDirectory = (dirPath: string): ValidateResult => {
  try {
    if (!existsSync(dirPath)) {
      return {ok: false, error: 'Model folder does not exist.'};
    }
    const stat = statSync(dirPath);
    if (!stat.isDirectory()) {
      return {ok: false, error: 'Select an MLX model folder.'};
    }
    const configPath = path.join(dirPath, 'config.json');
    if (!existsSync(configPath)) {
      return {ok: false, error: 'Folder has no config.json (MLX model format).'};
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(configPath, 'utf8'));
    } catch {
      return {ok: false, error: 'config.json is not valid JSON.'};
    }
    if (!parsed || typeof parsed !== 'object') {
      return {ok: false, error: 'config.json is not a valid MLX config.'};
    }
    const modelType = (parsed as Record<string, unknown>).model_type;
    if (typeof modelType !== 'string' || !modelType) {
      return {
        ok: false,
        error: 'config.json has no model_type (MLX model format).',
      };
    }
    if (
      !(NANO_SUPPORTED_MODEL_TYPES as readonly string[]).includes(modelType)
    ) {
      return {
        ok: false,
        error: `NanoAttention does not support model_type "${modelType}". Supported: ${NANO_SUPPORTED_MODEL_TYPES.join(
          ', ',
        )}.`,
      };
    }
    const names = readdirSync(dirPath).map(name => name.toLowerCase());
    if (!names.some(name => name.endsWith('.safetensors'))) {
      return {
        ok: false,
        error: 'Folder is missing MLX weight files (*.safetensors).',
      };
    }
    const hasTokenizer = names.some(
      name =>
        name === 'tokenizer.json' ||
        name === 'tokenizer_config.json' ||
        name === 'tokenizer.model',
    );
    if (!hasTokenizer) {
      return {ok: false, error: 'Folder is missing the MLX tokenizer files.'};
    }
    return {
      ok: true,
      size: walkSize(dirPath),
      name: path.basename(path.resolve(dirPath)),
      modelType,
    };
  } catch (error) {
    return {
      ok: false,
      error: `Could not read model folder: ${
        error instanceof Error ? error.message : String(error)
      }`,
    };
  }
};

export const validateModelPath = (
  filePath: string,
  kind: ModelKind,
): ValidateResult =>
  kind === 'mlx' ? validateMLXDirectory(filePath) : validateGGUFFile(filePath);

export class ModelStore {
  private readonly storePath: string;
  private models: ModelRecord[];

  constructor(storePath: string) {
    this.storePath = storePath;
    const stored = readJsonFile<ModelRecord[]>(storePath, []);
    this.models = Array.isArray(stored)
      ? stored.filter(
          item =>
            item &&
            typeof item.id === 'string' &&
            typeof item.path === 'string' &&
            (item.kind === 'gguf' || item.kind === 'mlx'),
        )
      : [];
  }

  list(): ModelRecord[] {
    return this.models.map(model => ({...model}));
  }

  get(id: string): ModelRecord | undefined {
    return this.models.find(model => model.id === id);
  }

  private persist(): void {
    writeJsonFile(this.storePath, this.models);
  }

  add(filePath: string, kind: ModelKind): ModelRecord {
    const resolved = path.resolve(filePath);
    const validation = validateModelPath(resolved, kind);
    if (!validation.ok) {
      throw new Error(validation.error ?? 'Model is not valid.');
    }
    const existing = this.models.find(
      model => path.resolve(model.path) === resolved && model.kind === kind,
    );
    if (existing) {
      return {...existing};
    }
    const record: ModelRecord = {
      id: randomUUID(),
      name: validation.name || path.basename(resolved),
      path: resolved,
      kind,
      size: validation.size ?? 0,
      addedAt: new Date().toISOString(),
      modelType: validation.modelType,
    };
    this.models.push(record);
    this.persist();
    return {...record};
  }

  remove(id: string): boolean {
    const index = this.models.findIndex(model => model.id === id);
    if (index === -1) {
      return false;
    }
    this.models.splice(index, 1);
    this.persist();
    return true;
  }
}
