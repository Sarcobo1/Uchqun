import type {TurboModule} from 'react-native';
import {TurboModuleRegistry} from 'react-native';

/**
 * Result of one MLX generation started by `generate()`.
 *
 * `status` follows the same contract as the LiteRT module:
 * 1 normal finish (stop token), 2 max-token finish, 3 user cancel.
 */
export interface MlxGenerateResult {
  text: string;
  promptTokens: number;
  predictedTokens: number;
  prefillMs: number;
  decodeMs: number;
  status: number;
  stopped: boolean;
}

/**
 * iOS bridge to the MLX Swift engine (mlx-swift-lm).
 *
 * Only iOS builds link the native module. Every other platform reports
 * `NativeMlxLlm === null` and hides the engine. Loaded models are directories
 * with a `config.json`, `.safetensors` weight files and tokenizer files.
 */
export interface Spec extends TurboModule {
  // Event emitter methods (NativeEventEmitter contract)
  addListener(eventName: string): void;
  removeListeners(count: number): void;

  /** True when this build/device can run MLX models. */
  isAvailable(): Promise<boolean>;
  /** Load an MLX model directory by its config.json path. Resolves a session id. */
  loadModel(configPath: string, overrideConfigJson: string): Promise<number>;
  /**
   * Stream one completion. Tokens arrive through the `MlxLlmToken` event with
   * `{requestId, token}`. Resolves with the full text and timings.
   */
  generate(
    sessionId: number,
    messagesJson: string,
    configJson: string,
    maxNewTokens: number,
    requestId: string,
  ): Promise<MlxGenerateResult>;
  /** Ask the running generation to stop. */
  stop(sessionId: number): Promise<boolean>;
  /** Check whether a session is still loaded. */
  reset(sessionId: number): Promise<boolean>;
  /** Free the native model. The session id is invalid afterwards. */
  release(sessionId: number): Promise<boolean>;
  /** Apply the model's chat template to OpenAI-style messages. */
  applyChatTemplate(sessionId: number, messagesJson: string): Promise<string>;
  /** Tokenize a string with the loaded model's tokenizer. */
  tokenize(sessionId: number, text: string): Promise<Array<number>>;
  /**
   * Copy a directory picked through the iOS document picker (file URL) into
   * app storage. Resolves the destination path.
   */
  importDirectory(treeUri: string, destPath: string): Promise<string>;
}

// `get`, not `getEnforcing`: Android and any build without the module must keep
// working and simply report the engine unavailable instead of throwing at
// import time.
const NativeMlxLlm: Spec | null =
  TurboModuleRegistry.get<Spec>('MlxLlm') ?? null;

export default NativeMlxLlm;
