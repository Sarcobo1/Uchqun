import {NativeEventEmitter, Platform} from 'react-native';
import * as RNFS from '@dr.pogodin/react-native-fs';

import NativeMlxLlm from '../../specs/NativeMlxLlm';
import type {MlxGenerateResult} from '../../specs/NativeMlxLlm';
import {
  ApiCompletionParams,
  CompletionResult,
  CompletionStreamData,
  normaliseTimings,
} from '../../utils/completionTypes';
import type {Model} from '../../utils/types';

/**
 * MLX model directories carry this marker on the persisted Model record so
 * loading, deleting and UI gating can tell them apart from GGUF models without
 * inspecting the file system.
 */
export const MLX_ENGINE = 'mlx' as const;

export const MLX_CONFIG_FILE = 'config.json';

/** Token event emitted by the native module for the active generation. */
const TOKEN_EVENT = 'MlxLlmToken';

const DEFAULT_MAX_NEW_TOKENS = 1024;
const MAX_NEW_TOKENS_CAP = 8192;

export const isMlxModel = (model?: Pick<Model, 'engine'> | null): boolean =>
  !!model && model.engine === MLX_ENGINE;

/**
 * True on iOS builds that carry the MLX Swift module. Android and any build
 * without the native module report false.
 */
export const isMlxEngineSupported = (): boolean =>
  Platform.OS === 'ios' && NativeMlxLlm != null;

export const isMlxEngineAvailable = async (): Promise<boolean> => {
  if (!isMlxEngineSupported() || !NativeMlxLlm) {
    return false;
  }
  try {
    return await NativeMlxLlm.isAvailable();
  } catch {
    return false;
  }
};

let sharedEmitter: NativeEventEmitter | null = null;
const getEmitter = (): NativeEventEmitter | null => {
  if (!NativeMlxLlm) {
    return null;
  }
  if (!sharedEmitter) {
    sharedEmitter = new NativeEventEmitter(NativeMlxLlm as any);
  }
  return sharedEmitter;
};

interface MlxMessage {
  role: string;
  content: string;
}

const flattenContent = (raw: unknown): string => {
  if (typeof raw === 'string') {
    return raw;
  }
  if (Array.isArray(raw)) {
    return raw
      .map(part => {
        if (typeof part === 'string') {
          return part;
        }
        if (
          part &&
          typeof part === 'object' &&
          (part as {type?: string}).type === 'text' &&
          typeof (part as {text?: unknown}).text === 'string'
        ) {
          return (part as {text: string}).text;
        }
        return '';
      })
      .join('');
  }
  if (raw == null) {
    return '';
  }
  return typeof raw === 'object' ? JSON.stringify(raw) : String(raw);
};

const toMlxMessages = (rawMessages: unknown): MlxMessage[] => {
  if (!Array.isArray(rawMessages)) {
    return [];
  }
  const out: MlxMessage[] = [];
  for (const item of rawMessages) {
    if (!item || typeof item !== 'object') {
      continue;
    }
    const message = item as {
      role?: unknown;
      content?: unknown;
      tool_calls?: unknown;
    };
    const role =
      typeof message.role === 'string' && message.role.length > 0
        ? message.role
        : 'user';
    let content = flattenContent(message.content);
    if (
      content.length === 0 &&
      Array.isArray(message.tool_calls) &&
      message.tool_calls.length > 0
    ) {
      // MLX chat templates take a plain assistant turn here. Keeping the
      // empty content is safer than feeding raw tool-call JSON as prose.
      content = '';
    }
    out.push({role, content});
  }
  return out;
};

/** Options handed to the native load call. */
export interface MlxContextOptions {
  configPath: string;
  modelName?: string;
  modelSize?: number;
  tmpDir?: string;
}

const buildRuntimeConfigJson = (options: MlxContextOptions): string => {
  const config: Record<string, unknown> = {};
  if (options.tmpDir) {
    config.tmp_path = options.tmpDir;
  }
  return JSON.stringify(config);
};

const buildSamplingConfigJson = (params: ApiCompletionParams): string => {
  const source = params as unknown as Record<string, unknown>;
  const config: Record<string, number> = {};
  const num = (key: string): number | undefined => {
    const value = source[key];
    return typeof value === 'number' && Number.isFinite(value)
      ? value
      : undefined;
  };
  const temperature = num('temperature');
  if (temperature !== undefined) {
    config.temperature = temperature;
  }
  const topP = num('top_p');
  if (topP !== undefined && topP > 0 && topP <= 1) {
    config.top_p = topP;
  }
  const topK = num('top_k');
  if (topK !== undefined && topK > 0) {
    config.top_k = Math.round(topK);
  }
  const minP = num('min_p');
  if (minP !== undefined && minP >= 0 && minP <= 1) {
    config.min_p = minP;
  }
  const repeatPenalty = num('penalty_repeat');
  if (repeatPenalty !== undefined && repeatPenalty > 0) {
    config.repetition_penalty = repeatPenalty;
  }
  return JSON.stringify(config);
};

const resolveMaxNewTokens = (params: ApiCompletionParams): number => {
  const nPredict = (params as unknown as {n_predict?: unknown}).n_predict;
  if (
    typeof nPredict === 'number' &&
    Number.isFinite(nPredict) &&
    nPredict > 0
  ) {
    return Math.min(Math.floor(nPredict), MAX_NEW_TOKENS_CAP);
  }
  return DEFAULT_MAX_NEW_TOKENS;
};

let requestCounter = 0;

/**
 * Local context backed by the MLX Swift engine. It exposes the same surface
 * the app uses from a llama.rn `LlamaContext` for chat: `completion`,
 * `stopCompletion`, `tokenize`, `getFormattedChat`, `detokenize`, `release`.
 *
 * Multimodal projectors, speculative decoding and llama.cpp-only tuning do not
 * apply to MLX models; those paths are no-ops or absent.
 */
export class MlxContext {
  readonly id: number;
  readonly gpu: boolean;
  readonly model: {
    desc: string;
    size: number;
    metadata: Record<string, unknown>;
  };

  private sessionId: number;
  private subscription: {remove(): void} | null = null;
  private activeRequest: {
    id: string;
    text: string;
    callback?: (data: CompletionStreamData) => void;
  } | null = null;
  private released = false;

  private constructor(options: MlxContextOptions, sessionId: number) {
    this.sessionId = sessionId;
    this.id = sessionId;
    this.gpu = true;
    this.model = {
      desc: `MLX • ${options.modelName ?? 'model'}`,
      size: options.modelSize ?? 0,
      metadata: {},
    };

    const emitter = getEmitter();
    if (emitter) {
      this.subscription = emitter.addListener(
        TOKEN_EVENT,
        (event: {requestId?: string; token?: string}) => {
          const request = this.activeRequest;
          if (!request || !event || event.requestId !== request.id) {
            return;
          }
          const token = typeof event.token === 'string' ? event.token : '';
          if (!token) {
            return;
          }
          request.text += token;
          try {
            request.callback?.({
              token,
              content: token,
              accumulated_text: request.text,
            });
          } catch (error) {
            console.warn('[MlxContext] token callback failed:', error);
          }
        },
      );
    }
  }

  static async create(options: MlxContextOptions): Promise<MlxContext> {
    if (!NativeMlxLlm) {
      throw new Error('MLX engine is not available on this platform');
    }
    const available = await NativeMlxLlm.isAvailable();
    if (!available) {
      throw new Error('MLX engine is not available in this build (iOS only)');
    }
    const sessionId = await NativeMlxLlm.loadModel(
      options.configPath,
      buildRuntimeConfigJson(options),
    );
    if (!sessionId || sessionId <= 0) {
      throw new Error('MLX could not load this model');
    }
    return new MlxContext(options, sessionId);
  }

  async completion(
    params: ApiCompletionParams,
    callback?: (data: CompletionStreamData) => void,
  ): Promise<CompletionResult> {
    if (this.released || !NativeMlxLlm) {
      throw new Error('MLX context is not loaded');
    }
    const rawMessages = (params as unknown as {messages?: unknown}).messages;
    let messages = toMlxMessages(rawMessages);
    if (messages.length === 0) {
      const prompt = (params as unknown as {prompt?: unknown}).prompt;
      if (typeof prompt === 'string' && prompt.length > 0) {
        messages = [{role: 'user', content: prompt}];
      }
    }
    if (messages.length === 0) {
      throw new Error('Nothing to send to the MLX model');
    }

    const requestId = `mlx-${this.sessionId}-${Date.now()}-${++requestCounter}`;
    const record: {
      id: string;
      text: string;
      callback?: (data: CompletionStreamData) => void;
    } = {id: requestId, text: '', callback};
    this.activeRequest = record;

    try {
      const result: MlxGenerateResult = await NativeMlxLlm.generate(
        this.sessionId,
        JSON.stringify(messages),
        buildSamplingConfigJson(params),
        resolveMaxNewTokens(params),
        requestId,
      );

      const text = typeof result?.text === 'string' ? result.text : record.text;
      const promptN = Number(result?.promptTokens) || 0;
      const predictedN = Number(result?.predictedTokens) || 0;
      const promptMs = Math.max(0, Number(result?.prefillMs) || 0);
      const decodeMs = Math.max(0, Number(result?.decodeMs) || 0);
      const status = Number(result?.status);
      const stopped = !!result?.stopped;
      const stoppedEos = !stopped && status === 1;
      const maxTokensReached = !stopped && status === 2;

      const timings = normaliseTimings({
        prompt_n: promptN,
        prompt_ms: promptMs,
        prompt_per_token_ms: promptN > 0 ? promptMs / promptN : undefined,
        prompt_per_second:
          promptMs > 0 ? promptN / (promptMs / 1000) : undefined,
        predicted_n: predictedN,
        predicted_ms: decodeMs,
        predicted_per_token_ms:
          predictedN > 0 ? decodeMs / predictedN : undefined,
        predicted_per_second:
          decodeMs > 0 ? predictedN / (decodeMs / 1000) : undefined,
      });

      return {
        text,
        content: text,
        timings,
        tokens_predicted: predictedN,
        tokens_evaluated: promptN,
        stopped_eos: stoppedEos,
        stopped_limit: maxTokensReached ? predictedN : undefined,
        stopped_word: stopped ? '' : undefined,
        stopping_word: stopped ? '' : undefined,
        truncated: maxTokensReached,
        context_full: false,
        interrupted: stopped,
      };
    } finally {
      if (this.activeRequest === record) {
        this.activeRequest = null;
      }
    }
  }

  async stopCompletion(): Promise<void> {
    if (!NativeMlxLlm || this.released) {
      return;
    }
    try {
      await NativeMlxLlm.stop(this.sessionId);
    } catch (error) {
      console.warn('[MlxContext] stop failed:', error);
    }
  }

  async tokenize(text: string): Promise<{tokens: number[]}> {
    if (!NativeMlxLlm || this.released) {
      return {tokens: []};
    }
    try {
      const tokens = await NativeMlxLlm.tokenize(this.sessionId, text);
      return {tokens: Array.isArray(tokens) ? tokens : []};
    } catch {
      return {tokens: []};
    }
  }

  async detokenize(_tokens: number[]): Promise<string> {
    return '';
  }

  async getFormattedChat(
    messages: unknown[],
    _template?: string | null,
    _params?: unknown,
  ): Promise<{
    prompt: string;
    chat_format: string;
    grammar_triggers: unknown[];
  }> {
    const fallbackResult = {
      prompt: toMlxMessages(messages)
        .map(m => `${m.role}: ${m.content}`)
        .join('\n'),
      chat_format: MLX_ENGINE,
      grammar_triggers: [],
    };
    if (!NativeMlxLlm || this.released) {
      return fallbackResult;
    }
    try {
      const prompt = await NativeMlxLlm.applyChatTemplate(
        this.sessionId,
        JSON.stringify(toMlxMessages(messages)),
      );
      if (typeof prompt === 'string' && prompt.length > 0) {
        return {
          prompt,
          chat_format: MLX_ENGINE,
          grammar_triggers: [],
        };
      }
    } catch (error) {
      console.warn('[MlxContext] applyChatTemplate failed:', error);
    }
    return fallbackResult;
  }

  async releaseMultimodal(): Promise<void> {
    // MLX text models have no projector to release.
  }

  async release(): Promise<void> {
    if (this.released) {
      return;
    }
    this.released = true;
    this.activeRequest = null;
    try {
      this.subscription?.remove();
    } catch {
      // ignore
    }
    this.subscription = null;
    try {
      await NativeMlxLlm?.release(this.sessionId);
    } catch (error) {
      console.warn('[MlxContext] release failed:', error);
    }
  }
}

export const createMlxContext = (options: MlxContextOptions) =>
  MlxContext.create(options);

/**
 * A folder is an MLX model when it carries a config.json plus the files MLX
 * needs at load time: `.safetensors` weights and tokenizer files.
 */
export const validateMlxModelDirectory = async (
  dirPath: string,
): Promise<{name: string; size: number; configPath: string}> => {
  const configPath = `${dirPath}/${MLX_CONFIG_FILE}`;
  if (!(await RNFS.exists(configPath))) {
    throw new Error('Folder has no config.json (MLX model format)');
  }
  let parsed: Record<string, unknown>;
  try {
    const raw = await RNFS.readFile(configPath, 'utf8');
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('config.json is not valid JSON');
  }
  if (!parsed || typeof parsed !== 'object') {
    throw new Error('config.json is not a valid MLX config');
  }
  if (typeof parsed.model_type !== 'string' || !parsed.model_type) {
    throw new Error('config.json has no model_type (MLX model format)');
  }

  const items = await RNFS.readDir(dirPath);
  const names = items.map(item => item.name.toLowerCase());
  const hasWeights = names.some(name => name.endsWith('.safetensors'));
  if (!hasWeights) {
    throw new Error('Folder is missing MLX weight files (*.safetensors)');
  }
  const hasTokenizer = names.some(
    name =>
      name === 'tokenizer.json' ||
      name === 'tokenizer_config.json' ||
      name === 'tokenizer.model',
  );
  if (!hasTokenizer) {
    throw new Error('Folder is missing the MLX tokenizer files');
  }

  let size = 0;
  const walk = async (path: string): Promise<void> => {
    const entries = await RNFS.readDir(path);
    for (const entry of entries) {
      if (entry.isDirectory()) {
        await walk(entry.path);
      } else {
        const stat = await RNFS.stat(entry.path).catch(() => null);
        size += Number(stat?.size ?? entry.size) || 0;
      }
    }
  };
  try {
    await walk(dirPath);
  } catch {
    // Size is advisory; keep what was summed before the failure.
  }
  const name = dirPath.split('/').filter(Boolean).pop() || 'MLX model';
  return {name, size, configPath};
};

/**
 * Copies a folder picked with the iOS document picker into app storage and
 * validates it as an MLX model.
 */
export const importMlxModelDirectory = async (
  treeUri: string,
  destPath: string,
): Promise<{configPath: string; name: string; size: number}> => {
  if (!NativeMlxLlm) {
    throw new Error('MLX engine is not available on this platform');
  }
  try {
    await NativeMlxLlm.importDirectory(treeUri, destPath);
  } catch (error) {
    throw new Error(
      `Could not copy the selected folder: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
  try {
    return await validateMlxModelDirectory(destPath);
  } catch (error) {
    try {
      await RNFS.unlink(destPath);
    } catch {
      // best-effort cleanup
    }
    throw error;
  }
};
