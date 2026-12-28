import {Platform} from 'react-native';
import * as RNFS from '@dr.pogodin/react-native-fs';
import {createLLM} from 'react-native-litert-lm';
import type {
  LiteRTLMInstance,
  LLMConfig,
  Message as LitertMessage,
  MultimodalPart,
  StreamEvent,
} from 'react-native-litert-lm';

import {
  ApiCompletionParams,
  CompletionResult,
  CompletionStreamData,
  normaliseTimings,
} from '../../utils/completionTypes';
import type {Model} from '../../utils/types';
import {splitMnnThinking} from '../mnn';

/**
 * LiteRT-LM models are single `.litertlm` files. The persisted Model record
 * carries this marker so loading and UI gating can tell them apart from GGUF
 * files and from the directory-based MNN / MLX engines.
 */
export const LITERT_ENGINE = 'litert' as const;

const DEFAULT_MAX_NEW_TOKENS = 2048;
const MAX_NEW_TOKENS_CAP = 4096;
const MAX_CONTEXT_TOKENS = 4096;

export const isLitertModel = (model?: Pick<Model, 'engine'> | null): boolean =>
  !!model && model.engine === LITERT_ENGINE;

/**
 * True when the build carries the react-native-litert-lm native module. The
 * module is Android-only in this app, so iOS reports false and hides it.
 */
export const isLitertEngineSupported = (): boolean => Platform.OS === 'android';

export const isLitertEngineAvailable = async (): Promise<boolean> => {
  if (!isLitertEngineSupported()) {
    return false;
  }
  let probe: ReturnType<typeof createLLM> | undefined;
  try {
    probe = createLLM();
    try {
      probe.close();
    } catch {
      // Closing an unused instance can throw on some runtimes; the engine
      // itself was created successfully, so treat it as available.
    }
    return true;
  } catch (error) {
    console.error('[LitertContext] engine probe failed:', error);
    throw error;
  }
};

interface LitertMessageInput {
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

const toLitertMessages = (rawMessages: unknown): LitertMessageInput[] => {
  if (!Array.isArray(rawMessages)) {
    return [];
  }
  const out: LitertMessageInput[] = [];
  for (const item of rawMessages) {
    if (!item || typeof item !== 'object') {
      continue;
    }
    const message = item as {role?: unknown; content?: unknown};
    const role =
      typeof message.role === 'string' && message.role.length > 0
        ? message.role
        : 'user';
    out.push({role, content: flattenContent(message.content)});
  }
  return out;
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

const resolveRepetitionPenalty = (
  params: ApiCompletionParams,
): number | undefined => {
  const value = (params as unknown as {penalty_repeat?: unknown})
    .penalty_repeat;
  return typeof value === 'number' && Number.isFinite(value) && value > 1
    ? value
    : undefined;
};

export interface LitertContextOptions {
  filePath: string;
  modelName?: string;
  modelSize?: number;
  backend?: 'gpu' | 'cpu';
  maxContextTokens?: number;
}

/**
 * Local context backed by LiteRT-LM. It exposes the same surface the app uses
 * from a llama.rn `LlamaContext` for chat: `completion`, `stopCompletion`,
 * `tokenize`, `getFormattedChat`, `detokenize`, `release`.
 *
 * The engine keeps one native conversation. Each completion replays the
 * transcript the app hands over through `resetConversation`, then sends the
 * last user turn, so behaviour stays stateless like the MNN engine.
 */
export class LitertContext {
  readonly id: number;
  readonly gpu: boolean;
  readonly model: {
    desc: string;
    size: number;
    metadata: Record<string, unknown>;
  };

  private llm: LiteRTLMInstance;
  private released = false;
  private active = false;

  private constructor(
    options: LitertContextOptions,
    llm: LiteRTLMInstance,
    id: number,
  ) {
    this.llm = llm;
    this.id = id;
    this.gpu = (options.backend ?? 'gpu') !== 'cpu';
    this.model = {
      desc: `LiteRT-LM • ${options.modelName ?? 'model'} • ${
        this.gpu ? 'GPU' : 'CPU'
      }`,
      size: options.modelSize ?? 0,
      metadata: {},
    };
  }

  static async create(options: LitertContextOptions): Promise<LitertContext> {
    const filePath = options.filePath.replace(/^file:\/\//, '');
    if (!(await RNFS.exists(filePath))) {
      throw new Error('LiteRT-LM model file does not exist');
    }
    const llm = createLLM();
    const config: LLMConfig = {
      backend: options.backend ?? 'gpu',
      maxContextTokens: options.maxContextTokens ?? MAX_CONTEXT_TOKENS,
      maxOutputTokens: DEFAULT_MAX_NEW_TOKENS,
      temperature: 0.7,
      topK: 40,
      topP: 0.95,
      forceLoad: true,
      thinking: {enabled: true, tokenBudget: -1},
    };
    try {
      await llm.loadModel(filePath, config);
    } catch (error) {
      try {
        llm.close();
      } catch {
        // ignore close failures
      }
      throw error;
    }
    const context = new LitertContext(
      options,
      llm,
      Math.floor(Date.now() % 1000000000),
    );
    return context;
  }

  async completion(
    params: ApiCompletionParams,
    callback?: (data: CompletionStreamData) => void,
  ): Promise<CompletionResult> {
    if (this.released) {
      throw new Error('LiteRT-LM context is not loaded');
    }
    const rawMessages = (params as unknown as {messages?: unknown}).messages;
    let messages = toLitertMessages(rawMessages);
    if (messages.length === 0) {
      const prompt = (params as unknown as {prompt?: unknown}).prompt;
      if (typeof prompt === 'string' && prompt.length > 0) {
        messages = [{role: 'user', content: prompt}];
      }
    }
    if (messages.length === 0) {
      throw new Error('Nothing to send to the LiteRT-LM model');
    }

    const systemParts: string[] = [];
    const turns: LitertMessageInput[] = [];
    for (const message of messages) {
      if (message.role === 'system') {
        if (message.content.trim().length > 0) {
          systemParts.push(message.content);
        }
      } else {
        turns.push(message);
      }
    }
    const lastUserIndex = (() => {
      for (let i = turns.length - 1; i >= 0; i--) {
        if (turns[i].role === 'user') {
          return i;
        }
      }
      return turns.length - 1;
    })();
    const active = turns[lastUserIndex];
    if (!active || active.content.trim().length === 0) {
      throw new Error('Nothing to send to the LiteRT-LM model');
    }
    const history: LitertMessage[] = turns
      .filter((_, index) => index !== lastUserIndex)
      .filter(message => message.content.length > 0)
      .map(message => ({
        role: message.role === 'assistant' ? 'model' : 'user',
        content: message.content,
      }));

    const thinking = resolveEnableThinking(params);
    const maxOutputTokens = resolveMaxNewTokens(params);
    const repetitionPenalty = resolveRepetitionPenalty(params);
    const systemPrompt =
      systemParts.length > 0 ? systemParts.join('\n\n') : undefined;

    let content = '';
    let reasoning = '';
    let raw = '';
    let sawThinkingEvent = false;

    try {
      this.llm.resetConversation(
        history.length > 0 ? JSON.stringify(history) : undefined,
        systemPrompt,
      );
    } catch (error) {
      console.warn('[LitertContext] resetConversation failed:', error);
    }

    const parts: MultimodalPart[] = [{type: 'text', text: active.content}];
    this.active = true;
    let reply = '';
    try {
      reply = await this.llm.executeWithEvents(
        parts,
        (event: StreamEvent) => {
          if (!this.active) {
            return;
          }
          const text = typeof event?.text === 'string' ? event.text : '';
          if (event?.type === 'thinking') {
            sawThinkingEvent = true;
            if (text) {
              reasoning += text;
            }
          } else if (event?.type === 'token') {
            if (text) {
              content += text;
            }
          } else {
            // Tool calls and other channels are ignored by this text-only path.
            return;
          }
          if (!text) {
            return;
          }
          raw += text;

          // The published Qwen3.5-2B bundle has no `thought` channel, so the
          // runtime never emits `thinking` events: reasoning floods the answer.
          // Fall back to splitting on the `</think>` delimiter the template
          // produces (prompt opens `<think>`, so the stream starts inside the
          // thinking block). Mirrors the MNN path.
          let outContent = content;
          let outReasoning = reasoning;
          if (!sawThinkingEvent) {
            const split = splitMnnThinking(raw, thinking);
            outContent = split.content;
            outReasoning = split.reasoning;
            content = split.content;
            reasoning = split.reasoning;
          }

          try {
            callback?.({
              token: text,
              content: outContent,
              reasoning_content: outReasoning || undefined,
              accumulated_text: raw,
            });
          } catch (error) {
            console.warn('[LitertContext] token callback failed:', error);
          }
        },
        {
          maxOutputTokens,
          thinking: {enabled: thinking, tokenBudget: -1},
          ...(repetitionPenalty ? {repetitionPenalty} : {}),
        },
      );
    } finally {
      this.active = false;
    }

    // The native reply string is the full text (reasoning floods it because the
    // bundle has no thought channel). Re-split when we fell back to tag
    // parsing so reasoning and content stay separated in the final result.
    if (!sawThinkingEvent) {
      const source =
        typeof reply === 'string' && reply.length > 0 ? reply : raw;
      if (source.length > 0) {
        const split = splitMnnThinking(source, thinking);
        content = split.content;
        reasoning = split.reasoning;
        // Promote an unclosed thinking block to the visible answer.
        if (thinking && !content.trim() && reasoning.trim()) {
          content = reasoning.trim();
          reasoning = '';
        }
      }
    } else {
      const finalText =
        typeof reply === 'string' && reply.length > 0 ? reply : content;
      if (finalText !== content && finalText.length > content.length) {
        content = finalText;
      }
    }

    let stats: {
      promptTokens?: number;
      completionTokens?: number;
      timeToFirstToken?: number;
      totalTime?: number;
      tokensPerSecond?: number;
    } = {};
    try {
      stats = this.llm.getStats() || {};
    } catch {
      stats = {};
    }
    const promptN = Number(stats.promptTokens) || 0;
    const predictedN = Number(stats.completionTokens) || 0;
    const firstTokenMs = Math.max(0, Number(stats.timeToFirstToken) || 0);
    const totalMs = Math.max(0, Number(stats.totalTime) || 0);
    const decodeMs = Math.max(0, totalMs - firstTokenMs);

    const timings = normaliseTimings({
      prompt_n: promptN,
      prompt_ms: firstTokenMs,
      prompt_per_token_ms: promptN > 0 ? firstTokenMs / promptN : undefined,
      prompt_per_second:
        firstTokenMs > 0 ? promptN / (firstTokenMs / 1000) : undefined,
      predicted_n: predictedN,
      predicted_ms: decodeMs,
      predicted_per_token_ms:
        predictedN > 0 && decodeMs > 0 ? decodeMs / predictedN : undefined,
      predicted_per_second:
        decodeMs > 0
          ? predictedN / (decodeMs / 1000)
          : Number(stats.tokensPerSecond) || undefined,
    });

    return {
      text: content,
      content,
      reasoning_content: reasoning || undefined,
      timings,
      tokens_predicted: predictedN,
      tokens_evaluated: promptN,
      stopped_eos: true,
      truncated: predictedN >= maxOutputTokens,
      context_full: false,
      interrupted: false,
    };
  }

  async stopCompletion(): Promise<void> {
    // Flip the active flag first so the streaming callback stops emitting
    // chunks even before the native cancel lands (Android waits up to 2s).
    this.active = false;
    if (this.released) {
      return;
    }
    try {
      // resetConversation cancels the generating message and keeps the engine
      // loaded; the next completion replays the transcript from scratch.
      this.llm.resetConversation();
    } catch (error) {
      console.warn('[LitertContext] stop failed:', error);
    }
  }

  async tokenize(_text: string): Promise<{tokens: number[]}> {
    // LiteRT-LM exposes no tokenizer call to JS.
    return {tokens: []};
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
    return {
      prompt: toLitertMessages(messages)
        .map(m => `${m.role}: ${m.content}`)
        .join('\n'),
      chat_format: LITERT_ENGINE,
      grammar_triggers: [],
    };
  }

  async releaseMultimodal(): Promise<void> {
    // LiteRT-LM text bundles used here have no projector to release.
  }

  async release(): Promise<void> {
    if (this.released) {
      return;
    }
    this.released = true;
    this.active = false;
    try {
      await this.llm.unload();
    } catch (error) {
      console.warn('[LitertContext] unload failed:', error);
    }
    try {
      this.llm.close();
    } catch (error) {
      console.warn('[LitertContext] close failed:', error);
    }
  }
}

export const createLitertContext = (options: LitertContextOptions) =>
  LitertContext.create(options);

/**
 * A file is a LiteRT-LM model when its name ends with `.litertlm`.
 */
export const validateLitertModelFile = async (
  filePath: string,
): Promise<{name: string; size: number; filePath: string}> => {
  if (!/\.litertlm$/i.test(filePath)) {
    throw new Error('File is not a LiteRT-LM model (*.litertlm)');
  }
  const stat = await RNFS.stat(filePath);
  const size = Number(stat.size) || 0;
  if (size <= 0) {
    throw new Error('LiteRT-LM model file is empty');
  }
  const name =
    filePath
      .split('/')
      .filter(Boolean)
      .pop()
      ?.replace(/\.litertlm$/i, '') || 'LiteRT-LM model';
  return {name, size, filePath};
};
