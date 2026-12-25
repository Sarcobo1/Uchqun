import {NativeEventEmitter, Platform} from 'react-native';
import * as RNFS from '@dr.pogodin/react-native-fs';

import NativeMnnLlm from '../../specs/NativeMnnLlm';
import type {MnnGenerateResult} from '../../specs/NativeMnnLlm';
import {
  ApiCompletionParams,
  CompletionResult,
  CompletionStreamData,
  normaliseTimings,
} from '../../utils/completionTypes';
import type {Model} from '../../utils/types';

/**
 * MNN model directories carry this marker on the persisted Model record so
 * loading, deleting and UI gating can tell them apart from GGUF models without
 * inspecting the file system.
 */
export const MNN_ENGINE = 'mnn' as const;

export type ModelEngine = typeof MNN_ENGINE | 'llama';

export const MNN_CONFIG_FILE = 'config.json';

/** Token event emitted by the native module for the active generation. */
const TOKEN_EVENT = 'MnnLlmToken';

const DEFAULT_MAX_NEW_TOKENS = 4096;
const MAX_NEW_TOKENS_CAP = 8192;

export const isMnnModel = (model?: Pick<Model, 'engine'> | null): boolean =>
  !!model && model.engine === MNN_ENGINE;

/**
 * True on Android builds that carry the arm64-v8a MNN libraries. iOS and
 * x86_64 builds compile the JNI bridge as a stub and report false.
 */
export const isMnnEngineSupported = (): boolean =>
  Platform.OS === 'android' && NativeMnnLlm != null;

export const isMnnEngineAvailable = async (): Promise<boolean> => {
  if (!isMnnEngineSupported() || !NativeMnnLlm) {
    return false;
  }
  try {
    return await NativeMnnLlm.isAvailable();
  } catch {
    return false;
  }
};

let sharedEmitter: NativeEventEmitter | null = null;
const getEmitter = (): NativeEventEmitter | null => {
  if (!NativeMnnLlm) {
    return null;
  }
  if (!sharedEmitter) {
    sharedEmitter = new NativeEventEmitter(NativeMnnLlm as any);
  }
  return sharedEmitter;
};

interface MnnMessage {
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

const toMnnMessages = (rawMessages: unknown): MnnMessage[] => {
  if (!Array.isArray(rawMessages)) {
    return [];
  }
  const out: MnnMessage[] = [];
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
      // MNN's chat templates take a plain assistant turn here. Keeping the
      // empty content is safer than feeding raw tool-call JSON as prose.
      content = '';
    }
    out.push({role, content});
  }
  return out;
};

/** Options handed to the native load call (merged into the model config). */
export interface MnnContextOptions {
  configPath: string;
  modelName?: string;
  modelSize?: number;
  threads?: number;
  backend?: 'cpu' | 'opencl';
  tmpDir?: string;
}

const buildRuntimeConfigJson = (options: MnnContextOptions): string => {
  const config: Record<string, unknown> = {
    backend_type: options.backend ?? 'cpu',
    thread_num: Math.max(1, Math.floor(options.threads ?? 4)),
    precision: 'low',
    memory: 'low',
    use_mmap: true,
    reuse_kv: true,
    prompt_cache: true,
  };
  if (options.tmpDir) {
    config.tmp_path = options.tmpDir;
  }
  return JSON.stringify(config);
};

const THINK_CLOSE = '</think>';
// Qwen models use `<think>`/`</think>`; MNN's own templates may use a
// ` thinking` prefix. Accept either so the split works regardless of which
// template the bundled model ships.
const THINK_OPEN_VARIANTS = ['<think>', ' thinking'];

const stripThinkOpen = (text: string): string => {
  for (const variant of THINK_OPEN_VARIANTS) {
    if (text.startsWith(variant)) {
      return text.slice(variant.length);
    }
  }
  return text;
};

const hasThinkOpen = (text: string): boolean =>
  THINK_OPEN_VARIANTS.some(variant => text.includes(variant));

const partialSuffixMatch = (text: string, pattern: string): number => {
  const max = Math.min(text.length, pattern.length - 1);
  for (let n = max; n > 0; n--) {
    if (text.endsWith(pattern.slice(0, n))) {
      return n;
    }
  }
  return 0;
};

/**
 * Split a raw MNN reply into the visible answer and the reasoning inside
 *  thinking...</think>. With thinking on, the prompt already ends with
 * ` thinking\n`, so the stream starts inside the thinking block. Partial tag
 * tails are held back so a split tag never shows in the answer.
 */
export const splitMnnThinking = (
  raw: string,
  thinking: boolean,
): {content: string; reasoning: string} => {
  let text = stripThinkOpen(raw);
  if (thinking) {
    const close = text.indexOf(THINK_CLOSE);
    if (close >= 0) {
      return {
        reasoning: text.slice(0, close),
        content: text.slice(close + THINK_CLOSE.length).replace(/^\s+/, ''),
      };
    }
    const keep = partialSuffixMatch(text, THINK_CLOSE);
    return {
      reasoning: text.slice(0, text.length - keep),
      content: '',
    };
  }
  let reasoning = '';
  let content = '';
  let rest = text;
  // A bare closing tag means the prompt opened the think block already.
  // Find the earliest opening marker among the variants.
  const findOpen = (s: string): number => {
    let best = -1;
    for (const variant of THINK_OPEN_VARIANTS) {
      const idx = s.indexOf(variant);
      if (idx >= 0 && (best < 0 || idx < best)) {
        best = idx;
      }
    }
    return best;
  };
  const openLen = (s: string, idx: number): number => {
    for (const variant of THINK_OPEN_VARIANTS) {
      if (s.startsWith(variant, idx)) {
        return variant.length;
      }
    }
    return 0;
  };
  const firstOpen = findOpen(rest);
  const firstClose = rest.indexOf(THINK_CLOSE);
  if (firstClose >= 0 && (firstOpen < 0 || firstClose < firstOpen)) {
    reasoning += rest.slice(0, firstClose);
    rest = rest.slice(firstClose + THINK_CLOSE.length);
  }
  while (rest.length > 0) {
    const open = findOpen(rest);
    if (open < 0) {
      const keep = partialSuffixMatch(rest, THINK_CLOSE);
      // Hold back a partial THINK_CLOSE suffix; the rest is content.
      let hold = 0;
      for (const variant of THINK_OPEN_VARIANTS) {
        const k = partialSuffixMatch(rest, variant);
        if (k > hold) {
          hold = k;
        }
      }
      const keepOpen = hold;
      content += rest.slice(0, rest.length - Math.max(keep, keepOpen));
      break;
    }
    content += rest.slice(0, open);
    const len = openLen(rest, open);
    const after = rest.slice(open + len);
    const close = after.indexOf(THINK_CLOSE);
    if (close < 0) {
      const keep = partialSuffixMatch(after, THINK_CLOSE);
      // When thinking is off the model may still wrap its answer in an
      // unclosed <think> block; treat that trailing text as the answer so it
      // is not trapped in the reasoning bubble.
      content += after.slice(0, after.length - keep);
      break;
    }
    reasoning += after.slice(0, close);
    rest = after.slice(close + THINK_CLOSE.length);
  }
  return {content, reasoning};
};

const resolveEnableThinking = (params: ApiCompletionParams): boolean => {
  const source = params as unknown as Record<string, unknown>;
  const kwargs = source.chat_template_kwargs as
    | Record<string, unknown>
    | undefined;
  if (typeof source.enable_thinking === 'boolean') {
    return source.enable_thinking;
  }
  if (kwargs && typeof kwargs.enable_thinking === 'boolean') {
    return kwargs.enable_thinking;
  }
  return true;
};

const buildSamplingConfigJson = (params: ApiCompletionParams): string => {
  const source = params as unknown as Record<string, unknown>;
  const config: Record<string, unknown> = {};
  // MNN applies the model's jinja context when the chat template runs. Pass
  // the app's thinking choice on every request instead of keeping the
  // config.json default (true).
  config.jinja = {context: {enable_thinking: resolveEnableThinking(params)}};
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
  // MNN builds its sampler chain from `mixed_samplers`, and the default chain
  // has no "penalty" step, so repetition_penalty alone never applies and
  // small models loop. Put the step in the chain, and use a mild penalty when
  // the app's llama.cpp default (1.0 = off) is sent.
  config.mixed_samplers = [
    'penalty',
    'topK',
    'tfs',
    'typical',
    'topP',
    'min_p',
    'temperature',
  ];
  config.repetition_penalty =
    repeatPenalty !== undefined && repeatPenalty > 1.0 ? repeatPenalty : 1.1;
  const typical = num('typical_p');
  if (typical !== undefined && typical > 0 && typical < 1) {
    config.typical = typical;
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
 * Local context backed by the MNN-LLM engine. It exposes the same surface the
 * app uses from a llama.rn `LlamaContext` for chat: `completion`,
 * `stopCompletion`, `tokenize`, `getFormattedChat`, `detokenize`, `release`.
 *
 * Multimodal projectors, speculative decoding and llama.cpp-only tuning do not
 * apply to MNN models; those paths are no-ops or absent.
 */
export class MnnContext {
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
    raw: string;
    content: string;
    reasoning: string;
    thinking: boolean;
    callback?: (data: CompletionStreamData) => void;
  } | null = null;
  private released = false;
  private thinkingCapable = false;
  private readonly backend: 'cpu' | 'opencl';

  private constructor(options: MnnContextOptions, sessionId: number) {
    this.sessionId = sessionId;
    this.id = sessionId;
    this.backend = options.backend ?? 'cpu';
    this.gpu = this.backend !== 'cpu';
    this.model = {
      desc: `MNN • ${options.modelName ?? 'model'} • ${Math.max(
        1,
        Math.floor(options.threads ?? 4),
      )} threads`,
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
          request.raw += token;
          const split = splitMnnThinking(
            request.raw,
            request.thinking && this.thinkingCapable,
          );
          if (
            split.content === request.content &&
            split.reasoning === request.reasoning
          ) {
            return;
          }
          request.content = split.content;
          request.reasoning = split.reasoning;
          try {
            // The app consumes cumulative snapshots (like llama.rn), not
            // per-token deltas. Sending a delta replaced the whole reply with
            // the newest token on every update.
            request.callback?.({
              token,
              content: split.content,
              reasoning_content: split.reasoning || undefined,
              accumulated_text: request.raw,
            });
          } catch (error) {
            console.warn('[MnnContext] token callback failed:', error);
          }
        },
      );
    }
  }

  static async create(options: MnnContextOptions): Promise<MnnContext> {
    if (!NativeMnnLlm) {
      throw new Error('MNN engine is not available on this platform');
    }
    const available = await NativeMnnLlm.isAvailable();
    if (!available) {
      throw new Error(
        'MNN engine is not available in this build (arm64-v8a Android only)',
      );
    }
    const sessionId = await NativeMnnLlm.loadModel(
      options.configPath,
      buildRuntimeConfigJson(options),
    );
    if (!sessionId || sessionId <= 0) {
      throw new Error('MNN could not load this model');
    }
    const context = new MnnContext(options, sessionId);
    let capable = false;
    try {
      const probe = await NativeMnnLlm.applyChatTemplate(
        sessionId,
        JSON.stringify([{role: 'user', content: 'hi'}]),
      );
      console.warn('[MnnContext] probe:', JSON.stringify(probe)?.slice(0, 500));
      capable =
        typeof probe === 'string' &&
        (hasThinkOpen(probe) || probe.includes(THINK_CLOSE));
      console.warn('[MnnContext] thinkingCapable(probe):', capable);
    } catch (e) {
      console.warn('[MnnContext] probe failed:', e);
      // A missing template probe must not stop the model from loading.
    }
    if (!capable) {
      // The probe can fail without stopping generation. Fall back to the
      // model config: thinking-aware templates declare enable_thinking in
      // their jinja context.
      try {
        const rawConfig = await RNFS.readFile(options.configPath, 'utf8');
        const parsed = JSON.parse(rawConfig) as {
          jinja?: {context?: {enable_thinking?: unknown}};
        };
        if (typeof parsed?.jinja?.context?.enable_thinking === 'boolean') {
          capable = true;
        }
      } catch {
        // Keep the probe result when the config cannot be read.
      }
    }
    context.thinkingCapable = capable;
    return context;
  }

  async completion(
    params: ApiCompletionParams,
    callback?: (data: CompletionStreamData) => void,
  ): Promise<CompletionResult> {
    if (this.released || !NativeMnnLlm) {
      throw new Error('MNN context is not loaded');
    }
    const rawMessages = (params as unknown as {messages?: unknown}).messages;
    let messages = toMnnMessages(rawMessages);
    if (messages.length === 0) {
      const prompt = (params as unknown as {prompt?: unknown}).prompt;
      if (typeof prompt === 'string' && prompt.length > 0) {
        messages = [{role: 'user', content: prompt}];
      }
    }
    if (messages.length === 0) {
      throw new Error('Nothing to send to the MNN model');
    }

    const requestId = `mnn-${this.sessionId}-${Date.now()}-${++requestCounter}`;
    const thinking = resolveEnableThinking(params);
    const record: {
      id: string;
      raw: string;
      content: string;
      reasoning: string;
      thinking: boolean;
      callback?: (data: CompletionStreamData) => void;
    } = {
      id: requestId,
      raw: '',
      content: '',
      reasoning: '',
      thinking,
      callback,
    };
    this.activeRequest = record;

    try {
      const result: MnnGenerateResult = await NativeMnnLlm.generate(
        this.sessionId,
        JSON.stringify(messages),
        buildSamplingConfigJson(params),
        resolveMaxNewTokens(params),
        requestId,
      );

      const rawText =
        typeof result?.text === 'string' && result.text.length > 0
          ? result.text
          : record.raw;
      const activeThinking = thinking && this.thinkingCapable;
      const split = splitMnnThinking(rawText, activeThinking);
      let reasoning = split.reasoning;
      let text = split.content;
      console.warn(
        '[MnnContext] activeThinking:',
        activeThinking,
        'reasoningLen:',
        reasoning.length,
        'contentLen:',
        text.length,
        'hasClose:',
        rawText.includes(THINK_CLOSE),
      );
      // The model sometimes never closes its thinking block. Its text is then
      // the answer: promote it to the visible content. Clear reasoning so the
      // same text is not shown twice (once in Mulohaza, once as the answer).
      if (activeThinking && !text.trim() && reasoning.trim()) {
        text = reasoning.trim();
        reasoning = '';
        record.content = text;
        record.reasoning = '';
        try {
          callback?.({
            token: '',
            content: text,
            reasoning_content: undefined,
            accumulated_text: rawText,
          });
        } catch (error) {
          console.warn('[MnnContext] final callback failed:', error);
        }
      }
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
        reasoning_content: reasoning || undefined,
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
    if (!NativeMnnLlm || this.released) {
      return;
    }
    try {
      await NativeMnnLlm.stop(this.sessionId);
    } catch (error) {
      console.warn('[MnnContext] stop failed:', error);
    }
  }

  async tokenize(text: string): Promise<{tokens: number[]}> {
    if (!NativeMnnLlm || this.released) {
      return {tokens: []};
    }
    try {
      const tokens = await NativeMnnLlm.tokenize(this.sessionId, text);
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
      prompt: toMnnMessages(messages)
        .map(m => `${m.role}: ${m.content}`)
        .join('\n'),
      chat_format: MNN_ENGINE,
      grammar_triggers: [],
    };
    if (!NativeMnnLlm || this.released) {
      return fallbackResult;
    }
    try {
      const prompt = await NativeMnnLlm.applyChatTemplate(
        this.sessionId,
        JSON.stringify(toMnnMessages(messages)),
      );
      if (typeof prompt === 'string' && prompt.length > 0) {
        return {
          prompt,
          chat_format: MNN_ENGINE,
          grammar_triggers: [],
        };
      }
    } catch (error) {
      console.warn('[MnnContext] applyChatTemplate failed:', error);
    }
    return fallbackResult;
  }

  async releaseMultimodal(): Promise<void> {
    // MNN text models have no projector to release.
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
      await NativeMnnLlm?.release(this.sessionId);
    } catch (error) {
      console.warn('[MnnContext] release failed:', error);
    }
  }
}

export const createMnnContext = (options: MnnContextOptions) =>
  MnnContext.create(options);

/**
 * A folder is an MNN model when it carries a config.json plus the files MNN
 * needs at load time: a model file, its weight file and a tokenizer file.
 */
export const validateMnnModelDirectory = async (
  dirPath: string,
): Promise<{name: string; size: number; configPath: string}> => {
  const configPath = `${dirPath}/${MNN_CONFIG_FILE}`;
  if (!(await RNFS.exists(configPath))) {
    throw new Error('Folder has no config.json (MNN model format)');
  }
  let parsed: Record<string, unknown>;
  try {
    const raw = await RNFS.readFile(configPath, 'utf8');
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('config.json is not valid JSON');
  }
  if (!parsed || typeof parsed !== 'object') {
    throw new Error('config.json is not a valid MNN config');
  }

  const items = await RNFS.readDir(dirPath);
  const names = items.map(item => item.name.toLowerCase());
  const weightName =
    typeof parsed.llm_weight === 'string'
      ? parsed.llm_weight.split('/').pop()?.toLowerCase()
      : undefined;
  const hasWeight = weightName
    ? names.includes(weightName)
    : names.some(name => name.endsWith('.weight'));
  if (!hasWeight) {
    throw new Error('Folder is missing the MNN weight file (*.weight)');
  }

  const modelName =
    typeof parsed.llm_model === 'string'
      ? parsed.llm_model.split('/').pop()?.toLowerCase()
      : undefined;
  const hasModel = modelName
    ? names.includes(modelName)
    : names.some(name => name.endsWith('.mnn'));
  if (!hasModel) {
    throw new Error('Folder is missing the MNN model file (*.mnn)');
  }

  const tokenizerFile =
    typeof parsed.tokenizer_file === 'string'
      ? parsed.tokenizer_file.split('/').pop()?.toLowerCase()
      : undefined;
  const hasTokenizer = tokenizerFile
    ? names.includes(tokenizerFile)
    : names.some(
        name =>
          name.includes('tokenizer') ||
          name.endsWith('.mtok') ||
          name.endsWith('.txt'),
      );
  if (!hasTokenizer) {
    throw new Error('Folder is missing the MNN tokenizer file');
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
  const name = dirPath.split('/').filter(Boolean).pop() || 'MNN model';
  return {name, size, configPath};
};

/**
 * Copies a folder picked with the Android document picker (tree URI) into app
 * storage and validates it as an MNN model.
 */
export const importMnnModelDirectory = async (
  treeUri: string,
  destPath: string,
): Promise<{configPath: string; name: string; size: number}> => {
  if (!NativeMnnLlm) {
    throw new Error('MNN engine is not available on this platform');
  }
  try {
    await NativeMnnLlm.importDirectory(treeUri, destPath);
  } catch (error) {
    throw new Error(
      `Could not copy the selected folder: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
  try {
    return await validateMnnModelDirectory(destPath);
  } catch (error) {
    try {
      await RNFS.unlink(destPath);
    } catch {
      // best-effort cleanup
    }
    throw error;
  }
};
