import type {TurboModule} from 'react-native';
import {TurboModuleRegistry} from 'react-native';

/**
 * Result of one MNN-LLM generation started by `generate()`.
 *
 * `status` is MNN's raw LlmStatus value: -1 not loaded, 0 running,
 * 1 normal finish (stop token), 2 max-token finish, 3 user cancel,
 * 4 internal error, 5 timeout.
 */
export interface MnnGenerateResult {
  text: string;
  promptTokens: number;
  predictedTokens: number;
  prefillMs: number;
  decodeMs: number;
  status: number;
  stopped: boolean;
}

/**
 * Android bridge to the MNN-LLM native engine (Alibaba MNN 3.6.1).
 *
 * Only arm64-v8a ships the native libraries. Every other platform/ABI reports
 * `isAvailable() === false` and the app hides the engine. Loaded models are
 * directories with a `config.json` (MNN export format), not GGUF files.
 */
export interface Spec extends TurboModule {
  // Event emitter methods (NativeEventEmitter contract)
  addListener(eventName: string): void;
  removeListeners(count: number): void;

  /** True when this build/device can run MNN-LLM models. */
  isAvailable(): Promise<boolean>;
  /** Load an MNN model directory by its config.json path. Resolves a session id. */
  loadModel(configPath: string, overrideConfigJson: string): Promise<number>;
  /**
   * Stream one completion. Tokens arrive through the `MnnLlmToken` event with
   * `{requestId, token}`. Resolves with the full text and timings.
   */
  generate(
    sessionId: number,
    messagesJson: string,
    configJson: string,
    maxNewTokens: number,
    requestId: string,
  ): Promise<MnnGenerateResult>;
  /** Ask the running generation to stop after the current token. */
  stop(sessionId: number): Promise<boolean>;
  /** Drop KV cache / history on a loaded session. */
  reset(sessionId: number): Promise<boolean>;
  /** Free the native model. The session id is invalid afterwards. */
  release(sessionId: number): Promise<boolean>;
  /** Apply the model's chat template to OpenAI-style messages. */
  applyChatTemplate(sessionId: number, messagesJson: string): Promise<string>;
  /** Tokenize a string with the loaded model's tokenizer. */
  tokenize(sessionId: number, text: string): Promise<Array<number>>;
  /**
   * Copy a directory picked through the Android document picker (tree URI)
   * into app storage. Needed because RNFS cannot read `content://` trees.
   * Resolves the destination path.
   */
  importDirectory(treeUri: string, destPath: string): Promise<string>;
}

// `get`, not `getEnforcing`: iOS and any build without the module must keep
// working and simply report the engine unavailable instead of throwing at
// import time.
const NativeMnnLlm: Spec | null =
  TurboModuleRegistry.get<Spec>('MnnLlm') ?? null;

export default NativeMnnLlm;
