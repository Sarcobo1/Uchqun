export type EngineId = 'llamacpp' | 'ikllamacpp' | 'nano';

export type ModelKind = 'gguf' | 'mlx';

export interface EngineMeta {
  id: EngineId;
  label: string;
  tagline: string;
  premium: boolean;
  modelKind: ModelKind;
  appleSiliconOnly?: boolean;
  binaryName: string;
}

export const ENGINE_META: readonly EngineMeta[] = [
  {
    id: 'llamacpp',
    label: 'llama.cpp',
    tagline: 'Free engine for GGUF models.',
    premium: false,
    modelKind: 'gguf',
    binaryName: 'llama-server',
  },
  {
    id: 'ikllamacpp',
    label: 'ik_llama.cpp',
    tagline: 'Plus engine for GGUF models, tuned CPU kernels.',
    premium: true,
    modelKind: 'gguf',
    binaryName: 'ik-llama-server',
  },
  {
    id: 'nano',
    label: 'NanoAttention',
    tagline: 'Plus engine for MLX model folders on Apple silicon (nanoattention).',
    premium: true,
    modelKind: 'mlx',
    appleSiliconOnly: true,
    binaryName: 'nano',
  },
];

export interface EngineInfo extends EngineMeta {
  supported: boolean;
  available: boolean;
  locked: boolean;
  binaryPath: string;
  reason?: string;
}

export interface ModelRecord {
  id: string;
  name: string;
  path: string;
  kind: ModelKind;
  size: number;
  addedAt: string;
  modelType?: string;
}

export interface PlusStatus {
  unlocked: boolean;
  source: 'license' | 'dev' | 'none';
  email?: string;
  expires?: string;
  licenseConfigured: boolean;
}

export interface LoadedState {
  loaded: boolean;
  modelId?: string;
  engineId?: EngineId;
  port?: number;
}

export type ChatRole = 'system' | 'user' | 'assistant';

export interface ChatMessage {
  role: ChatRole;
  content: string;
}

export interface GenerationParams {
  temperature: number;
  topP: number;
  topK: number;
  maxTokens: number;
}

export interface LoadRequest {
  modelId: string;
  engineId: EngineId;
}

export interface ChatRequest {
  messages: ChatMessage[];
  params: GenerationParams;
}

export interface ChatResult {
  text: string;
  finishReason: string;
}

export interface AppState {
  version: string;
  platform: string;
  arch: string;
  isAppleSilicon: boolean;
  plus: PlusStatus;
  engines: EngineInfo[];
  models: ModelRecord[];
  loaded: LoadedState;
}

export interface LicenseActivationResult {
  ok: boolean;
  error?: string;
  plus: PlusStatus;
}

export interface AddModelResult {
  cancelled?: boolean;
  model?: ModelRecord;
}

export interface DesktopApi {
  getState(): Promise<AppState>;
  activateLicense(key: string): Promise<LicenseActivationResult>;
  deactivateLicense(): Promise<PlusStatus>;
  addGGUFModel(): Promise<AddModelResult>;
  addMLXModel(): Promise<AddModelResult>;
  removeModel(id: string): Promise<ModelRecord[]>;
  loadModel(request: LoadRequest): Promise<LoadedState>;
  unloadModel(): Promise<LoadedState>;
  chat(request: ChatRequest): Promise<ChatResult>;
  stopChat(): Promise<void>;
  onToken(callback: (text: string) => void): () => void;
}
