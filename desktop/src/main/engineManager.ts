import {spawn} from 'node:child_process';
import type {ChildProcess} from 'node:child_process';
import {existsSync, statSync} from 'node:fs';
import * as http from 'node:http';
import {createServer} from 'node:net';
import {cpus} from 'node:os';
import * as path from 'node:path';

import type {
  ChatRequest,
  ChatResult,
  EngineId,
  EngineInfo,
  EngineMeta,
  LoadedState,
  ModelRecord,
} from '../shared/types';

const ENV_BINARY_KEYS: Record<EngineId, string> = {
  llamacpp: 'UCHQUN_LLAMA_BIN',
  ikllamacpp: 'UCHQUN_IK_LLAMA_BIN',
  nano: 'UCHQUN_NANO_BIN',
};

import {ENGINE_META} from '../shared/types';

export interface EngineManagerOptions {
  engineRoot: string;
  platform?: NodeJS.Platform;
  arch?: string;
  env?: NodeJS.ProcessEnv;
  canUseEngine?: (engine: EngineMeta) => boolean;
  onLog?: (line: string) => void;
  healthTimeoutMs?: number;
}

export interface LoadModelOptions {
  ctxSize?: number;
  gpuLayers?: number;
  threads?: number;
}

interface Session {
  engineId: EngineId;
  model: ModelRecord;
  port?: number;
  child?: ChildProcess;
  optionsKey: string;
  ctxSize?: number;
}

const delay = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

const getFreePort = (): Promise<number> =>
  new Promise((resolve, reject) => {
    const server = createServer();
    server.unref();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      server.close(error => (error ? reject(error) : resolve(port)));
    });
  });

const checkHealth = (port: number): Promise<boolean> =>
  new Promise(resolve => {
    const req = http.get(
      {host: '127.0.0.1', port, path: '/health', timeout: 1500},
      res => {
        res.resume();
        resolve(res.statusCode === 200);
      },
    );
    req.on('error', () => resolve(false));
    req.on('timeout', () => {
      req.destroy();
      resolve(false);
    });
  });

const waitForExit = (child: ChildProcess, ms: number): Promise<void> =>
  new Promise(resolve => {
    if (child.exitCode !== null) {
      resolve();
      return;
    }
    let done = false;
    const finish = () => {
      if (done) {
        return;
      }
      done = true;
      clearTimeout(timer);
      child.removeListener('exit', finish);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    child.once('exit', finish);
  });

const stopChild = async (child: ChildProcess): Promise<void> => {
  if (child.exitCode !== null) {
    return;
  }
  try {
    child.kill('SIGTERM');
  } catch {
    // already gone
  }
  await waitForExit(child, 3000);
  if (child.exitCode === null) {
    try {
      child.kill('SIGKILL');
    } catch {
      // already gone
    }
    await waitForExit(child, 1000);
  }
};

const isJsScript = (filePath: string): boolean =>
  /\.(js|mjs|cjs)$/i.test(filePath);

export class EngineManager {
  private readonly engineRoot: string;
  private readonly platform: NodeJS.Platform;
  private readonly arch: string;
  private readonly env: NodeJS.ProcessEnv;
  private readonly canUseEngine?: (engine: EngineMeta) => boolean;
  private readonly onLog?: (line: string) => void;
  private readonly healthTimeoutMs: number;
  private session: Session | null = null;
  private activeAbort: AbortController | null = null;
  private readonly logs: string[] = [];

  constructor(options: EngineManagerOptions) {
    this.engineRoot = options.engineRoot;
    this.platform = options.platform ?? process.platform;
    this.arch = options.arch ?? process.arch;
    this.env = options.env ?? process.env;
    this.canUseEngine = options.canUseEngine;
    this.onLog = options.onLog;
    this.healthTimeoutMs = options.healthTimeoutMs ?? 180_000;
  }

  private appendLog(line: string): void {
    const trimmed = line.replace(/\r$/, '');
    if (!trimmed) {
      return;
    }
    this.logs.push(trimmed);
    if (this.logs.length > 200) {
      this.logs.splice(0, this.logs.length - 200);
    }
    this.onLog?.(trimmed);
  }

  logsTail(): string {
    return this.logs.slice(-20).join('\n');
  }

  private binaryFileName(engine: EngineMeta): string {
    if (this.platform === 'win32' && !/\.[a-z0-9]+$/i.test(engine.binaryName)) {
      return `${engine.binaryName}.exe`;
    }
    return engine.binaryName;
  }

  binaryPathFor(engine: EngineMeta): string {
    const envKey = ENV_BINARY_KEYS[engine.id];
    const override = this.env[envKey]?.trim();
    if (override) {
      return path.isAbsolute(override)
        ? override
        : path.resolve(this.engineRoot, override);
    }
    return path.join(this.engineRoot, this.binaryFileName(engine));
  }

  private isSupported(engine: EngineMeta): boolean {
    if (engine.appleSiliconOnly) {
      return this.platform === 'darwin' && this.arch === 'arm64';
    }
    return this.platform === 'darwin' || this.platform === 'win32';
  }

  private unsupportedReason(engine: EngineMeta): string {
    return engine.appleSiliconOnly
      ? 'NanoAttention runs only on Apple silicon Macs with macOS 15 or later.'
      : `${engine.label} runs on macOS and Windows.`;
  }

  private binaryExists(binaryPath: string): boolean {
    try {
      return existsSync(binaryPath) && statSync(binaryPath).isFile();
    } catch {
      return false;
    }
  }

  listEngines(plusUnlocked = false): EngineInfo[] {
    return ENGINE_META.map(engine => {
      const supported = this.isSupported(engine);
      const binaryPath = this.binaryPathFor(engine);
      const exists = this.binaryExists(binaryPath);
      const available = supported && exists;
      let reason: string | undefined;
      if (!supported) {
        reason = this.unsupportedReason(engine);
      } else if (!exists) {
        reason = `Engine binary not found: ${binaryPath}`;
      }
      return {
        ...engine,
        supported,
        available,
        locked: engine.premium && !plusUnlocked,
        binaryPath,
        reason,
      };
    });
  }

  getLoaded(): LoadedState {
    if (!this.session) {
      return {loaded: false};
    }
    return {
      loaded: true,
      modelId: this.session.model.id,
      engineId: this.session.engineId,
      port: this.session.port,
    };
  }

  private buildArgs(
    engine: EngineMeta,
    model: ModelRecord,
    port: number,
    options: Required<LoadModelOptions>,
  ): string[] {
    const hostArgs = ['--host', '127.0.0.1', '--port', String(port)];
    return [
      '-m',
      model.path,
      ...hostArgs,
      '-c',
      String(options.ctxSize),
      '-t',
      String(options.threads),
      '-ngl',
      String(options.gpuLayers),
      '--jinja',
      '-a',
      'uchqun-local',
    ];
  }

  async loadModel(request: {
    engineId: EngineId;
    model: ModelRecord;
    options?: LoadModelOptions;
  }): Promise<LoadedState> {
    const engine = ENGINE_META.find(item => item.id === request.engineId);
    if (!engine) {
      throw new Error(`ENGINE_UNAVAILABLE: Unknown engine ${request.engineId}.`);
    }
    if (engine.premium && this.canUseEngine && !this.canUseEngine(engine)) {
      throw new Error(
        `PLUS_REQUIRED: ${engine.label} is a Uchqun Plus engine. Activate Plus to use it.`,
      );
    }
    if (request.model.kind !== engine.modelKind) {
      throw new Error(
        `MODEL_MISMATCH: ${engine.label} runs ${engine.modelKind.toUpperCase()} models, not ${request.model.kind.toUpperCase()}.`,
      );
    }
    if (!this.isSupported(engine)) {
      throw new Error(
        `ENGINE_UNAVAILABLE: ${this.unsupportedReason(engine)}`,
      );
    }
    const binaryPath = this.binaryPathFor(engine);
    if (!this.binaryExists(binaryPath)) {
      throw new Error(
        `ENGINE_UNAVAILABLE: Engine binary not found: ${binaryPath}`,
      );
    }
    if (!existsSync(request.model.path)) {
      throw new Error(
        `MODEL_MISSING: Model path not found: ${request.model.path}`,
      );
    }

    const options: Required<LoadModelOptions> = {
      ctxSize: Math.max(512, Math.floor(request.options?.ctxSize ?? 4096)),
      gpuLayers: Math.max(
        0,
        Math.floor(
          request.options?.gpuLayers ?? (engine.id === 'ikllamacpp' ? 0 : 99),
        ),
      ),
      threads: Math.max(
        1,
        Math.floor(
          request.options?.threads ??
            Math.max(2, Math.min(8, cpus().length || 4)),
        ),
      ),
    };
    const optionsKey = JSON.stringify({
      engineId: engine.id,
      path: request.model.path,
      options,
    });
    if (this.session && this.session.optionsKey === optionsKey) {
      return this.getLoaded();
    }
    if (this.session) {
      await this.unloadModel();
    }

    if (engine.id === 'nano') {
      // NanoAttention is a CLI engine (nano run). No background server is started
      // at load time; the model is validated and started on each chat request.
      this.session = {
        engineId: engine.id,
        model: request.model,
        optionsKey,
        ctxSize: options.ctxSize,
      };
      this.appendLog(`[engine] ${engine.label} ready (CLI engine)`);
      return this.getLoaded();
    }

    const port = await getFreePort();
    const engineArgs = this.buildArgs(engine, request.model, port, options);
    const useNode = isJsScript(binaryPath);
    const command = useNode ? process.execPath : binaryPath;
    const args = useNode ? [binaryPath, ...engineArgs] : engineArgs;

    this.appendLog(
      `[engine] starting ${engine.label}: ${command} ${args.join(' ')}`,
    );
    const child = spawn(command, args, {
      cwd: path.dirname(binaryPath),
      env: this.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const spawnState: {error: Error | null} = {error: null};
    child.on('error', error => {
      spawnState.error = error;
      this.appendLog(`[engine] spawn error: ${error.message}`);
    });
    child.stdout?.on('data', (chunk: Buffer) => {
      for (const line of chunk.toString('utf8').split('\n')) {
        this.appendLog(line);
      }
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      for (const line of chunk.toString('utf8').split('\n')) {
        this.appendLog(line);
      }
    });
    child.on('exit', (code, signal) => {
      this.appendLog(
        `[engine] exited code=${code ?? 'null'} signal=${signal ?? 'null'}`,
      );
      if (this.session && this.session.child === child) {
        this.session = null;
      }
    });

    const deadline = Date.now() + this.healthTimeoutMs;
    let ready = false;
    while (!ready) {
      const spawnFailure: Error | null = spawnState.error;
      if (spawnFailure) {
        await stopChild(child);
        throw new Error(
          `ENGINE_UNAVAILABLE: Could not start ${engine.label}: ${spawnFailure.message}`,
        );
      }
      if (child.exitCode !== null) {
        throw new Error(
          `ENGINE_START_FAILED: ${engine.label} exited with code ${child.exitCode}.\n${this.logsTail()}`,
        );
      }
      if (Date.now() > deadline) {
        await stopChild(child);
        throw new Error(
          `ENGINE_START_TIMEOUT: ${engine.label} did not become ready in time.\n${this.logsTail()}`,
        );
      }
      if (await checkHealth(port)) {
        ready = true;
        break;
      }
      await delay(150);
    }

    this.session = {
      engineId: engine.id,
      model: request.model,
      port,
      child,
      optionsKey,
    };
    this.appendLog(`[engine] ${engine.label} ready on 127.0.0.1:${port}`);
    return this.getLoaded();
  }

  async unloadModel(): Promise<LoadedState> {
    this.activeAbort?.abort();
    const session = this.session;
    this.session = null;
    if (session?.child) {
      await stopChild(session.child);
    }
    return {loaded: false};
  }

  stopChat(): void {
    this.activeAbort?.abort();
  }

  async chat(
    request: ChatRequest,
    onToken: (text: string) => void,
  ): Promise<ChatResult> {
    const session = this.session;
    if (!session) {
      throw new Error('NO_MODEL: Load a model first.');
    }
    if (session.engineId === 'nano') {
      return this.chatNano(session, request, onToken);
    }
    if (this.activeAbort) {
      throw new Error('BUSY: The model is already answering.');
    }
    const controller = new AbortController();
    this.activeAbort = controller;
    const body = {
      model: 'uchqun-local',
      messages: request.messages,
      stream: true,
      temperature: request.params.temperature,
      top_p: request.params.topP,
      top_k: request.params.topK,
      max_tokens: request.params.maxTokens,
    };
    let fullText = '';
    let finishReason = 'stop';
    try {
      const response = await fetch(
        `http://127.0.0.1:${session.port}/v1/chat/completions`,
        {
          method: 'POST',
          headers: {'Content-Type': 'application/json'},
          body: JSON.stringify(body),
          signal: controller.signal,
        },
      );
      if (!response.ok) {
        const text = await response.text().catch(() => '');
        throw new Error(
          `ENGINE_ERROR: ${response.status} ${text.slice(0, 500)}`.trim(),
        );
      }
      if (!response.body) {
        throw new Error('ENGINE_ERROR: The engine returned no response stream.');
      }
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      let done = false;
      while (!done) {
        const {value, done: streamDone} = await reader.read();
        if (streamDone) {
          break;
        }
        buffer += decoder.decode(value, {stream: true});
        let newlineIndex: number;
        while ((newlineIndex = buffer.indexOf('\n')) !== -1) {
          const line = buffer.slice(0, newlineIndex).trim();
          buffer = buffer.slice(newlineIndex + 1);
          if (!line || line.startsWith(':') || !line.startsWith('data:')) {
            continue;
          }
          const payload = line.slice(5).trim();
          if (payload === '[DONE]') {
            done = true;
            break;
          }
          let parsed: unknown;
          try {
            parsed = JSON.parse(payload);
          } catch {
            continue;
          }
          const streamError = (
            parsed as {error?: {message?: unknown}}
          )?.error;
          if (typeof streamError?.message === 'string') {
            throw new Error(`ENGINE_ERROR: ${streamError.message}`);
          }
          const choice = (parsed as {choices?: Array<Record<string, unknown>>})
            ?.choices?.[0];
          const delta = choice?.delta as {content?: unknown} | undefined;
          if (typeof delta?.content === 'string' && delta.content.length > 0) {
            fullText += delta.content;
            onToken(delta.content);
          }
          if (
            typeof choice?.finish_reason === 'string' &&
            choice.finish_reason
          ) {
            finishReason = choice.finish_reason;
          }
        }
      }
      return {text: fullText, finishReason};
    } catch (error) {
      if (
        controller.signal.aborted ||
        (error instanceof Error && error.name === 'AbortError')
      ) {
        return {text: fullText, finishReason: 'stopped'};
      }
      throw error instanceof Error ? error : new Error(String(error));
    } finally {
      if (this.activeAbort === controller) {
        this.activeAbort = null;
      }
    }
  }

  private async chatNano(
    session: Session,
    request: ChatRequest,
    onToken: (text: string) => void,
  ): Promise<ChatResult> {
    if (this.activeAbort) {
      throw new Error('BUSY: The model is already answering.');
    }
    const engine = ENGINE_META.find(item => item.id === session.engineId);
    if (!engine) {
      throw new Error(`ENGINE_UNAVAILABLE: Unknown engine ${session.engineId}.`);
    }
    const binaryPath = this.binaryPathFor(engine);
    const system = request.messages
      .filter(message => message.role === 'system')
      .map(message => message.content)
      .join('\n\n');
    const dialogue = request.messages.filter(message => message.role !== 'system');
    const prompt =
      dialogue.length === 1 && dialogue[0].role === 'user'
        ? dialogue[0].content
        : dialogue
            .map(
              message =>
                `${message.role === 'user' ? 'User' : 'Assistant'}: ${message.content}`,
            )
            .join('\n');
    if (!prompt) {
      throw new Error('INVALID_REQUEST: There is nothing to send.');
    }
    const args = [
      'run',
      session.model.path,
      '--stats',
      '--context',
      String(session.ctxSize ?? 4096),
      '--max-tokens',
      String(request.params.maxTokens),
      '--temperature',
      String(request.params.temperature),
      '--top-p',
      String(request.params.topP),
      '--top-k',
      String(request.params.topK),
    ];
    if (system) {
      args.push('--system', system);
    }

    const useNode = isJsScript(binaryPath);
    const command = useNode ? process.execPath : binaryPath;
    const spawnArgs = useNode ? [binaryPath, ...args] : args;
    const controller = new AbortController();
    this.activeAbort = controller;
    this.appendLog(`[engine] starting ${engine.label}: ${command} ${spawnArgs.join(' ')}`);
    return new Promise<ChatResult>((resolve, reject) => {
      const child = spawn(command, spawnArgs, {
        cwd: path.dirname(binaryPath),
        env: this.env,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      let fullText = '';
      let stderrTail = '';
      let spawnError: Error | null = null;
      let settled = false;
      const finish = (fn: () => void) => {
        if (settled) {
          return;
        }
        settled = true;
        controller.signal.removeEventListener('abort', killChild);
        if (this.activeAbort === controller) {
          this.activeAbort = null;
        }
        fn();
      };
      const killChild = () => {
        if (child.exitCode !== null) {
          return;
        }
        try {
          child.kill('SIGTERM');
        } catch {
          // already gone
        }
        setTimeout(() => {
          if (child.exitCode === null) {
            try {
              child.kill('SIGKILL');
            } catch {
              // already gone
            }
          }
        }, 1500).unref?.();
      };
      controller.signal.addEventListener('abort', killChild);
      child.on('error', error => {
        spawnError = error;
        this.appendLog(`[engine] spawn error: ${error.message}`);
      });
      child.stdout?.on('data', (chunk: Buffer) => {
        const text = chunk.toString('utf8');
        if (text) {
          fullText += text;
          onToken(text);
        }
      });
      child.stderr?.on('data', (chunk: Buffer) => {
        for (const line of chunk.toString('utf8').split('\n')) {
          const trimmed = line.replace(/\r$/, '');
          this.appendLog(trimmed);
          if (trimmed) {
            stderrTail = `${stderrTail}${trimmed}\n`.slice(-4000);
          }
        }
      });
      child.on('close', (code, signal) => {
        if (spawnError) {
          finish(() =>
            reject(
              new Error(
                `ENGINE_UNAVAILABLE: Could not start ${engine.label}: ${spawnError?.message}`,
              ),
            ),
          );
          return;
        }
        if (controller.signal.aborted) {
          finish(() => resolve({text: fullText, finishReason: 'stopped'}));
          return;
        }
        if (code !== 0) {
          finish(() =>
            reject(
              new Error(
                `ENGINE_ERROR: ${engine.label} exited with code ${
                  code ?? signal
                }.\n${stderrTail}`.trim(),
              ),
            ),
          );
          return;
        }
        const stopMatch = /stop:\s*(\S+)/.exec(stderrTail);
        finish(() =>
          resolve({
            text: fullText,
            finishReason:
              stopMatch && /stopped/i.test(stopMatch[1]) ? 'stopped' : 'stop',
          }),
        );
      });
      child.stdin?.on('error', () => {
        // child may close stdin early
      });
      child.stdin?.end(prompt);
    });
  }

  async dispose(): Promise<void> {
    this.stopChat();
    await this.unloadModel();
  }
}
