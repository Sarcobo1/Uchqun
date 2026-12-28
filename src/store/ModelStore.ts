import {AppState, AppStateStatus, Platform, Alert} from 'react-native';
import DeviceInfo from 'react-native-device-info';

import {v4 as uuidv4} from 'uuid';
import 'react-native-get-random-values';
import {makePersistable} from 'mobx-persist-store';
import * as RNFS from '@dr.pogodin/react-native-fs';
import {comparer, computed, makeAutoObservable, runInAction, toJS} from 'mobx';
import AsyncStorage from '@react-native-async-storage/async-storage';
import {ContextParams, LlamaContext, initLlama} from 'llama.rn';
import {
  CompletionParams,
  CompletionEngine,
  toApiCompletionParams,
} from '../utils/completionTypes';

import {fetchModelFilesDetails, fetchModels} from '../api/hf';
import {profileFor} from '../api/servers';
import {
  LocalCompletionEngine,
  OpenAICompletionEngine,
} from '../api/completionEngines';

import {uiStore, hfStore} from '.';
import {urls} from '../config';
import {isPlusUnlocked, openPlus} from '../services/plus/gate';
import {serverStore} from './ServerStore';
import {routerStore} from './RouterStore';
import {chatSessionStore} from './ChatSessionStore';
import {
  GenerationSlot,
  type GenerationHolder,
  type GenerationLease,
  type YieldOutcome,
} from './generationLease';
import {
  draftCacheDefaults,
  effectiveDraftModeOf,
  resolveDraftCandidate,
  resolveDraftModelId,
  unpairedDraftCandidate,
} from './draftResolution';
import {checkGpuSupport} from '../utils/deviceCapabilities';
import {resolveDeviceSelection} from '../utils/deviceSelection';
import {
  createSiblingsFromFileDetails,
  deepMerge,
  getSHA256Hash,
  hfAsModel,
  getMmprojFiles,
  filterProjectionModels,
  formatBytes,
  inferRepoFromModelId,
  parseSizeLabel,
  processHFSearchResults,
  type SkillKey,
} from '../utils';
import {
  familyTokenMatch,
  getRecommendedProjectionModel,
  isProjectionModel,
  preferredProjectorModel,
  projectorsForLocalModel,
  searchTermFromFilename,
  type ProjectionGap,
} from '../utils/multimodalHelpers';
import {localFileSource, scanGGUFHeader} from '../utils/ggufHeader';
import {
  EMPTY_MEDIA_SUPPORT,
  hasMedia,
  isMediaGGUFKey,
  mediaCapabilitiesFromGGUFValues,
  mediaSupportOf,
  mergeMediaSupport,
  projectorIsUsable,
} from '../utils/ggufCapabilities';
import {isDraftOnlyFilename, isDraftOnlyModel} from '../utils/mtp';
import {getOriginalModelName} from '../utils/formatters';
import {stopQuietly} from '../utils/stopQuietly';
import {logPerf} from '../utils/mediaPerf';
import {omniModeGuardFor, TEXT_MODE_INSTRUCTION} from '../utils/omniMode';
import type {OnboardingPalModelEntry} from './onboarding/onboardingPals';

import {downloadManager, DownloadCancelledError} from '../services/downloads';
import {createMnnContext, isMnnModel, MNN_ENGINE} from '../services/mnn';
import {createMlxContext, isMlxModel, MLX_ENGINE} from '../services/mlx';
import {
  createLitertContext,
  isLitertModel,
  LITERT_ENGINE,
  validateLitertModelFile,
} from '../services/litert';
import {classify, ClassifyPlatform} from '../services/deviceRules/classify';
import {deriveUrl, parseDeviceRules} from '../services/deviceRules/parse';
import {fetchRules} from '../services/deviceRules/rules';
import {readDeviceSignals} from '../services/deviceRules/signals';
import {
  DeviceRules,
  DeviceSignals,
  RuleCandidate,
  RuleDraft,
  Tier,
} from '../services/deviceRules/types';

import androidRulesRaw from './bundledDeviceRules/rules.android.json';
import iosRulesRaw from './bundledDeviceRules/rules.ios.json';

// Bump when the migration logic that re-merges the persisted model list
// changes. Crossing this version runs the one-time prune-and-reconcile.
export const MODEL_LIST_VERSION = 15;

import {
  getHFDefaultSettings,
  getLocalModelDefaultSettings,
  stops,
} from '../utils/chat';
import {
  CacheType,
  ChatTemplateConfig,
  ContextInitParams,
  DraftConfig,
  HuggingFaceModel,
  Model,
  ModelFile,
  ModelOrigin,
  ModelType,
  MediaSupport,
  RemoteModelCaps,
  RemoteSessionBinding,
} from '../utils/types';
import type {Samplers} from '../utils/samplerParams';

import {ErrorState, createErrorState, isMemoryError} from '../utils/errors';
import {chatSessionRepository} from '../repositories/ChatSessionRepository';
import {hasEnoughMemory} from '../hooks/useMemoryCheck';
import {
  isHighEndDevice,
  getRecommendedThreadCount,
  getCpuCoreCount,
} from '../utils/deviceCapabilities';
import {detectThinkingCapability} from '../utils/thinkingCapabilityDetection';
import {ReasoningCapability} from '../utils/reasoningCapability';
import {toServerType} from '../utils/serverTypes';
import {capsMatchBinding, samplerDefaultsFor} from '../utils/remoteCaps';
import {resolveModelCaps} from '../utils/modelCaps';
import type {CapabilityEnv, ModelCapabilityView} from '../utils/modelCaps';
import {t} from '../locales';
import {resolveUseMmap} from '../utils/memorySettings';
import {vtrace} from '../utils/voiceTrace';
import {
  createContextInitParams,
  createDefaultContextInitParams,
} from '../utils/contextInitParamsVersions';
import NativeHardwareInfo, {MemoryStats} from '../specs/NativeHardwareInfo';
import {inferBackendType} from '../utils/flashAttnCompatibility';
import {
  ExtendedRamSetting,
  MemoryBudget,
  MemoryPlan,
  MemoryPlanReason,
  PlanInput,
  forcedExtendedPlan,
  memoryBudgetFromStats,
  physicalBytesOf,
  planModelLoad,
} from '../utils/extendedRam';
import {
  getModelMemoryRequirement,
  MemoryEstimateSettings,
  stateCacheBudgetMb,
} from '../utils/memoryEstimator';
import {loadLlamaModelInfo} from 'llama.rn';

/**
 * Factory function to create a Model object for a remote model from an OpenAI-compatible server.
 * Fills all required Model fields with sensible defaults.
 */
function createRemoteModel(params: {
  serverId: string;
  serverName: string;
  remoteModelId: string;
  modelName: string;
}): Model {
  const emptyChatTemplate = {
    name: '',
    addBosToken: false,
    addEosToken: false,
    bosToken: '',
    eosToken: '',
    chatTemplate: '',
    addGenerationPrompt: false,
  };
  return {
    id: `${params.serverId}/${params.remoteModelId}`,
    name: params.modelName,
    author: params.serverName,
    origin: ModelOrigin.REMOTE,
    isDownloaded: true,
    isLocal: false,
    size: 0,
    params: 0,
    downloadUrl: '',
    hfUrl: '',
    progress: 0,
    filename: '',
    defaultChatTemplate: emptyChatTemplate,
    chatTemplate: emptyChatTemplate,
    defaultStopWords: [],
    stopWords: [],
    defaultCompletionSettings: {} as CompletionParams,
    completionSettings: {} as CompletionParams,
    serverId: params.serverId,
    serverName: params.serverName,
    remoteModelId: params.remoteModelId,
  };
}

const answersSession = (
  caps: RemoteModelCaps | undefined,
  binding: RemoteSessionBinding,
): boolean =>
  capsMatchBinding(caps, binding, binding.modelId) &&
  caps?.samplerDefaults !== undefined;

const pairedDraftModel = (config?: DraftConfig): Model | undefined =>
  config?.mode === 'paired' ? config.draftModel : undefined;

/** A model the phone holds as a file, rather than as a repository listing. */
const isLocalFileModel = (model: Model): boolean =>
  !!model.isLocal || model.origin === ModelOrigin.LOCAL;

/** What `resolveMultimodalConfig` decided about one load: which projector, if any. */
interface MultimodalResolution {
  isMultimodalInit: boolean;
  resolvedMmProjPath?: string;
  projectionModel?: Model;
  /** Set only when nothing resolved: what the user has to do about it. */
  gap?: ProjectionGap;
}

// Survives the process it describes: written right before a native load,
// removed the moment that context answers. A copy found at the next launch
// means the load never reported back, which is how an out-of-memory kill looks
// from JavaScript — the kernel gives no error, it just takes the process.
export const LOAD_ATTEMPT_KEY = '@pocketpal/modelLoadAttempt';

// A marker older than this is a reload or a device pause, not a kill.
const LOAD_ATTEMPT_FRESH_MS = 10 * 60 * 1000;

// Load verdicts where starting the load is a gamble rather than a slowdown, so
// the user hears "the app may be closed" instead of "may be unstable".
const OUT_OF_RANGE_REASONS = new Set<MemoryPlanReason>([
  'no_backing_store',
  'beyond_backing_store',
  'crash_without_backing_store',
]);

class ModelStore {
  models: Model[] = [];
  version: number | undefined = undefined; // Persisted version
  deviceTier: Tier | null = null; // resolved device classification
  rulesVersion: string | null = null; // provenance of the preset list

  /**
   * Returns models with projection models filtered out for display purposes
   */
  get displayModels(): Model[] {
    return [...filterProjectionModels(this.models), ...this.remoteModels];
  }

  appState: AppStateStatus = AppState.currentState as AppStateStatus;
  useAutoRelease: boolean = true;
  // UI loading state - true during model load/release transitions
  isContextLoading: boolean = false;
  loadingModel: Model | undefined = undefined;

  // Unified context initialization parameters
  contextInitParams: ContextInitParams = createDefaultContextInitParams();

  max_threads: number = 4; // Will be set in constructor

  activeModelId: string | undefined = undefined;

  // Flag to track if multimodal is currently active
  isMultimodalActive: boolean = false;
  activeProjectionModelId: string | undefined = undefined;

  // Which device the attached projector's encoder actually runs on. A GPU
  // request that fell back to CPU is invisible in the frame rate unless it is
  // recorded, and it is the single biggest per-frame cost.
  multimodalDevice: 'gpu' | 'cpu' | undefined = undefined;

  // Track initialization settings for the active context
  activeContextSettings: ContextInitParams | undefined = undefined;

  context: LlamaContext | undefined = undefined;

  engine: CompletionEngine | undefined = undefined;

  activeRemoteBinding: RemoteSessionBinding | undefined = undefined;

  private postCompletionProbeFor: RemoteSessionBinding | undefined = undefined;

  lastUsedModelId: string | undefined = undefined;

  // Auto-release tracking (persistent)
  wasAutoReleased: boolean = false;
  lastAutoReleasedModelId: string | undefined = undefined;

  // System UI protection (runtime)
  private autoReleaseDisabledReasons = new Set<string>();

  MIN_CONTEXT_SIZE = 200;

  inferencing: boolean = false;
  isStreaming: boolean = false;

  // The in-flight chat run or VideoPal completion; release aborts it and
  // waits for it to end before freeing the context.
  private generationSlot = new GenerationSlot();
  private isReleasingContext = false;

  // Mutex to serialize model load/release operations to prevent memory leaks
  private contextOperationMutex: Promise<void> = Promise.resolve();

  // Last requested model ID - enables "last one wins" during rapid switching
  private pendingModelId: string | null = null;

  // Recovered local-model paths awaiting persistence. resolveLocalModelPath
  // collects (model -> re-anchored path) here instead of writing each one in
  // its own runInAction; a container change invalidates every local path at
  // once, so the batch flush turns N full store serializations into one.
  // Not in the persist list, so it is never serialized itself.
  private pendingLocalPathRecoveries: Map<Model, string> = new Map();

  // When true, the e2e benchmark runner owns the native context lifecycle.
  // Other callers (ChatView auto-load, selectModel, initContext) must defer
  // to keep the matrix's per-cell devices/n_gpu_layers from being shadowed
  // by an in-flight init that started before the matrix could configure them.
  // Runtime-only; not persisted.
  benchmarkActive: boolean = false;

  downloadError: ErrorState | null = null;
  modelLoadError: ErrorState | null = null;

  // Memory calibration variables (persisted)
  // Updated at app startup and after model release
  availableMemoryCeiling: number | undefined = undefined;
  // Updated after successful model load using GGUF estimator
  largestSuccessfulLoad: number | undefined = undefined;
  // Estimated memory of the loaded local context; undefined when none.
  loadedModelBytes: number | undefined = undefined;

  // Virtual RAM (extended RAM) — see utils/extendedRam.ts.
  // 'auto' spills into backing store when a model needs it and asks first.
  extendedRamSetting: ExtendedRamSetting = 'auto';
  // Last stats read from the system; null until the first read completes.
  memoryStats: MemoryStats | null = null;
  // How the context that is loaded now got its parameters; runtime only.
  activeMemoryPlan: MemoryPlan | undefined = undefined;
  // Model whose previous load attempt did not report back.
  lastCrashedModelId: string | undefined = undefined;
  // Plan chosen during the pre-flight check, consumed by the load itself.
  private pendingMemoryPlan: MemoryPlan | undefined = undefined;
  // Projection models orphaned by the vision heal, awaiting deletion; drained
  // every launch (see drainPendingProjectionCleanup).
  pendingProjectionCleanupIds: string[] = [];
  // Why the last media turn had no projector, refreshed by every resolution;
  // runtime only, and {kind:'none'} once one is attached.
  projectionGap: ProjectionGap = {kind: 'none'};
  // Why the last local-folder scan could not list projectors. Runtime only, so
  // the media-support sheet can say "pick the file" instead of "none found".
  projectionScanIssue: 'saf' | 'unreadable' | 'empty' | undefined = undefined;
  projectionScanError: string | undefined = undefined;
  /** The folder the last scan read and what it contained, for diagnostics. */
  projectionScanFolder: string | undefined = undefined;
  projectionScanFiles: string[] | undefined = undefined;

  constructor() {
    makeAutoObservable<
      ModelStore,
      'postCompletionProbeFor' | 'generationSlot' | 'isReleasingContext'
    >(this, {
      postCompletionProbeFor: false,
      generationSlot: false,
      isReleasingContext: false,
      isGenerationBusy: false,
      // Both read the slot, which is not observable: as computeds they would
      // keep answering with whoever held the claim the first time they were
      // asked.
      generationHolder: false,
      generationHeldMs: false,
      activeModel: computed,
      activeModelCaps: computed({equals: comparer.structural}),
      activeSamplerDefaults: computed,
      contextId: computed,
      memoryEstimateSettings: computed,
      remoteModels: computed,
      activeDownloads: computed,
    });
    makePersistable(this, {
      name: 'ModelStore',
      properties: [
        'models',
        'version',
        'deviceTier',
        'rulesVersion',
        'useAutoRelease',
        'contextInitParams',
        'lastUsedModelId',
        'wasAutoReleased',
        'lastAutoReleasedModelId',
        'availableMemoryCeiling',
        'largestSuccessfulLoad',
        'extendedRamSetting',
        'pendingProjectionCleanupIds',
      ],
      storage: AsyncStorage,
    }).then(async () => {
      await this.initializeThreadCount();
      this.initializeStore();
    });

    this.setupAppStateListener();

    // Set up download manager callbacks
    downloadManager.setCallbacks({
      onProgress: (modelId, progress) => {
        const model = this.models.find(m => m.id === modelId);
        if (model) {
          runInAction(() => {
            model.progress = progress.progress;
            model.downloadSpeed = `${progress.speed} ${uiStore.l10n.common.downloadETA}: ${progress.eta}`;
          });
        }
      },
      onComplete: async modelId => {
        const model = this.models.find(m => m.id === modelId);
        if (model) {
          runInAction(() => {
            model.progress = 100;
            model.isDownloaded = true;
          });

          // Fetch and persist GGUF metadata after download completes. The
          // projector branch reads the encoder header; the LLM branch estimates
          // memory from the core fields.
          await this.fetchAndPersistGGUFMetadata(model);
        }
      },
      onError: (modelId, error, keptProgress) => {
        console.error('Download error for model', modelId, error);
        const model = this.models.find(m => m.id === modelId);
        if (model) {
          runInAction(() => {
            model.progress = keptProgress ?? 0;
            model.isDownloaded = false;
          });
        }

        const errorState = createErrorState(error, 'download', 'huggingface', {
          modelId,
        });

        runInAction(() => {
          this.downloadError = errorState;
        });
      },
    });
  }

  private async initializeThreadCount() {
    try {
      const cores = await getCpuCoreCount();
      runInAction(() => {
        this.max_threads = cores;
      });

      // Only set recommended thread count on first launch.
      // After hydration, this.version is set if the store was previously persisted.
      // On fresh install, this.version is undefined (default).
      const isFirstLaunch = this.version === undefined;
      if (isFirstLaunch) {
        const threads = await getRecommendedThreadCount();
        runInAction(() => {
          this.contextInitParams = {
            ...this.contextInitParams,
            n_threads: threads,
          };
        });
      }
    } catch (error) {
      console.error('Failed to initialize thread count:', error);
      runInAction(() => {
        this.max_threads = 4;
      });
    }
  }

  setNThreads = (n_threads: number) => {
    runInAction(() => {
      this.contextInitParams = {
        ...this.contextInitParams,
        n_threads,
      };
    });
  };

  setCacheTypeK = (cache_type: CacheType) => {
    runInAction(() => {
      // Only allow changing cache type if flash attention is enabled
      // Support both old flash_attn and new flash_attn_type
      const flashAttnEnabled =
        this.contextInitParams.flash_attn ||
        (this.contextInitParams.flash_attn_type &&
          this.contextInitParams.flash_attn_type !== 'off');

      if (flashAttnEnabled) {
        this.contextInitParams = {
          ...this.contextInitParams,
          cache_type_k: cache_type,
        };
      }
    });
  };

  setCacheTypeV = (cache_type: CacheType) => {
    runInAction(() => {
      // Only allow changing cache type if flash attention is enabled
      // Support both old flash_attn and new flash_attn_type
      const flashAttnEnabled =
        this.contextInitParams.flash_attn ||
        (this.contextInitParams.flash_attn_type &&
          this.contextInitParams.flash_attn_type !== 'off');

      if (flashAttnEnabled) {
        this.contextInitParams = {
          ...this.contextInitParams,
          cache_type_v: cache_type,
        };
      }
    });
  };

  setNBatch = (n_batch: number) => {
    runInAction(() => {
      this.contextInitParams = {
        ...this.contextInitParams,
        n_batch,
      };
    });
  };

  setNUBatch = (n_ubatch: number) => {
    runInAction(() => {
      this.contextInitParams = {
        ...this.contextInitParams,
        n_ubatch,
      };
    });
  };

  setNContext = (n_ctx: number) => {
    runInAction(() => {
      this.contextInitParams = {
        ...this.contextInitParams,
        n_ctx,
      };
    });
  };

  setNGPULayers = (n_gpu_layers: number) => {
    runInAction(() => {
      this.contextInitParams = {
        ...this.contextInitParams,
        n_gpu_layers,
      };
    });
  };

  setImageMaxTokens = (image_max_tokens: number) => {
    runInAction(() => {
      this.contextInitParams = {
        ...this.contextInitParams,
        image_max_tokens,
      };
    });
  };

  setUseMlock = (use_mlock: boolean) => {
    runInAction(() => {
      this.contextInitParams = {
        ...this.contextInitParams,
        use_mlock,
      };
    });
  };

  setUseMmap = (use_mmap: 'true' | 'false' | 'smart') => {
    runInAction(() => {
      this.contextInitParams = {
        ...this.contextInitParams,
        use_mmap,
      };
    });
  };

  setNoExtraBufts = (no_extra_bufts: boolean) => {
    runInAction(() => {
      this.contextInitParams = {
        ...this.contextInitParams,
        no_extra_bufts,
      };
    });
  };

  setSpeculativeEnabled = (speculativeEnabled: boolean) => {
    runInAction(() => {
      this.contextInitParams = {
        ...this.contextInitParams,
        speculativeEnabled,
      };
    });
  };

  setSelectedDraftModel = (selectedDraftModelId?: string) => {
    runInAction(() => {
      this.contextInitParams = {
        ...this.contextInitParams,
        selectedDraftModelId,
      };
    });
  };

  setSpecDraftNGpuLayers = (spec_draft_n_gpu_layers: number) => {
    runInAction(() => {
      this.contextInitParams = {
        ...this.contextInitParams,
        spec_draft_n_gpu_layers,
      };
    });
  };

  setSpecDraftCacheTypeK = (spec_draft_cache_type_k: CacheType) => {
    runInAction(() => {
      this.contextInitParams = {
        ...this.contextInitParams,
        spec_draft_cache_type_k,
      };
    });
  };

  setSpecDraftCacheTypeV = (spec_draft_cache_type_v: CacheType) => {
    runInAction(() => {
      this.contextInitParams = {
        ...this.contextInitParams,
        spec_draft_cache_type_v,
      };
    });
  };

  /**
   * Get effective context initialization parameters with constraints applied
   * This is the unified method that replaces both getEffectiveBatchValues and getEffectiveInitSettings
   */
  getEffectiveContextInitParams = async (
    filePath?: string,
    draftConfig?: DraftConfig,
  ): Promise<Omit<ContextParams, 'model'>> => {
    // Apply batch constraints
    const effectiveContext = this.contextInitParams.n_ctx;
    const effectiveBatch = Math.min(
      this.contextInitParams.n_batch,
      effectiveContext,
    );
    const effectiveUBatch = Math.min(
      this.contextInitParams.n_ubatch,
      effectiveBatch,
    );

    // Resolve the effective use_mmap value based on the setting
    const currentUseMmap = this.contextInitParams.use_mmap;
    let effectiveUseMmap: boolean;

    if (currentUseMmap === 'smart') {
      // Handle 'smart' option
      effectiveUseMmap = filePath
        ? await resolveUseMmap('smart', filePath)
        : true;
    } else if (currentUseMmap === 'true') {
      effectiveUseMmap = true;
    } else if (currentUseMmap === 'false') {
      effectiveUseMmap = false;
    } else {
      // Default fallback
      effectiveUseMmap = true;
    }

    const mode = draftConfig?.mode ?? 'off';
    const speculative = mode !== 'off';

    // Handle flash_attn_type (v2.0) - platform-specific default
    const flashAttnModeDefault =
      mode === 'paired'
        ? 'off'
        : mode === 'embedded'
          ? 'auto'
          : Platform.OS === 'ios'
            ? 'auto'
            : 'off';
    const flash_attn_type =
      this.contextInitParams.flash_attn_type ?? flashAttnModeDefault;

    // Build the params object, filtering out undefined values
    const params: Partial<Omit<ContextParams, 'model'>> = {
      n_ctx: effectiveContext,
      n_batch: effectiveBatch,
      n_ubatch: effectiveUBatch,
      n_threads: this.contextInitParams.n_threads,
      flash_attn_type, // NEW: replaces flash_attn boolean
      cache_type_k: this.contextInitParams.cache_type_k,
      cache_type_v: this.contextInitParams.cache_type_v,
      n_gpu_layers: this.contextInitParams.n_gpu_layers ?? 99,
      devices: this.contextInitParams.devices?.slice(),
      kv_unified: this.contextInitParams.kv_unified ?? true, // NEW (default true!)
      n_parallel: this.contextInitParams.n_parallel ?? 1, // NEW (1 for blocking mode only)
      use_mlock: this.contextInitParams.use_mlock,
      use_mmap: effectiveUseMmap,
      no_extra_bufts: this.contextInitParams.no_extra_bufts,
      state_cache_budget_mb: stateCacheBudgetMb(this.deviceTier),
    };

    if (speculative) {
      // llama.rn's speculative type set stays empty without spec_type — nothing engages.
      params.spec_type = 'draft-mtp';

      // llama.rn throws on spec_draft_n_max <= 0 with DRAFT_MTP.
      params.spec_draft_n_max =
        this.contextInitParams.spec_draft_n_max !== undefined
          ? Math.max(1, this.contextInitParams.spec_draft_n_max)
          : undefined;
      params.spec_draft_n_min = this.contextInitParams.spec_draft_n_min;
      params.spec_draft_p_min = this.contextInitParams.spec_draft_p_min;
      params.spec_draft_p_split = this.contextInitParams.spec_draft_p_split;

      const cacheDefaults = draftCacheDefaults(mode, flash_attn_type === 'on');
      params.spec_draft_cache_type_k =
        this.contextInitParams.spec_draft_cache_type_k ?? cacheDefaults.k;
      // With flash attention explicitly off a quantized draft V cache can
      // never load (llama.cpp hard-refuses it) — clamp even an explicit pick.
      const draftV =
        this.contextInitParams.spec_draft_cache_type_v ?? cacheDefaults.v;
      params.spec_draft_cache_type_v =
        flash_attn_type === 'off' && draftV !== CacheType.F16
          ? CacheType.F16
          : draftV;

      if (draftConfig?.mode === 'paired') {
        params.model_draft = draftConfig.resolvedDraftPath;
        params.is_model_draft_asset = false;
        params.spec_draft_n_gpu_layers =
          this.contextInitParams.spec_draft_n_gpu_layers ?? 99;
      } else {
        params.spec_draft_n_gpu_layers =
          this.contextInitParams.spec_draft_n_gpu_layers;
      }
    }

    Object.assign(
      params,
      await resolveDeviceSelection({
        devices: params.devices,
        n_gpu_layers: params.n_gpu_layers,
      }),
    );

    // Remove undefined values from the params object
    return Object.fromEntries(
      Object.entries(params).filter(([_, value]) => value !== undefined),
    ) as Omit<ContextParams, 'model'>;
  };

  // Legacy methods for backward compatibility

  /** @deprecated Use getEffectiveContextInitParams instead */
  getEffectiveBatchValues = () => {
    const effectiveContext = this.contextInitParams.n_ctx;
    const effectiveBatch = Math.min(
      this.contextInitParams.n_batch,
      effectiveContext,
    );
    const effectiveUBatch = Math.min(
      this.contextInitParams.n_ubatch,
      effectiveBatch,
    );

    return {
      n_ctx: effectiveContext,
      n_batch: effectiveBatch,
      n_ubatch: effectiveUBatch,
    };
  };

  /** @deprecated Use getEffectiveContextInitParams instead */
  getEffectiveInitSettings = async (
    filePath?: string,
  ): Promise<Omit<ContextParams, 'model'>> => {
    return this.getEffectiveContextInitParams(filePath);
  };

  /** @deprecated Use getEffectiveBatchValues instead */
  getEffectiveValues = () => {
    return this.getEffectiveBatchValues();
  };

  // Drafts downloaded before draft detection existed were classified as
  // vision models (their repo carries an mmproj); re-derive so they heal.
  // The pairing may have auto-downloaded that mmproj, and projection models
  // are only reachable through a multimodal model's UI — which the heal
  // removes — so the cleared ids are recorded (persisted with the same write
  // that strips the pairing) and drained after download state is synced.
  healDraftVisionClassification = () => {
    runInAction(() => {
      this.models.forEach(model => {
        // A downloaded record without ggufMetadata is only draft-classified by
        // its filename; wait for the header backfill so it can veto first.
        if (model.isDownloaded && !model.ggufMetadata) {
          return;
        }
        if (model.supportsMultimodal && isDraftOnlyModel(model)) {
          const cleared = new Set(this.pendingProjectionCleanupIds);
          model.compatibleProjectionModels?.forEach(id => cleared.add(id));
          if (model.defaultProjectionModel) {
            cleared.add(model.defaultProjectionModel);
          }
          this.pendingProjectionCleanupIds = [...cleared];
          model.supportsMultimodal = false;
          model.capabilities = model.capabilities?.filter(c => c !== 'vision');
          model.compatibleProjectionModels = undefined;
          model.defaultProjectionModel = undefined;
          model.visionEnabled = undefined;
        }
      });
    });
  };

  /**
   * Delete projection models the heal orphaned. Runs every launch: an id
   * stays queued while its download is still in flight or its deletion
   * fails, so a kill or an unfinished mmproj download cannot strand the
   * file forever. An id whose projection model has downloaded dependents is
   * legitimately shared — dropped, never deleted.
   */
  drainPendingProjectionCleanup = async () => {
    if (this.pendingProjectionCleanupIds.length === 0) {
      return;
    }
    const remaining: string[] = [];
    for (const id of this.pendingProjectionCleanupIds) {
      const projection = this.models.find(m => m.id === id);
      if (!projection || projection.modelType !== ModelType.PROJECTION) {
        continue;
      }
      if (this.getDownloadedLLMsUsingProjectionModel(id).length > 0) {
        continue;
      }
      if (downloadManager.isDownloading(id)) {
        remaining.push(id);
        continue;
      }
      if (!projection.isDownloaded) {
        continue;
      }
      try {
        await this.deleteModel(projection);
        if (this.models.find(m => m.id === id)?.isDownloaded) {
          remaining.push(id);
        }
      } catch (error) {
        console.warn('[ModelStore] orphaned projection cleanup failed:', error);
        remaining.push(id);
      }
    }
    runInAction(() => {
      this.pendingProjectionCleanupIds = remaining;
    });
  };

  initializeStore = async () => {
    const storedVersion = this.version || 0;
    console.log('models: ', this.models);

    this.healDraftVisionClassification();

    // Sync download manager with active downloads
    await downloadManager.syncWithActiveDownloads(this.models);

    // After the sync so an in-flight mmproj download is visible and waits. A
    // failure retries next launch; it must not abort the rest of init.
    try {
      await this.drainPendingProjectionCleanup();
    } catch (error) {
      console.warn('[ModelStore] projection cleanup drain failed:', error);
    }

    // Apply the bundled offline floor immediately (no network) so the list is
    // never empty while a slow rules fetch is in flight, then merge/reconcile.
    const presets = await this.resolvePresets();

    if (storedVersion < MODEL_LIST_VERSION) {
      await this.mergeModelLists(presets);
      // mergeModelLists awaits the download-status checks (which re-anchor stale
      // container paths), so pruning here — as the non-migration branch does —
      // is now safe: a recoverable local model has already been settled and will
      // not be dropped as missing.
      this.removeInvalidLocalModels();
      // Only finalize the one-time migration once presets actually resolved.
      // An empty result signals a transient resolve failure (e.g. the RAM read
      // rejected); leave the version unbumped so the migration retries next
      // launch instead of locking in an empty default list.
      if (presets.length > 0) {
        runInAction(() => {
          this.version = MODEL_LIST_VERSION;
        });
      }
    } else {
      this.reconcilePresets(presets);
      await this.initializeDownloadStatus();
      this.removeInvalidLocalModels();
    }

    // An imported model's projector is a file, not a repository listing, and
    // imports predate the folder scan — pair them before any UI can offer a
    // camera or a mic to a model that has the encoder on disk.
    await this.healLocalProjectionLinks();

    // Projectors downloaded by an older build carry no header capabilities;
    // probe them before chat asks what the model can see or hear.
    try {
      await this.hydrateMediaSupport();
    } catch (error) {
      console.warn('[ModelStore] media-support hydration failed:', error);
    }
    await this.recoverMissingCompanions();

    // Upgrade past the bundled floor to the online rules override in the
    // background; reconcile (id-keyed, dedup) folds in any newer set.
    this.upgradeToFetchedRules();
    await this.initializeGpuSettings(); // Should be awaited to ensure GPU settings are applied before initializing context

    // A load that never reported back is only knowable at the next launch, and
    // it has to be known before anything can ask for that model again.
    await this.adoptLoadCrashMarker();
    await this.refreshMemoryStats();

    // Initialize available memory ceiling at app startup if not set
    if (this.availableMemoryCeiling === undefined) {
      try {
        const availableBytes = await NativeHardwareInfo.getAvailableMemory();
        runInAction(() => {
          this.availableMemoryCeiling = availableBytes;
        });
      } catch (error) {
        // Fallback when native call fails
        console.warn(
          '[ModelStore] Native getAvailableMemory failed, using fallback:',
          error,
        );
        const totalMemory = await DeviceInfo.getTotalMemory();
        // Use conservative heuristic: min(60% of RAM, RAM - 1.2GB)
        const fallbackCeiling = Math.min(
          totalMemory * 0.6,
          totalMemory - 1.2 * 1e9,
        );
        runInAction(() => {
          this.availableMemoryCeiling = Math.max(fallbackCeiling, 0); // Ensure non-negative
        });
      }
    }

    // Load missing GGUF metadata for downloaded models (background, non-blocking)
    this.loadMissingGGUFMetadata();

    // Register any .litertlm bundle sitting in the local folder that is not yet
    // in the model list (e.g. copied in manually or left over from a failed import).
    await this.registerOrphanedLitertModels();

    // Check if we need to reload an auto-released model (for app restarts)
    this.checkAndReloadAutoReleasedModel();
  };

  // Synthesize the minimal {hfModel, modelFile} pair the unchanged hfAsModel
  // reads from a thin candidate, with no network. The deterministic downloadUrl
  // is set here; HF-derivable data (oid/lfs/templates) resolves at download. A
  // multimodal candidate's explicit mmproj is synthesized into a sibling so
  // vision detection pairs the projector and its size enters the fit check.
  private candidateToPair = (
    candidate: RuleCandidate,
  ): {hfModel: HuggingFaceModel; modelFile: ModelFile} => {
    const modelFile: ModelFile = {
      rfilename: candidate.hfFilename,
      url: deriveUrl(candidate.hfRepo, candidate.hfFilename),
      size: candidate.sizeBytes,
    };
    const siblings: ModelFile[] | undefined = candidate.mmproj
      ? [
          {rfilename: candidate.hfFilename, size: candidate.sizeBytes},
          {
            rfilename: candidate.mmproj.hfFilename,
            url: deriveUrl(
              candidate.mmproj.hfRepo,
              candidate.mmproj.hfFilename,
            ),
            size: candidate.mmproj.sizeBytes,
          },
        ]
      : undefined;
    const hfModel = {
      id: candidate.hfRepo,
      author: candidate.hfRepo.split('/')[0],
      url: `https://huggingface.co/${candidate.hfRepo}`,
      specs: {gguf: {total: candidate.params ?? 0}},
      siblings,
    } as unknown as HuggingFaceModel;
    return {hfModel, modelFile};
  };

  // A draft usually lives in a repo other than its target's, so unlike mmproj it
  // cannot be an hfAsModel sibling and needs its own {hfModel, modelFile} pair.
  private draftToStub = (draft: RuleDraft): Model => {
    const modelFile: ModelFile = {
      rfilename: draft.hfFilename,
      url: deriveUrl(draft.hfRepo, draft.hfFilename),
      size: draft.sizeBytes,
    };
    const hfModel = {
      id: draft.hfRepo,
      author: draft.hfRepo.split('/')[0],
      url: `https://huggingface.co/${draft.hfRepo}`,
      specs: {gguf: {total: 0}},
      siblings: undefined,
    } as unknown as HuggingFaceModel;
    return {...hfAsModel(hfModel, modelFile), modelType: ModelType.DRAFT};
  };

  // Materialize the device-tier preset list from rules. Each thin candidate is
  // turned into the minimal pair hfAsModel reads (candidateToPair), so the
  // result is origin:HF, identical to an HF-browser add. Multimodal candidates
  // also push their mmproj projector stub (mirrors addHFModel) so the projection
  // is resolvable for download. Deduped by model.id (author/repo/filename),
  // first wins.
  resolvePresetModels = (
    rules: DeviceRules,
    signals: DeviceSignals,
  ): Model[] => {
    const tier = classify(
      signals,
      rules.classifier,
      Platform.OS as ClassifyPlatform,
    );
    const flat = rules.tiers[tier].models.flatMap(candidate => {
      const {hfModel, modelFile} = this.candidateToPair(candidate);
      const llm = hfAsModel(hfModel, modelFile);
      let named = candidate.displayName
        ? {...llm, name: candidate.displayName}
        : llm;

      const extras: Model[] = [];
      if (named.supportsMultimodal) {
        const projModels = getMmprojFiles(hfModel.siblings || []).map(file =>
          hfAsModel(hfModel, file),
        );
        extras.push(...projModels);
      }
      if (candidate.draft) {
        const draftStub = this.draftToStub(candidate.draft);
        named = {...named, defaultDraftModel: draftStub.id};
        extras.push(draftStub);
      }
      return [named, ...extras];
    });

    // Dedup on the full model id (author/repo/filename) so two authors sharing a
    // repo name + filename don't collapse. The id also spans origins, matching a
    // legacy origin:PRESET download against a new origin:HF rule entry.
    const seen = new Set<string>();
    const presets: Model[] = [];
    for (const model of flat) {
      if (seen.has(model.id)) {
        continue;
      }
      seen.add(model.id);
      presets.push({...model, isRulePreset: true});
    }
    return presets;
  };

  // Resolve the preset list from the bundled offline floor only — no network. This
  // populates the model list immediately on first launch so a slow or hanging
  // rules fetch can never leave the list empty. The fetched online override is
  // applied afterwards by upgradeToFetchedRules (fire-and-forget).
  private resolvePresets = async (): Promise<Model[]> => {
    try {
      const signals = await readDeviceSignals();
      const bundledRaw = Platform.OS === 'ios' ? iosRulesRaw : androidRulesRaw;
      const rules = parseDeviceRules(bundledRaw, DeviceInfo.getVersion());
      const tier = classify(
        signals,
        rules.classifier,
        Platform.OS as ClassifyPlatform,
      );
      runInAction(() => {
        this.deviceTier = tier;
        this.rulesVersion = rules.rulesVersion;
      });
      return this.resolvePresetModels(rules, signals);
    } catch (error) {
      console.warn('[ModelStore] preset resolution failed:', error);
      return [];
    }
  };

  // Fetch the online rules override and, if it parses to a usable rule set,
  // re-classify and reconcile so the list upgrades past the bundled floor. Runs
  // off the first-population path (fire-and-forget); any failure leaves the
  // already-applied bundled presets in place.
  private upgradeToFetchedRules = async (): Promise<void> => {
    try {
      const fetched = await fetchRules(DeviceInfo.getVersion());
      if (!fetched) {
        return;
      }
      const signals = await readDeviceSignals();
      const tier = classify(
        signals,
        fetched.classifier,
        Platform.OS as ClassifyPlatform,
      );
      runInAction(() => {
        this.deviceTier = tier;
        this.rulesVersion = fetched.rulesVersion;
      });
      this.reconcilePresets(this.resolvePresetModels(fetched, signals));
    } catch (error) {
      console.warn('[ModelStore] fetched-rules upgrade failed:', error);
    }
  };

  // Reconcile the freshly-resolved rule presets into the model list. Keyed on the
  // full model id (author/repo/filename), which spans origins: a downloaded
  // legacy PRESET and a new origin:HF rule entry share it, so the kept download
  // suppresses the rule stub (no duplicate card, no re-download).
  //
  // Two-sided so the list stays equal to the current rule set:
  //  - prune non-downloaded rule-provenance stubs no longer in the fresh set
  //    (a newer rulesVersion dropped them, or the device re-tiered). Downloaded
  //    models of any origin and user-added HF/LOCAL models are never pruned.
  //  - append the fresh presets not already represented by a kept model.
  reconcilePresets = (presets: Model[]) => {
    if (presets.length === 0) {
      return;
    }
    const freshIds = new Set(presets.map(p => p.id));
    const kept = this.models.filter(
      m => !(m.isRulePreset && !m.isDownloaded && !freshIds.has(m.id)),
    );
    const existing = new Set(kept.map(m => m.id));
    const toAdd = presets.filter(p => !existing.has(p.id));
    if (kept.length === this.models.length && toAdd.length === 0) {
      return;
    }
    runInAction(() => {
      this.models = [...kept, ...toAdd];
    });
  };

  mergeModelLists = (presets: Model[] = []) => {
    // The default list is data-driven: rule-resolved origin:HF presets replace
    // the old static PRESET array. Keep every downloaded model regardless of
    // origin, drop non-downloaded PRESET stubs, then reconcile the resolved
    // presets in by model.id (author/repo/filename, origin-spanning) so a kept
    // legacy PRESET download suppresses its rule stub.
    const mergedModels = [...this.models].filter(
      model => model.origin !== ModelOrigin.PRESET || model.isDownloaded,
    );

    // Handle HF and LOCAL models
    mergedModels.forEach(model => {
      if (
        model.origin === ModelOrigin.HF ||
        model.origin === ModelOrigin.LOCAL ||
        model.isLocal
      ) {
        // Reset default settings
        if (model.origin === ModelOrigin.LOCAL || model.isLocal) {
          const defaultSettings = getLocalModelDefaultSettings();
          model.defaultChatTemplate = {...defaultSettings.chatTemplate};
          model.defaultStopWords = defaultSettings.completionParams.stop;
        } else if (model.origin === ModelOrigin.HF) {
          const defaultSettings = getHFDefaultSettings(
            model.hfModel as HuggingFaceModel,
          );
          model.defaultChatTemplate = {...defaultSettings.chatTemplate};
          model.defaultStopWords = defaultSettings.completionParams.stop;
        }

        // Update current settings while preserving any customizations
        model.chatTemplate = deepMerge(
          model.chatTemplate || {},
          model.defaultChatTemplate,
        );
        model.stopWords = [
          ...(model.stopWords || []),
          ...(model.defaultStopWords || []),
        ];

        // Infer repo from model.id if missing (for existing HF models)
        if (model.origin === ModelOrigin.HF && !model.repo) {
          const inferredRepo = inferRepoFromModelId(model.id);
          if (inferredRepo) {
            model.repo = inferredRepo;
            console.log(
              `[ModelStore] Inferred repo "${inferredRepo}" from model.id: ${model.id}`,
            );
          }
        }
      }
    });

    runInAction(() => {
      this.models = mergedModels;
    });

    this.reconcilePresets(presets);

    // Returned (not awaited) so callers inside runInAction can stay sync while
    // initializeStore can still await settlement before pruning local models.
    return this.initializeDownloadStatus();
  };

  setupAppStateListener = () => {
    AppState.addEventListener('change', this.handleAppStateChange);
  };

  // Auto-release management methods
  disableAutoRelease = (reason: string) => {
    this.autoReleaseDisabledReasons.add(reason);
    console.log(
      `Auto-release disabled: ${reason}`,
      Array.from(this.autoReleaseDisabledReasons),
    );
  };

  enableAutoRelease = (reason: string) => {
    this.autoReleaseDisabledReasons.delete(reason);
    console.log(
      `Auto-release enabled: ${reason}`,
      Array.from(this.autoReleaseDisabledReasons),
    );
  };

  get isAutoReleaseEnabled() {
    return this.useAutoRelease && this.autoReleaseDisabledReasons.size === 0;
  }

  private markAutoReleased = (modelId: string) => {
    // Skip auto-release for remote models (no native context to release)
    const model = this.activeModel;
    if (model?.origin === ModelOrigin.REMOTE) {
      return;
    }
    console.log('Marking auto-released: ', modelId);
    runInAction(() => {
      this.wasAutoReleased = true;
      this.lastAutoReleasedModelId = modelId;
    });
  };

  private clearAutoReleaseFlags = () => {
    console.log('Clearing auto-release flags');
    runInAction(() => {
      this.wasAutoReleased = false;
      this.lastAutoReleasedModelId = undefined;
    });
  };

  checkAndReloadAutoReleasedModel = async () => {
    if (this.wasAutoReleased && this.lastAutoReleasedModelId) {
      // Skip if the auto-released model ID refers to a remote model
      if (this.lastAutoReleasedModelId.includes('/')) {
        const remoteModel = this.remoteModels.find(
          m => m.id === this.lastAutoReleasedModelId,
        );
        if (remoteModel) {
          this.clearAutoReleaseFlags();
          return;
        }
      }
      const model = this.models.find(
        m => m.id === this.lastAutoReleasedModelId && m.isDownloaded,
      );
      this.clearAutoReleaseFlags();
      if (model) {
        this.pendingModelId = model.id;
        await this.contextOperationMutex;
        if (this.pendingModelId !== model.id || this.wasAutoReleased) {
          return;
        }
        console.log('Reloading auto-released model:', model.id);
        await this.initContext(model);
      }
    }
  };

  handleAppStateChange = async (nextAppState: AppStateStatus) => {
    const prevAppState = this.appState;
    runInAction(() => {
      this.appState = nextAppState;
    });
    console.log(`App state change: ${prevAppState} → ${nextAppState}`);

    if (
      prevAppState.match(/inactive|background/) &&
      nextAppState === 'active'
    ) {
      // Coming to foreground - check if we need to reload auto-released model
      await this.checkAndReloadAutoReleasedModel();
      this.probeSessionCapsIfUnanswered();
    } else if (prevAppState === 'active' && nextAppState === 'inactive') {
      // active → inactive: NO action (per requirements)
      console.log('Active → Inactive: No auto-release action');
    } else if (prevAppState === 'inactive' && nextAppState === 'background') {
      // inactive → background: release if enabled
      // Skip for remote models — no native context to release, and
      // releaseContext() would clear the engine with no reload path.
      if (
        this.isAutoReleaseEnabled &&
        this.activeModelId &&
        this.activeModel?.origin !== ModelOrigin.REMOTE &&
        !require('./ApiServerStore').apiServerStore.isRunning
      ) {
        console.log('Inactive → Background: Auto-releasing context');
        this.markAutoReleased(this.activeModelId);
        await this.releaseContext();
      }
    } else if (prevAppState === 'active' && nextAppState === 'background') {
      // active → background: release if enabled (direct transition)
      // Skip for remote models — same reason as above.
      if (
        this.isAutoReleaseEnabled &&
        this.activeModelId &&
        this.activeModel?.origin !== ModelOrigin.REMOTE &&
        !require('./ApiServerStore').apiServerStore.isRunning
      ) {
        console.log('Active → Background: Auto-releasing context');
        this.markAutoReleased(this.activeModelId);
        await this.releaseContext();
      }
    }
  };

  /**
   * Remote models are exempt from auto-release, so a session survives
   * backgrounding, but its capability probe may not have: iOS can tear the
   * request down, and the first probe is the one that raises the local-network
   * prompt, so a grant always arrives after it already failed. A server
   * repointed away from the session's url is skipped: it cannot answer for it.
   */
  private probeSessionCapsIfUnanswered = (): boolean => {
    const binding = this.activeRemoteBinding;
    if (
      !binding ||
      answersSession(serverStore.remoteCaps[binding.modelId], binding)
    ) {
      return false;
    }
    const server = serverStore.servers.find(s => s.id === binding.serverId);
    if (
      !server ||
      server.url !== binding.url ||
      !profileFor(server.serverType).hasProps
    ) {
      return false;
    }
    serverStore
      .fetchRemoteModelCaps(binding.serverId, binding.remoteModelId)
      .catch(() => {});
    return true;
  };

  /**
   * A llama.cpp router proxies GET /props to the model only with autoload on,
   * so the probe fired at selection time cannot land for a model that is not
   * resident yet. The first finished completion guarantees residency.
   */
  reprobeRemoteCapsAfterCompletion = (): void => {
    const binding = this.activeRemoteBinding;
    if (this.postCompletionProbeFor === binding) {
      return;
    }
    if (this.probeSessionCapsIfUnanswered()) {
      this.postCompletionProbeFor = binding;
    }
  };

  reinitializeContext = async () => {
    if (this.activeModelId) {
      const model = this.models.find(m => m.id === this.activeModelId);
      if (model) {
        await this.initContext(model);
      }
    }
  };

  /**
   * Determines the full path for a model file on the device's storage.
   * This path is used for multiple purposes:
   * - As the destination path when downloading a model
   * - To check if a model is downloaded (by checking file existence at this path)
   * - To access the model file for operations like context initialization or deletion
   *
   * Path structure varies by model origin:
   * - LOCAL: Uses the model's fullPath property
   * - PRESET: Checks both legacy path (DocumentDirectoryPath/filename) and
   *          new path (DocumentDirectoryPath/models/preset/author/filename)
   * - HF: Uses DocumentDirectoryPath/models/hf/author/filename
   *
   * IMPORTANT: This logic is duplicated in native Swift code for iOS Shortcuts
   * See: ios/PocketPal/AppIntents/PalDataProvider.swift - parseModelPath() method
   * If we modify this function, we need to update the Swift version as well.
   *
   * @param model - The model object containing necessary metadata (origin, filename, author, etc.)
   * @returns Promise<string> - The full path where the model file is or should be stored
   * @throws Error if filename is undefined or if fullPath is undefined for local models
   */
  getModelFullPath = async (model: Model): Promise<string> => {
    // For local models, use the fullPath
    if (model.isLocal || model.origin === ModelOrigin.LOCAL) {
      if (!model.fullPath) {
        throw new Error('Full path is undefined for local model');
      }
      return this.resolveLocalModelPath(model);
    }

    if (!model.filename) {
      throw new Error('Model filename is undefined');
    }

    // For preset models, check both old and new paths
    if (model.origin === ModelOrigin.PRESET) {
      const author = model.author || 'unknown';
      const repo = model.repo || 'unknown';

      // Very old path (deprecated, for backwards compatibility)
      const veryOldPath = `${RNFS.DocumentDirectoryPath}/${model.filename}`;

      // Old path (deprecated, for backwards compatibility)
      const oldPath = `${RNFS.DocumentDirectoryPath}/models/preset/${author}/${model.filename}`;

      // New path structure includes repository name
      const newPath = `${RNFS.DocumentDirectoryPath}/models/preset/${author}/${repo}/${model.filename}`;

      // Check if file exists at very old path first (for backwards compatibility)
      try {
        if (await RNFS.exists(veryOldPath)) {
          return veryOldPath;
        }
      } catch (err) {
        console.log('Error checking very old preset path:', err);
      }

      // Check if file exists at old path (for backwards compatibility)
      try {
        if (await RNFS.exists(oldPath)) {
          return oldPath;
        }
      } catch (err) {
        console.log('Error checking old preset path:', err);
      }

      // Otherwise use new path
      return newPath;
    }

    // For HF models, use author/repo/model structure with backwards compatibility
    if (model.origin === ModelOrigin.HF) {
      const author = model.author || 'unknown';

      // Try to get repo from model, or infer from model.id, or fallback to 'unknown'
      let repo = model.repo;
      if (!repo) {
        repo = inferRepoFromModelId(model.id) || 'unknown';
      }

      // Old path structure (for backwards compatibility)
      const oldPath = `${RNFS.DocumentDirectoryPath}/models/hf/${author}/${model.filename}`;

      // New path structure includes repository name
      const newPath = `${RNFS.DocumentDirectoryPath}/models/hf/${author}/${repo}/${model.filename}`;

      // Check if file exists at old path (backwards compatibility)
      // This handles: existing downloads, models after reset, models after app update
      try {
        if (await RNFS.exists(oldPath)) {
          return oldPath;
        }
      } catch (err) {
        console.log('Error checking old HF model path:', err);
      }

      // Otherwise use new path
      return newPath;
    }

    // Fallback (shouldn't reach here)
    console.error('should not reach here. model: ', model);
    return `${RNFS.DocumentDirectoryPath}/${model.filename}`;
  };

  /**
   * Re-anchors a LOCAL model's stored absolute path onto the current app
   * container.
   *
   * `fullPath` is persisted verbatim when the file is imported. On iOS the app
   * container UUID can change (OS upgrade, backup/restore, reinstall), which
   * invalidates every stored absolute path even though the file is still on
   * disk under the new container. Imported models are copied into
   * `<DocumentDirectoryPath>/models/local`, so the segment from `models/local`
   * onward is stable and can be re-joined to the *current* documents path.
   *
   * Returns the recovered path (persistence is batched via
   * flushPendingLocalPathRecoveries) when the original is missing but the
   * re-anchored one exists; otherwise returns the stored path unchanged so
   * existing not-found handling still applies.
   *
   * IMPORTANT: this re-anchoring is duplicated in native Swift for iOS
   * Shortcuts — see the LOCAL branch of parseModelPath() in
   * ios/PocketPal/AppIntents/PalDataProvider.swift. Keep the two in sync; the
   * shared '/models/local/' marker must match on both sides.
   */
  resolveLocalModelPath = async (model: Model): Promise<string> => {
    const storedPath = model.fullPath!;

    // A rejected exists() must not escape: getModelFullPath is treated as
    // non-throwing by every consumer, and deleteModel awaits it *outside* its
    // try (a throw would abort the delete before the unlink). An indeterminate
    // check is degraded to "not present" — recovery is attempted, and if it is
    // also indeterminate we fall through to the stored path so the existing
    // not-found handling still applies.
    const pathExists = async (path: string): Promise<boolean> => {
      try {
        return await RNFS.exists(path);
      } catch (err) {
        console.warn(
          '[ModelStore] exists() check failed while resolving local path:',
          {modelId: model.id, path, err},
        );
        return false;
      }
    };

    if (await pathExists(storedPath)) {
      return storedPath;
    }

    const marker = '/models/local/';
    const markerIndex = storedPath.indexOf(marker);
    if (markerIndex === -1) {
      return storedPath;
    }

    const recoveredPath = `${RNFS.DocumentDirectoryPath}${storedPath.slice(
      markerIndex,
    )}`;
    if (recoveredPath === storedPath || !(await pathExists(recoveredPath))) {
      return storedPath;
    }

    console.log(
      '[ModelStore] Recovered local model path after container change:',
      {modelId: model.id, from: storedPath, to: recoveredPath},
    );
    // Defer the write: flushPendingLocalPathRecoveries applies every recovery
    // from a refresh pass in a single runInAction. Callers use the returned
    // path immediately, so deferring persistence changes nothing they observe.
    this.pendingLocalPathRecoveries.set(model, recoveredPath);
    return recoveredPath;
  };

  /**
   * Applies every path recovered since the last flush in one runInAction, so a
   * container change that invalidates N local paths persists once rather than N
   * times. Called after refreshDownloadStatuses settles; entries for models no
   * longer in the store are dropped.
   */
  private flushPendingLocalPathRecoveries = () => {
    if (this.pendingLocalPathRecoveries.size === 0) {
      return;
    }
    const recoveries = Array.from(this.pendingLocalPathRecoveries.entries());
    this.pendingLocalPathRecoveries.clear();
    runInAction(() => {
      for (const [model, recoveredPath] of recoveries) {
        if (this.models.includes(model)) {
          model.fullPath = recoveredPath;
        }
      }
    });
  };

  async checkFileExists(model: Model) {
    const filePath = await this.getModelFullPath(model);
    const exists = await RNFS.exists(filePath);

    // LiteRT bundles: a failed exists() (container path change, permission,
    // transient I/O) must not flip isDownloaded to false — the orphan scan
    // re-anchors them and the file may still be present. Keep the last known
    // state instead.
    if (model.engine === LITERT_ENGINE) {
      if (
        exists &&
        !downloadManager.isDownloading(model.id) &&
        !model.isDownloaded
      ) {
        runInAction(() => {
          model.isDownloaded = true;
        });
      }
      return;
    }

    // Don't mark as downloaded if currently downloading
    if (exists && !downloadManager.isDownloading(model.id)) {
      if (!model.isDownloaded) {
        console.log(
          'checkFileExists: marking as downloaded - this should not happen:',
          model.id,
        );
        runInAction(() => {
          model.isDownloaded = true;
        });
      }
    } else {
      runInAction(() => {
        model.isDownloaded = false;
      });
    }
  }

  refreshDownloadStatuses = async () => {
    // Await every check: callers (notably initializeStore, which then runs
    // removeInvalidLocalModels) depend on isDownloaded being settled before they
    // prune.
    //
    // Each check is isolated: a single failure (e.g. an RNFS error, or a local
    // model with no fullPath) must not abort the others, and must leave
    // isDownloaded untouched rather than defaulting it to false — an
    // indeterminate result is not evidence the file is gone.
    await Promise.all(
      this.models.map(model =>
        this.checkFileExists(model).catch(error => {
          console.warn(
            '[ModelStore] Could not determine file status for model:',
            model.id,
            error,
          );
        }),
      ),
    );
    // Persist every path re-anchored during the pass in a single write.
    this.flushPendingLocalPathRecoveries();
  };

  initializeDownloadStatus = async () => {
    await this.refreshDownloadStatuses();
  };

  removeInvalidLocalModels = () => {
    runInAction(() => {
      this.models = this.models.filter(model => {
        // Keep all non-local models (preset and HF)
        if (!(model.isLocal || model.origin === ModelOrigin.LOCAL)) {
          return true;
        }
        // LiteRT bundles are single files that may be re-discovered by the
        // orphan scan; never prune them here, even if a transient file check
        // reported them missing (container path change, permission, etc.).
        if (model.engine === LITERT_ENGINE) {
          return true;
        }
        // For local models, isDownloaded==true means the file exists, otherwise
        // it's invalid. Callers must let refreshDownloadStatuses settle first —
        // it re-anchors stale container paths (resolveLocalModelPath) so a
        // recoverable model is not treated as missing here.
        if (model.isDownloaded) {
          return true;
        }
        // Dropping a local model is unrecoverable (there is no download URL to
        // re-fetch from), so make it visible rather than silent.
        console.warn(
          '[ModelStore] Removing local model whose file is no longer present:',
          {modelId: model.id, name: model.name, fullPath: model.fullPath},
        );
        return false;
      });
    });
  };

  /**
   * A companion belongs beside the model it serves. For HF models the LLM may
   * still live at the legacy `models/hf/<author>/<file>` path, where resolving
   * the projector on its own would put it under a new repository folder — the
   * two files then look unrelated to every folder-based check.
   */
  private companionDestinationPath = async (
    model: Model,
    companion: Model,
  ): Promise<string | undefined> => {
    if (model.origin !== ModelOrigin.HF || companion.isLocal) {
      return undefined;
    }
    const modelPath = await this.getModelFullPath(model);
    const dir = modelPath.slice(0, modelPath.lastIndexOf('/'));
    return `${dir}/${companion.filename}`;
  };

  /**
   * Download a projector the user asked for, into the folder of the model that
   * owns it. Every UI entry point goes through here: a projector that lands in
   * its own repository folder is invisible to the folder scan and to a model
   * imported from device storage.
   */
  downloadProjectionModel = async (projectorId: string): Promise<void> => {
    const projector = this.models.find(m => m.id === projectorId);
    if (!projector) {
      return;
    }
    const owner = this.models.find(
      m =>
        m.modelType !== ModelType.PROJECTION &&
        (m.defaultProjectionModel === projectorId ||
          m.compatibleProjectionModels?.includes(projectorId)),
    );
    const destination = owner
      ? await this.companionDestinationPath(owner, projector)
      : undefined;
    await this.checkSpaceAndDownload(projectorId, destination);
  };

  /**
   * Private method to handle projection model download for vision models
   * @param model The vision model that needs its projection model downloaded
   */
  private _downloadProjectionModelIfNeeded = async (model: Model) => {
    // Only auto-download for vision models that aren't projection models themselves
    if (
      !model.supportsMultimodal ||
      !model.defaultProjectionModel ||
      model.modelType === ModelType.PROJECTION ||
      model.mmprojPath
    ) {
      return;
    }

    // Check if vision is enabled for this model (uses getModelVisionPreference for proper default handling)
    if (!this.getModelVisionPreference(model)) {
      console.log(
        'Vision disabled for model, skipping projection model download:',
        model.id,
      );
      return;
    }

    const projModelId = model.defaultProjectionModel;
    const projModel = this.models.find(m => m.id === projModelId);

    if (
      projModel &&
      !projModel.isDownloaded &&
      !downloadManager.isDownloading(projModelId) &&
      projectorIsUsable(projModel)
    ) {
      console.log('Auto-downloading projection model for vision model:', {
        llm: model.id,
        projection: projModelId,
      });

      try {
        // Download the projection model beside the model it serves.
        const destination = await this.companionDestinationPath(
          model,
          projModel,
        );
        await this.checkSpaceAndDownload(projModelId, destination);
      } catch (error) {
        console.error('Failed to auto-download projection model:', error);
        // Don't re-throw - projection model download failure shouldn't fail the main model download
        // The user can manually download the projection model later if needed
      }
    }
  };

  private _downloadDraftModelIfNeeded = async (model: Model) => {
    const draftModelId = resolveDraftModelId(
      model,
      this.contextInitParams.selectedDraftModelId,
    );
    if (
      !draftModelId ||
      model.modelType === ModelType.DRAFT ||
      !this.contextInitParams.speculativeEnabled
    ) {
      return;
    }

    const draftModel = this.models.find(m => m.id === draftModelId);

    if (
      draftModel &&
      !draftModel.isDownloaded &&
      !downloadManager.isDownloading(draftModelId)
    ) {
      console.log('Auto-downloading draft model for speculative target:', {
        target: model.id,
        draft: draftModelId,
      });

      try {
        await this.checkSpaceAndDownload(draftModelId);
      } catch (error) {
        console.error('Failed to auto-download draft model:', error);
        // Don't re-throw - draft download failure shouldn't fail the target download.
      }
    }
  };

  checkSpaceAndDownload = async (
    modelId: string,
    destinationOverride?: string,
  ) => {
    const model = this.models.find(m => m.id === modelId);
    // Skip if model is undefined, already downloaded, local or doesn't have a download URL
    // TODO: we need a better way to handle this. Why this could ever happen?
    if (
      !model ||
      model.isDownloaded ||
      model.isLocal ||
      model.origin === ModelOrigin.LOCAL ||
      !model.downloadUrl
    ) {
      return;
    }

    try {
      const destinationPath =
        destinationOverride ?? (await this.getModelFullPath(model));
      const authToken = hfStore.shouldUseToken ? hfStore.hfToken : null;
      await downloadManager.startDownload(model, destinationPath, authToken);

      // For vision models, automatically download the projection model
      await this._downloadProjectionModelIfNeeded(model);
      await this._downloadDraftModelIfNeeded(model);
    } catch (err) {
      if (err instanceof DownloadCancelledError) {
        // User cancelled — not a failure. Don't surface an error and don't
        // chain the projection-model download for multimodal models.
        return;
      }

      console.error('Failed to start download:', err);

      // Create proper error state for the snackbar system
      const errorState = createErrorState(err, 'download', 'huggingface', {
        modelId,
      });

      runInAction(() => {
        this.downloadError = errorState;
      });

      // Re-throw so the caller knows the download failed
      throw err;
    }
  };

  cancelDownload = async (modelId: string) => {
    await downloadManager.cancelDownload(modelId);
    const model = this.models.find(m => m.id === modelId);
    if (model) {
      runInAction(() => {
        model.isDownloaded = false;
        model.progress = 0;
      });
    }
    this.refreshDownloadStatuses();
  };

  get isDownloading() {
    return (modelId: string) => downloadManager.isDownloading(modelId);
  }

  getDownloadProgress = (modelId: string) => {
    return downloadManager.getDownloadProgress(modelId);
  };

  /**
   * Reactive list of in-flight downloads. Each entry carries the Model object
   * plus the latest formatted progress strings so observers can render a
   * banner / sheet / list row without re-deriving anything per frame.
   */
  get activeDownloads(): Array<{
    modelId: string;
    model: Model;
    progress: number;
    bytesDownloaded: number;
    bytesTotal: number;
    speedLabel: string;
    etaLabel: string;
  }> {
    return downloadManager.activeJobs.map(job => ({
      modelId: job.model.id,
      model: job.model,
      progress: job.state.progress?.progress ?? 0,
      bytesDownloaded: job.state.progress?.bytesDownloaded ?? 0,
      bytesTotal: job.state.progress?.bytesTotal ?? 0,
      speedLabel: job.state.progress?.speed ?? '',
      etaLabel: job.state.progress?.eta ?? '',
    }));
  }

  /**
   * Removes a model from the models list if it is not downloaded.
   * @param modelId - The ID of the model to remove.
   * @returns boolean - Returns true if the model was removed, false otherwise.
   */
  removeModelFromList = (model: Model): boolean => {
    const modelIndex = this.models.findIndex(
      m => m.id === model.id && m.origin === model.origin,
    );
    if (modelIndex !== -1) {
      const _model = this.models[modelIndex];
      if (!_model.isDownloaded) {
        runInAction(() => {
          this.models.splice(modelIndex, 1);
        });
        return true;
      }
    }
    return false;
  };

  deleteModel = async (model: Model) => {
    // id should work as well, as long as we are differentiating between models by origin.
    const modelIndex = this.models.findIndex(
      m => m.id === model.id && m.origin === model.origin,
    );
    if (modelIndex === -1) {
      return;
    }
    const _model = this.models[modelIndex];

    // Special handling for projection models
    if (_model.modelType === ModelType.PROJECTION) {
      const canDeleteResult = this.canDeleteProjectionModel(_model.id);
      if (!canDeleteResult.canDelete) {
        throw new Error(
          canDeleteResult.reason || 'Cannot delete projection model',
        );
      }

      // Disable vision for dependent models when their projection model is deleted
      if (
        canDeleteResult.dependentModels &&
        canDeleteResult.dependentModels.length > 0
      ) {
        // Use Promise.allSettled to handle potential errors gracefully
        await Promise.allSettled(
          canDeleteResult.dependentModels.map(dependentModel =>
            this.setModelVisionEnabled(dependentModel.id, false),
          ),
        );
      }
    }

    // Store all projection model IDs that this LLM could use
    const projectionModelIds: string[] = [];
    if (_model.supportsMultimodal) {
      // Add the default projection model
      if (_model.defaultProjectionModel) {
        projectionModelIds.push(_model.defaultProjectionModel);
      }
      // Add all compatible projection models (in case user downloaded additional ones)
      if (_model.compatibleProjectionModels) {
        _model.compatibleProjectionModels.forEach(id => {
          if (!projectionModelIds.includes(id)) {
            projectionModelIds.push(id);
          }
        });
      }
    }

    const filePath = await this.getModelFullPath(_model);
    if (_model.isLocal || _model.origin === ModelOrigin.LOCAL) {
      // Local models are always removed from the list, when the file is deleted.

      // Check if we need to release context (if this model is currently active)
      const needsContextRelease = this.activeModelId === _model.id;

      // Remove model from list first
      runInAction(() => {
        this.models.splice(modelIndex, 1);
      });

      // Release context if needed - this will handle all state cleanup
      if (needsContextRelease) {
        await this.releaseContext(true); // Clear active model and all related state
      }

      // Delete the file from internal storage. Native-engine models are
      // directories whose path points at config.json, so their folder goes
      // with them.
      let pathToDelete = filePath;
      if (isMnnModel(_model) || isMlxModel(_model)) {
        const separator = filePath.lastIndexOf('/');
        if (separator > 0) {
          pathToDelete = filePath.substring(0, separator);
        }
      }
      try {
        await RNFS.unlink(pathToDelete);
      } catch (err) {
        console.error('Failed to delete local model file:', err);
      }
    } else {
      // Non-local models are not removed from the list, when the file is deleted.
      console.log('deleting: ', filePath);

      try {
        if (filePath) {
          await RNFS.unlink(filePath);

          // Check if we need to release context (if this model is currently active)
          const needsContextRelease = this.activeModelId === _model.id;

          // Update model state first
          runInAction(() => {
            _model.progress = 0;
            _model.isDownloaded = false; // Mark as not downloaded after successful deletion
          });

          // Release context if needed - this will handle all state cleanup
          if (needsContextRelease) {
            await this.releaseContext(true); // Clear active model and all related state
          }

          //console.log('models: ', this.models);
        } else {
          console.error("Failed to delete, file doesn't exist: ", filePath);
        }
        this.refreshDownloadStatuses();
      } catch (err) {
        console.error('Failed to delete:', err);
      }
    }

    // After deleting an LLM, check if any of its projection models have become orphaned
    if (
      projectionModelIds.length > 0 &&
      _model.modelType !== ModelType.PROJECTION
    ) {
      await this.cleanupOrphanedProjectionModels(projectionModelIds);
    }

    if (this.contextInitParams.selectedDraftModelId === _model.id) {
      this.setSelectedDraftModel(undefined);
    }
  };

  /**
   * Read the encoder flags out of a projector's own GGUF header.
   *
   * Filenames say "mmproj" and nothing else: a vision projector, an audio-only
   * projector, and an omni projector all look alike. The header is the only
   * place that says which of them the file actually is, and a known-unsupported
   * encoder must be reported as such instead of being loaded and failing later.
   */
  private scanProjectorMediaSupport = async (
    model: Model,
    filePath: string,
  ) => {
    let scan: Awaited<ReturnType<typeof scanGGUFHeader>>;
    try {
      scan = await scanGGUFHeader(localFileSource(filePath), {
        keyFilter: isMediaGGUFKey,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      // A header that could not be read has to look different on the phone from
      // a header that says the file carries nothing.
      logPerf('media.header', {
        file: filePath.split('/').pop() ?? filePath,
        error: message,
      });
      runInAction(() => {
        model.mediaSupport = undefined;
        model.mediaProjectorTypes = undefined;
        model.unsupportedMediaArchitecture = undefined;
        model.mediaSupportError = message;
      });
      return;
    }

    const capabilities = mediaCapabilitiesFromGGUFValues(scan.values);
    // A file that carries a speech decoder is worth naming in a release build:
    // it is the one record of what the download actually contains, and the
    // runtime answer below is only what this process managed to load.
    logPerf('media.header', {
      file: filePath.split('/').pop() ?? filePath,
      vision: capabilities.mediaSupport.vision,
      audioInput: capabilities.mediaSupport.audioInput,
      audioOutput: capabilities.mediaSupport.audioOutput,
      genType: capabilities.projectorTypes.genAudio ?? 'absent',
      unsupported: capabilities.unsupportedArchitecture ?? 'no',
    });
    runInAction(() => {
      model.mediaSupport = capabilities.mediaSupport;
      model.mediaProjectorTypes = capabilities.projectorTypes;
      model.unsupportedMediaArchitecture = capabilities.unsupportedArchitecture;
      model.mediaSupportError = undefined;
    });
    this.propagateProjectorMediaSupport(model);
  };

  /**
   * A model's media support is the union of the projectors paired with it.
   * Recompute it whenever either side of that pairing learns something new.
   */
  private refreshPairedMediaSupport = (model: Model) => {
    const ids = new Set(
      [
        model.defaultProjectionModel,
        ...(model.compatibleProjectionModels ?? []),
      ].filter((id): id is string => !!id),
    );
    const projectors = [...ids]
      .map(id => this.models.find(m => m.id === id))
      .filter((m): m is Model => !!m);
    if (projectors.length === 0) {
      return;
    }

    const support = projectors.reduce<MediaSupport>(
      (merged, projector) => mergeMediaSupport(merged, projector.mediaSupport),
      {...EMPTY_MEDIA_SUPPORT},
    );
    const scanned = projectors.some(
      projector => projector.mediaSupport !== undefined,
    );
    const unsupported = projectors.find(
      projector => projector.unsupportedMediaArchitecture,
    )?.unsupportedMediaArchitecture;
    const failure = projectors.find(
      projector => projector.mediaSupportError,
    )?.mediaSupportError;
    const types = projectors.find(
      projector => projector.mediaProjectorTypes,
    )?.mediaProjectorTypes;

    runInAction(() => {
      if (scanned) {
        model.mediaSupport = support;
      }
      model.mediaProjectorTypes = types;
      model.unsupportedMediaArchitecture = unsupported;
      model.mediaSupportError =
        scanned && hasMedia(support) ? undefined : failure;
      if (scanned && hasMedia(support)) {
        model.supportsMultimodal = true;
        if (support.vision) {
          model.modelType = ModelType.VISION;
        }
        const capabilities = new Set<SkillKey>(model.capabilities ?? []);
        if (support.vision) {
          capabilities.add('vision');
        } else {
          capabilities.delete('vision');
        }
        model.capabilities =
          capabilities.size > 0 ? [...capabilities] : undefined;
        if (support.vision && model.visionEnabled === undefined) {
          model.visionEnabled = true;
        }
      }
    });
  };

  /** Push a freshly scanned projector's capabilities to every model using it. */
  private propagateProjectorMediaSupport = (projector: Model) => {
    for (const model of this.models) {
      if (
        model.id === projector.id ||
        model.modelType === ModelType.PROJECTION
      ) {
        continue;
      }
      if (
        model.defaultProjectionModel === projector.id ||
        model.compatibleProjectionModels?.includes(projector.id)
      ) {
        this.refreshPairedMediaSupport(model);
      }
    }
  };

  /**
   * Fetch and persist GGUF metadata for a downloaded model
   * Called after download completes to enable accurate memory estimation
   */
  fetchAndPersistGGUFMetadata = async (model: Model) => {
    try {
      const filePath = await this.getModelFullPath(model);
      if (!filePath) {
        console.warn(
          '[ModelStore] Cannot fetch GGUF metadata: model path is undefined',
        );
        return;
      }

      if (
        model.modelType === ModelType.PROJECTION ||
        isProjectionModel(model.filename)
      ) {
        await this.scanProjectorMediaSupport(model, filePath);
      }

      const modelInfo = await loadLlamaModelInfo(filePath);
      if (!modelInfo || typeof modelInfo !== 'object') {
        console.warn('[ModelStore] Invalid model info returned');
        return;
      }

      // Default vocab sizes by architecture (matches Python memory_estimator.py)
      const ARCH_DEFAULT_VOCAB: Record<string, number> = {
        llama: 128256,
        gemma2: 256000,
        gemma3n: 262144,
        qwen2: 151936,
        qwen3: 151936,
        lfm2: 65536,
        phi3: 32064,
        mistral: 32000,
        deepseek2: 102400,
        clip: 49408, // CLIP models have smaller vocab
      };

      // Get the architecture to determine the correct key prefix
      const architecture: string =
        (modelInfo as any)['general.architecture'] || 'llama';

      // Helper to get architecture-specific value with fallback (matches Python get_arch_value)
      const getArchValue = (
        field: string,
        defaultValue?: number,
      ): number | undefined => {
        const key = `${architecture}.${field}`;
        const value = (modelInfo as any)[key];
        if (value !== undefined && value !== null) {
          // Handle string values (GGUF sometimes returns strings)
          if (typeof value === 'string') {
            const parsed = value.includes('.')
              ? parseFloat(value)
              : parseInt(value, 10);
            return isNaN(parsed) ? defaultValue : parsed;
          }
          return typeof value === 'number' ? value : defaultValue;
        }
        return defaultValue;
      };

      // Extract core fields (these are required)
      const n_layers = getArchValue('block_count');
      const n_embd = getArchValue('embedding_length');
      const n_head = getArchValue('attention.head_count');

      // Validate core fields exist - without these we can't estimate memory
      if (!n_layers || !n_embd || !n_head) {
        return;
      }

      // Extract optional fields with fallbacks (matches Python ModelInfo.__post_init__)
      const n_head_kv = getArchValue('attention.head_count_kv', n_head); // fallback to n_head
      const n_vocab =
        getArchValue('vocab_size') ||
        ARCH_DEFAULT_VOCAB[architecture] ||
        128000;

      // Derive head dimensions if not present (matches Python)
      const n_embd_head_k =
        getArchValue('attention.key_length') || Math.floor(n_embd / n_head);
      const n_embd_head_v =
        getArchValue('attention.value_length') || Math.floor(n_embd / n_head);

      // SWA (Sliding Window Attention) - optional
      const sliding_window = getArchValue('attention.sliding_window');

      // Context length from GGUF
      const context_length = getArchValue('context_length');

      const nextn_predict_layers = getArchValue('nextn_predict_layers');
      const embedding_length_out = getArchValue('embedding_length_out');

      const metadata = {
        architecture,
        n_layers,
        n_embd,
        n_head,
        n_head_kv: n_head_kv!,
        n_vocab,
        n_embd_head_k,
        n_embd_head_v,
        sliding_window,
        context_length,
        nextn_predict_layers,
        embedding_length_out,
      };

      const paramCount = parseSizeLabel(
        (modelInfo as any)['general.size_label'],
      );

      runInAction(() => {
        model.ggufMetadata = metadata;
        if (!model.params && paramCount) {
          model.params = paramCount;
        }
      });
    } catch (error) {
      console.warn('[ModelStore] Failed to fetch GGUF metadata:', error);
    }
  };

  /**
   * Load GGUF metadata for downloaded models that don't have it yet.
   * Runs in background, doesn't block startup.
   */
  private loadMissingGGUFMetadata = () => {
    const modelsNeedingMetadata = this.models.filter(
      m =>
        m.isDownloaded &&
        !m.ggufMetadata &&
        m.modelType !== ModelType.PROJECTION,
    );

    if (modelsNeedingMetadata.length === 0) {
      return;
    }

    // Fetch in background, don't block startup
    (async () => {
      for (const model of modelsNeedingMetadata) {
        try {
          await this.fetchAndPersistGGUFMetadata(model);
        } catch (error) {
          // Log but continue - not critical for startup
          console.warn(
            '[ModelStore] Failed to fetch metadata for',
            model.name,
            error,
          );
        }
      }
    })();
  };

  /**
   * Pair a model that arrived as a file with the projector beside it.
   *
   * The HF path derives the pairing from the repository listing; "Add model
   * from device" sees one path and nothing else, so an imported omni model
   * carries no `supportsMultimodal` — which at load time is indistinguishable
   * from a model that cannot see at all. Reading the folder is the remaining
   * evidence, and it is what lets an imported LFM3-Omni take a camera frame and
   * the mic instead of falling back to a transcript.
   *
   * Idempotent. Registers nothing for a model that is already paired, for a
   * projection file or draft, and when no folder the app owns holds a projector
   * of this model's family. Records what it read, because "no mmproj beside the
   * model" is only actionable if the user can see which folder was checked.
   *
   * @returns the projection model ids now paired with this model
   */
  linkLocalProjectionModels = async (model: Model): Promise<string[]> => {
    if (
      !isLocalFileModel(model) ||
      !model.fullPath ||
      model.supportsMultimodal ||
      model.modelType === ModelType.PROJECTION ||
      isProjectionModel(model.filename) ||
      isDraftOnlyFilename(model.filename)
    ) {
      return [];
    }

    const dir = model.fullPath.slice(0, model.fullPath.lastIndexOf('/'));
    const fromDocumentUri = model.fullPath.startsWith('content://');
    runInAction(() => {
      this.projectionScanIssue = undefined;
      this.projectionScanError = undefined;
      this.projectionScanFolder = undefined;
      this.projectionScanFiles = undefined;
    });

    let filenames: string[] = [];
    if (fromDocumentUri) {
      runInAction(() => {
        this.projectionScanIssue = 'saf';
        this.projectionScanError =
          'a content:// document cannot be listed for a sibling projector';
      });
      console.warn(
        '[ModelStore] Projector scan: the model is a document URI, so its folder cannot be listed:',
        model.fullPath,
      );
    } else {
      let folderFiles: string[] = [];
      try {
        folderFiles = (await RNFS.readDir(dir)).map(entry => entry.name);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        runInAction(() => {
          this.projectionScanIssue = 'unreadable';
          this.projectionScanError = message;
        });
        console.warn(
          '[ModelStore] Projector scan: could not read the model folder:',
          dir,
          error,
        );
      }
      runInAction(() => {
        this.projectionScanFolder = dir;
        this.projectionScanFiles = folderFiles;
      });
      console.log(
        '[ModelStore] Projector scan:',
        dir,
        'holds',
        folderFiles.length > 0 ? folderFiles.join(', ') : '(no files)',
      );
      filenames = projectorsForLocalModel(model.filename, folderFiles);
    }

    // A projector downloaded from the repository does not sit beside a model
    // imported from storage, so one folder scan never sees both files.
    let foundOutsideFolder = false;
    const folderOf = new Map<string, string>();
    if (filenames.length === 0) {
      const elsewhere = await this.findProjectorInOtherModelFolders(
        model.filename,
        dir,
      );
      if (elsewhere) {
        filenames = [elsewhere.filename];
        folderOf.set(elsewhere.filename, elsewhere.dir);
        foundOutsideFolder = true;
      }
    }
    if (filenames.length === 0) {
      if (!fromDocumentUri) {
        runInAction(() => {
          this.projectionScanIssue = 'empty';
        });
      }
      return [];
    }

    const idsByFilename = new Map<string, string>();
    for (const filename of filenames) {
      const fullPath = `${folderOf.get(filename) ?? dir}/${filename}`;
      const byPath = (candidate: Model): boolean =>
        isLocalFileModel(candidate) && candidate.fullPath === fullPath;
      const existing = this.models.find(byPath);
      if (existing) {
        idsByFilename.set(filename, existing.id);
        continue;
      }
      // One file, one record: the same projector can already be in the library
      // under its repository entry, and a duplicate would let deleting either
      // model remove the file the other still needs.
      const registered = this.models.find(
        m =>
          m.isDownloaded &&
          m.filename === filename &&
          (m.modelType === ModelType.PROJECTION ||
            isProjectionModel(m.filename)),
      );
      if (registered) {
        idsByFilename.set(filename, registered.id);
        continue;
      }
      await this.addLocalModel(fullPath);
      const created = this.models.find(byPath);
      if (created) {
        // A projector is reachable only through the model that owns it, so it
        // must not present itself as a selectable model.
        runInAction(() => {
          created.modelType = ModelType.PROJECTION;
        });
        idsByFilename.set(filename, created.id);
      }
    }
    if (idsByFilename.size === 0) {
      return [];
    }

    const usableFilenames = filenames.filter(filename => {
      const id = idsByFilename.get(filename);
      const projector = id
        ? this.models.find(candidate => candidate.id === id)
        : undefined;
      return !projector || projectorIsUsable(projector);
    });
    const recommended =
      preferredProjectorModel(
        usableFilenames.length > 0 ? usableFilenames : filenames,
      ) ?? filenames[0];

    const storeModel = this.models.find(m => m.id === model.id);
    if (!storeModel) {
      return [];
    }
    runInAction(() => {
      storeModel.supportsMultimodal = true;
      storeModel.compatibleProjectionModels = [...idsByFilename.values()];
      storeModel.defaultProjectionModel = idsByFilename.get(recommended);
    });
    this.refreshPairedMediaSupport(storeModel);
    runInAction(() => {
      const support = mediaSupportOf(storeModel);
      if (support.vision) {
        storeModel.modelType = ModelType.VISION;
        storeModel.capabilities = Array.from(
          new Set<SkillKey>([...(storeModel.capabilities ?? []), 'vision']),
        );
        if (storeModel.visionEnabled === undefined) {
          storeModel.visionEnabled = true;
        }
      }
    });

    const ids = [...idsByFilename.values()];
    console.log(
      '[ModelStore] Paired',
      model.name,
      'with',
      ids.length,
      'projector(s)',
      foundOutsideFolder ? 'found in another model folder' : 'from its folder',
    );
    return ids;
  };

  /**
   * Look for this model's projector in the app's other model folders. The
   * "a folder with one GGUF is unambiguous" shortcut cannot apply to a folder
   * the model does not live in, so the names have to share a family token and
   * the best quant wins.
   */
  private findProjectorInOtherModelFolders = async (
    modelFilename: string,
    ownFolder: string,
  ): Promise<{dir: string; filename: string} | undefined> => {
    const modelsRoot = `${RNFS.DocumentDirectoryPath}/models`;
    for (const root of [`${modelsRoot}/local`, `${modelsRoot}/hf`]) {
      let entries: Awaited<ReturnType<typeof RNFS.readDir>>;
      try {
        entries = await RNFS.readDir(root);
      } catch {
        continue;
      }
      const folders = [
        root,
        ...entries
          .filter(entry => entry.isDirectory())
          .map(entry => entry.path),
      ];
      for (const folder of folders) {
        if (folder === ownFolder) {
          continue;
        }
        let names: string[];
        try {
          names = (await RNFS.readDir(folder)).map(entry => entry.name);
        } catch {
          continue;
        }
        const matching = names
          .filter(name => isProjectionModel(name))
          .filter(name => familyTokenMatch(modelFilename, name) > 0);
        const filename = preferredProjectorModel(matching);
        if (filename) {
          console.log(
            '[ModelStore] Found a projector for',
            modelFilename,
            'in',
            folder,
          );
          return {dir: folder, filename};
        }
      }
    }
    return undefined;
  };

  /**
   * Attach a projector the user picked from the device. The picker hands back
   * a temporary URI, so the file is copied into the same app-owned folder as an
   * imported model and then registered as a projection model. `mmprojPath` is
   * the authoritative override from that point on.
   */
  addManualProjector = async (
    modelId: string,
    sourcePath: string,
    filename?: string,
  ): Promise<Model | undefined> => {
    const model = this.models.find(m => m.id === modelId);
    if (!model) {
      return undefined;
    }

    const picked = (filename ?? sourcePath.split('/').pop() ?? 'mmproj.gguf')
      .split('/')
      .pop()!;
    const withExtension = picked.toLowerCase().endsWith('.gguf')
      ? picked
      : `${picked}.gguf`;
    const name = isProjectionModel(withExtension)
      ? withExtension
      : `mmproj-${withExtension}`;

    const dir = `${RNFS.DocumentDirectoryPath}/models/local`;
    await RNFS.mkdir(dir);
    let destination = `${dir}/${name}`;
    let counter = 1;
    while (await RNFS.exists(destination)) {
      destination = `${dir}/${name.replace(/\.gguf$/i, `-${counter}.gguf`)}`;
      counter += 1;
    }
    if (sourcePath !== destination) {
      await RNFS.copyFile(sourcePath, destination);
    }

    await this.addLocalModel(destination);
    const projector = this.models.find(
      m => isLocalFileModel(m) && m.fullPath === destination,
    );
    if (!projector) {
      return undefined;
    }
    // Whether the picked file is a projector at all is only in its header, and
    // the header is only readable after the copy — a document URI gives no path
    // to probe beforehand. A file with no encoder in it would otherwise stay
    // registered as this model's projector until the engine refused it.
    if (!projectorIsUsable(projector)) {
      await RNFS.unlink(destination).catch(() => {});
      this.removeModelByFullPath(destination);
      return undefined;
    }

    runInAction(() => {
      projector.modelType = ModelType.PROJECTION;
      model.supportsMultimodal = true;
      model.compatibleProjectionModels = Array.from(
        new Set([...(model.compatibleProjectionModels ?? []), projector.id]),
      );
      model.defaultProjectionModel = projector.id;
      model.mmprojPath = destination;
    });
    this.refreshPairedMediaSupport(model);
    return projector;
  };

  /**
   * Ask the Hub for a projector that fits a filename, without touching the
   * store. A model imported from device storage carries nothing but its name,
   * so every candidate has to pass the same family-token test the folder scan
   * uses: pairing a foreign projector would load another model's encoder into
   * the context, which is worse than the model staying text-only.
   */
  findProjectionFileInHub = async (
    modelFilename: string,
  ): Promise<{hfModel: HuggingFaceModel; modelFile: ModelFile} | undefined> => {
    const search = searchTermFromFilename(modelFilename);
    if (!search) {
      return undefined;
    }
    const authToken = hfStore.shouldUseToken ? hfStore.hfToken : null;
    let candidates: HuggingFaceModel[] = [];
    try {
      const response = await fetchModels({
        search,
        filter: 'gguf',
        sort: 'downloads',
        direction: '-1',
        limit: 10,
        full: false,
        config: false,
        authToken,
      });
      candidates = response.models ?? [];
    } catch (error) {
      console.warn('[ModelStore] Projector search failed:', error);
      return undefined;
    }

    // The repository has to be the right one, not merely the most downloaded, so
    // a few candidates are listed before giving up.
    for (const candidate of candidates.slice(0, 4)) {
      let files: ModelFile[];
      try {
        files = createSiblingsFromFileDetails(
          candidate.id,
          await fetchModelFilesDetails(candidate.id, authToken),
        );
      } catch (error) {
        console.warn('[ModelStore] Could not list', candidate.id, error);
        continue;
      }
      const filename = preferredProjectorModel(
        projectorsForLocalModel(
          modelFilename,
          files.map(file => file.rfilename),
        ),
      );
      const modelFile = files.find(file => file.rfilename === filename);
      if (modelFile?.url) {
        return {
          hfModel: processHFSearchResults([{...candidate, siblings: files}])[0],
          modelFile,
        };
      }
    }
    return undefined;
  };

  /**
   * Pair a model with a projector found on the Hub and bring the file down. The
   * projector keeps its repository folder — a model imported from storage reaches
   * it through the cross-folder pairing, and a second copy in the local folder
   * would let deleting either model remove a file the other still needs.
   */
  autoFetchProjectionModel = async (
    modelId: string,
  ): Promise<Model | undefined> => {
    const model = this.models.find(m => m.id === modelId);
    if (!model?.filename || model.modelType === ModelType.PROJECTION) {
      return undefined;
    }
    const found = await this.findProjectionFileInHub(model.filename);
    if (!found) {
      return undefined;
    }
    const projectorId = `${found.hfModel.id}/${found.modelFile.rfilename}`;
    if (!this.models.some(m => m.id === projectorId)) {
      runInAction(() => {
        this.models.push(hfAsModel(found.hfModel, found.modelFile));
      });
    }
    const projector = this.models.find(m => m.id === projectorId);
    if (!projector) {
      return undefined;
    }
    runInAction(() => {
      model.supportsMultimodal = true;
      model.compatibleProjectionModels = Array.from(
        new Set([...(model.compatibleProjectionModels ?? []), projector.id]),
      );
      model.defaultProjectionModel = projector.id;
    });
    // The projector's own capabilities are read when its file lands, and
    // propagateProjectorMediaSupport pushes them here afterwards.
    this.refreshPairedMediaSupport(model);
    console.log(
      '[ModelStore] Auto-paired',
      model.filename,
      'with',
      projectorId,
    );
    await this.downloadProjectionModel(projector.id);
    return projector;
  };

  /**
   * Models imported before their folder was read carry no pairing, and
   * re-importing them would orphan every chat bound to the old id. Sweep once a
   * launch, after file statuses settle so a re-anchored path is what gets read.
   */
  healLocalProjectionLinks = async () => {
    const unpaired = this.models.filter(
      m =>
        isLocalFileModel(m) &&
        m.fullPath &&
        !m.supportsMultimodal &&
        m.modelType !== ModelType.PROJECTION,
    );
    for (const model of unpaired) {
      try {
        await this.linkLocalProjectionModels(model);
      } catch (error) {
        console.warn(
          '[ModelStore] Local projector pairing failed:',
          model.name,
          error,
        );
      }
    }
  };

  /**
   * Upgrade models persisted before projector headers were read. Projectors
   * downloaded by an older build have no `mediaSupport`, and their paired LLM
   * therefore still gates media by the legacy vision flag. Probe once, then
   * recompute the pair without redownloading anything.
   */
  hydrateMediaSupport = async () => {
    const projectors = this.models.filter(
      m =>
        (m.modelType === ModelType.PROJECTION ||
          isProjectionModel(m.filename)) &&
        m.isDownloaded &&
        m.mediaSupport === undefined &&
        m.mediaSupportError === undefined &&
        m.unsupportedMediaArchitecture === undefined,
    );
    for (const projector of projectors) {
      try {
        const path = await this.getModelFullPath(projector);
        await this.scanProjectorMediaSupport(projector, path);
      } catch (error) {
        console.warn(
          '[ModelStore] Could not probe projector capabilities:',
          projector.name,
          error,
        );
      }
    }

    for (const model of this.models) {
      if (
        !model.supportsMultimodal &&
        !model.compatibleProjectionModels?.length
      ) {
        continue;
      }
      this.repairDefaultProjectionModel(model);
      this.refreshPairedMediaSupport(model);
    }
  };

  /** Restore a default that is missing or no longer in the compatible list. */
  private repairDefaultProjectionModel = (model: Model) => {
    const ids = model.compatibleProjectionModels ?? [];
    if (ids.length === 0) {
      return;
    }
    if (
      model.defaultProjectionModel &&
      ids.includes(model.defaultProjectionModel)
    ) {
      return;
    }
    const byFilename = new Map<string, string>(
      ids.map(id => [id.split('/').pop() ?? id, id] as const),
    );
    const preferred = preferredProjectorModel([...byFilename.keys()]);
    runInAction(() => {
      model.defaultProjectionModel = preferred
        ? byFilename.get(preferred)
        : ids[0];
    });
  };

  /**
   * Finish a pair whose file never landed: a projector download can fail after
   * the LLM has already completed, and re-selecting the LLM does not retry it.
   * Each missing file is queued on its own so a failure never restarts the
   * multi-gigabyte weights that are already on disk.
   */
  recoverMissingCompanions = async () => {
    for (const model of this.models) {
      if (
        !model.isDownloaded ||
        !model.supportsMultimodal ||
        model.modelType === ModelType.PROJECTION ||
        model.mmprojPath ||
        !this.getModelVisionPreference(model)
      ) {
        continue;
      }
      const projector = this.models.find(
        m => m.id === model.defaultProjectionModel,
      );
      if (
        !projector ||
        projector.isDownloaded ||
        projector.isLocal ||
        projector.origin === ModelOrigin.LOCAL ||
        !projector.downloadUrl ||
        downloadManager.isDownloading(projector.id) ||
        !projectorIsUsable(projector)
      ) {
        continue;
      }
      try {
        const destination = await this.companionDestinationPath(
          model,
          projector,
        );
        this.checkSpaceAndDownload(projector.id, destination).catch(error => {
          console.warn(
            '[ModelStore] Companion recovery failed:',
            projector.id,
            error,
          );
        });
      } catch (error) {
        console.warn(
          '[ModelStore] Could not resolve the companion path:',
          projector.id,
          error,
        );
      }
    }
  };

  /**
   * Can the phone still take this projector on top of the model that is
   * running? A projector is weights too, and asking for more than the kernel
   * has — backing store included — is how the app gets killed instead of
   * answering, which is the one failure a chat turn must not produce.
   *
   * Deliberately permissive: the refusal needs `MemAvailable` plus the whole
   * swap credit to be exceeded, and a file-backed projector that only just
   * fits is worth loading. Unknown sizes or counters never refuse.
   */
  private projectorFitsMemory = async (
    mmProjPath: string,
  ): Promise<boolean> => {
    let bytes = 0;
    try {
      bytes = Number((await RNFS.stat(mmProjPath)).size);
    } catch (error) {
      console.warn('[ModelStore] Could not size the projector:', error);
      return true;
    }
    if (!Number.isFinite(bytes) || bytes <= 0) {
      return true;
    }
    await this.refreshMemoryStats();
    const headroom =
      (this.memoryStats?.availableBytes ?? 0) +
      (this.memoryBudget?.virtualBytes ?? 0);
    if (headroom <= 0 || bytes <= headroom) {
      return true;
    }
    console.warn(
      '[ModelStore] Projector',
      mmProjPath,
      'needs',
      Math.round(bytes / 1e6),
      'MB and only',
      Math.round(headroom / 1e6),
      'MB is free — not loading it',
    );
    return false;
  };

  /**
   * What the engine reports for the projector it just loaded. `audio` in
   * llama.rn means audio *input*; `audioGen` is the mtmd audio_gen capability,
   * which is the projector carrying a speech generator — the model can speak.
   */
  private readRuntimeMediaSupport = async (
    ctx: LlamaContext,
  ): Promise<MediaSupport | undefined> => {
    try {
      const support = await ctx.getMultimodalSupport();
      // Whether the key is there at all separates a projector that cannot speak
      // from a build whose native library never reported it.
      logPerf('media.runtime', {
        vision: support.vision,
        audio: support.audio,
        audioGen: support.audioGen,
        reported: 'audioGen' in support,
      });
      return {
        vision: !!support.vision,
        audioInput: !!support.audio,
        audioOutput: !!support.audioGen,
      };
    } catch (error) {
      console.warn(
        '[ModelStore] Could not read the attached projector support:',
        error,
      );
      return undefined;
    }
  };

  /**
   * Load a projector into a context and record what the engine reports.
   *
   * The clamp on image_max_tokens is llama.rn's: a projector configured above
   * the running context window cannot encode a frame it has no tokens for.
   *
   * @returns whether the context now has a usable projector
   */
  private attachMultimodal = async (
    ctx: LlamaContext,
    mmProjPath: string,
    projectionModelId?: string,
  ): Promise<boolean> => {
    // A file the engine refuses is worth naming too: it is the one answer that
    // distinguishes a wrong quant from a missing download.
    const refused: ProjectionGap = {
      kind: 'attach',
      filename: mmProjPath.split('/').pop() ?? mmProjPath,
    };
    if (!(await this.projectorFitsMemory(mmProjPath))) {
      runInAction(() => {
        this.isMultimodalActive = false;
        this.activeProjectionModelId = undefined;
        this.multimodalDevice = undefined;
        this.projectionGap = {kind: 'noRam', filename: refused.filename};
      });
      return false;
    }
    try {
      const params = {
        path: mmProjPath,
        image_max_tokens: Math.min(
          this.contextInitParams.image_max_tokens ?? 512,
          this.contextInitParams.n_ctx,
        ),
      };
      const useGPU = !this.contextInitParams.no_gpu_devices;
      let success = false;
      let device: 'gpu' | 'cpu' | undefined;
      let failure: unknown;
      try {
        success = await ctx.initMultimodal({...params, use_gpu: useGPU});
        if (success) {
          device = useGPU ? 'gpu' : 'cpu';
        }
      } catch (error) {
        failure = error;
      }
      // A projector that will not build on this GPU is still a projector: the
      // CPU encoder is slower per frame but works, and text-only is the wrong
      // answer to a device-specific kernel failure.
      if (!success && useGPU) {
        console.warn(
          '[ModelStore] Projector would not initialize on the GPU, retrying on CPU:',
          failure instanceof Error ? failure.message : failure,
        );
        failure = undefined;
        try {
          success = await ctx.initMultimodal({...params, use_gpu: false});
          if (success) {
            device = 'cpu';
          }
        } catch (error) {
          failure = error;
        }
      }
      if (!success) {
        console.error('Failed to initialize multimodal support', failure);
        runInAction(() => {
          this.isMultimodalActive = false;
          this.activeProjectionModelId = undefined;
          this.multimodalDevice = undefined;
          this.projectionGap = refused;
        });
        return false;
      }
      const isEnabled = await ctx.isMultimodalEnabled();
      console.log('Multimodal enabled status:', isEnabled);
      const runtime = isEnabled
        ? await this.readRuntimeMediaSupport(ctx)
        : undefined;
      const owner = this.activeModel;
      if (runtime && owner) {
        runInAction(() => {
          owner.mediaSupport = mergeMediaSupport(owner.mediaSupport, runtime);
        });
      }
      runInAction(() => {
        this.isMultimodalActive = isEnabled;
        this.activeProjectionModelId = isEnabled
          ? projectionModelId
          : undefined;
        this.multimodalDevice = isEnabled ? device : undefined;
        this.projectionGap = isEnabled ? {kind: 'none'} : refused;
      });
      logPerf('projector.attach', {
        device,
        gpuRequested: useGPU,
        imageMaxTokens: params.image_max_tokens,
        vision: runtime?.vision,
        audioInput: runtime?.audioInput,
        audioGen: runtime?.audioOutput,
        file: refused.filename,
      });
      return isEnabled;
    } catch (error) {
      console.error('Error initializing multimodal support:', error);
      runInAction(() => {
        this.isMultimodalActive = false;
        this.activeProjectionModelId = undefined;
        this.multimodalDevice = undefined;
        this.projectionGap = refused;
      });
      return false;
    }
  };

  /**
   * Put a projector on the context that is already running.
   *
   * llama.rn attaches mmproj to a live context, so a model loaded before its
   * pairing existed — imported, or loaded while its projector was still
   * downloading — does not need a reload to see and hear. Every media turn
   * asks this first, which is also what lets a mid-session camera switch work
   * on a model the load pass had classified as text-only.
   */
  ensureMultimodalActive = async (): Promise<boolean> => {
    if (this.isMultimodalActive) {
      return true;
    }
    const ctx = this.context;
    const model = this.activeModel;
    if (!ctx || !model) {
      return false;
    }
    // A caller asks this on a path that has a worse message to give, so an
    // unsuccessful probe — including one that cannot read the list — answers
    // "no" rather than throwing.
    let resolved: MultimodalResolution;
    try {
      resolved = await this.resolveMultimodalConfig(model);
    } catch (error) {
      console.warn('[ModelStore] Projector resolution failed:', error);
      return false;
    }
    if (!resolved.isMultimodalInit || !resolved.resolvedMmProjPath) {
      return false;
    }
    return this.attachMultimodal(
      ctx,
      resolved.resolvedMmProjPath,
      resolved.projectionModel?.id,
    );
  };

  /**
   * Determines whether multimodal (vision) should be enabled for a model load.
   *
   * Resolves multimodal config: enables vision if model supports it and a projection
   * model is available (explicit path or downloaded default).
   *
   * @returns
   * - isMultimodalInit: true if we should initialize with vision support
   * - resolvedMmProjPath: file path to the projection model (only if isMultimodalInit=true)
   * - projectionModel: the Model object for the projection (only when auto-resolved from defaults)
   *
   * Note: This is a read-only operation safe to call outside the mutex.
   */
  private resolveMultimodalConfig = async (
    model: Model,
    mmProjPath?: string,
  ): Promise<MultimodalResolution> => {
    // A model that arrived as a file has no repository listing to read the
    // projector off, so pair it from its folder before asking any preference.
    const explicitPath = model.mmprojPath ?? mmProjPath;
    let folderHasNoProjector = false;
    if (!explicitPath && !model.supportsMultimodal) {
      const paired = await this.linkLocalProjectionModels(model);
      folderHasNoProjector = paired.length === 0 && !!model.fullPath;
    }

    const visionEnabled = this.getModelVisionPreference(model);

    // Priority 1: an explicit path — the model's manual override first, then a
    // caller-supplied path. A file the user picked always wins.
    if (explicitPath && visionEnabled) {
      return {isMultimodalInit: true, resolvedMmProjPath: explicitPath};
    }

    // Priority 2: Auto-resolve from model's default projection model
    if (
      model.supportsMultimodal &&
      model.defaultProjectionModel &&
      visionEnabled
    ) {
      const projectionModel = this.models.find(
        m => m.id === model.defaultProjectionModel,
      );
      if (projectionModel?.isDownloaded && projectorIsUsable(projectionModel)) {
        const resolvedPath = await this.getModelFullPath(projectionModel);
        return {
          isMultimodalInit: true,
          resolvedMmProjPath: resolvedPath,
          projectionModel,
        };
      }
    }

    // Priority 3: a projector that is on the phone but not the auto-match. A
    // repo carries one mmproj per quant, and the phone rarely holds the one the
    // quant match asks for — an available projector beats an absent one.
    if (visionEnabled && model.compatibleProjectionModels?.length) {
      const alternative = this.models.find(
        m =>
          m.modelType === ModelType.PROJECTION &&
          m.isDownloaded &&
          projectorIsUsable(m) &&
          model.compatibleProjectionModels?.includes(m.id),
      );
      if (alternative) {
        console.warn(
          '[ModelStore] Using downloaded projector',
          alternative.filename,
          'instead of the recommended',
          model.defaultProjectionModel,
        );
        try {
          return {
            isMultimodalInit: true,
            resolvedMmProjPath: await this.getModelFullPath(alternative),
            projectionModel: alternative,
          };
        } catch (error) {
          console.warn(
            '[ModelStore] Could not resolve that projector path:',
            error,
          );
        }
      }
    }

    // Default: No multimodal support
    const missing = this.undownloadedProjectionFile(model);
    const gap: ProjectionGap = missing
      ? {kind: 'download', filename: missing}
      : folderHasNoProjector
        ? {kind: 'folder'}
        : {kind: 'none'};
    runInAction(() => {
      this.projectionGap = gap;
    });
    if (model.supportsMultimodal && visionEnabled) {
      console.warn(
        '[ModelStore]',
        model.name,
        'declares multimodal but no projector file is on the phone — it needs',
        missing ?? 'an mmproj from the same repository',
        'downloaded',
      );
    }
    return {isMultimodalInit: false, gap};
  };

  /**
   * The projector this model is paired with in the library but cannot find on
   * the phone — named, because "multimodal is not enabled" is not a file
   * anyone can go and download.
   */
  private undownloadedProjectionFile = (model: Model): string | undefined => {
    const ids = [
      model.defaultProjectionModel,
      ...(model.compatibleProjectionModels ?? []),
    ].filter((id): id is string => !!id);
    for (const id of ids) {
      const entry = this.models.find(m => m.id === id);
      if (entry && !entry.isDownloaded) {
        return entry.filename;
      }
    }
    return undefined;
  };

  private resolveDraftConfig = async (model: Model): Promise<DraftConfig> => {
    const candidate = resolveDraftCandidate(
      model,
      this.models,
      this.contextInitParams,
    );
    if (candidate.mode !== 'paired') {
      return candidate;
    }

    const resolvedDraftPath = await this.getModelFullPath(candidate.draftModel);
    if (resolvedDraftPath) {
      return {
        mode: 'paired',
        resolvedDraftPath,
        draftModel: candidate.draftModel,
      };
    }

    return unpairedDraftCandidate(model);
  };

  get effectiveDraftMode(): DraftConfig['mode'] {
    return effectiveDraftModeOf(this);
  }

  get effectiveDraftCacheDefaults(): {k: CacheType; v: CacheType} {
    return draftCacheDefaults(
      this.effectiveDraftMode,
      this.contextInitParams.flash_attn_type === 'on',
    );
  }

  setExtendedRamSetting = (setting: ExtendedRamSetting) => {
    runInAction(() => {
      this.extendedRamSetting = setting;
    });
  };

  /** RAM plus backing-store counters, read once and kept current. */
  refreshMemoryStats = async (): Promise<MemoryStats | null> => {
    try {
      const stats = await NativeHardwareInfo.getMemoryStats();
      runInAction(() => {
        this.memoryStats = stats;
      });
      return stats;
    } catch (error) {
      console.warn('[ModelStore] Native getMemoryStats failed:', error);
      runInAction(() => {
        this.memoryStats = null;
      });
      return null;
    }
  };

  /** Largest load physical RAM is known to carry; 0 when nothing is known. */
  private physicalCeilingBytes = (stats: MemoryStats | null): number => {
    const {largestSuccessfulLoad, availableMemoryCeiling} = this;
    if (
      largestSuccessfulLoad !== undefined ||
      availableMemoryCeiling !== undefined
    ) {
      return physicalBytesOf(largestSuccessfulLoad, availableMemoryCeiling);
    }
    // Cold start, with nothing measured yet: min(60% of RAM, RAM - 1.2GB).
    const total = stats?.totalBytes ?? 0;
    return Math.max(Math.min(total * 0.6, total - 1.2e9), 0);
  };

  /** What the current calibration and system counters add up to. */
  get memoryBudget(): MemoryBudget | undefined {
    if (!this.memoryStats) {
      return undefined;
    }
    return memoryBudgetFromStats(
      this.memoryStats,
      this.physicalCeilingBytes(this.memoryStats),
    );
  }

  private memoryPlanInput = async (
    model: Model,
    projectionModel?: Model,
    draftModel?: Model,
  ): Promise<PlanInput> => {
    const stats = await this.refreshMemoryStats();
    const settings = this.memoryEstimateSettings;
    return {
      requiredBytes: getModelMemoryRequirement(
        model,
        projectionModel,
        settings,
        draftModel,
      ),
      budget: memoryBudgetFromStats(stats, this.physicalCeilingBytes(stats)),
      setting: this.extendedRamSetting,
      previousAttemptCrashed: this.lastCrashedModelId === model.id,
      n_ctx: this.contextInitParams.n_ctx,
      n_batch: this.contextInitParams.n_batch,
      n_ubatch: this.contextInitParams.n_ubatch,
      backend: await inferBackendType(this.contextInitParams.devices),
      state_cache_budget_mb: stateCacheBudgetMb(this.deviceTier),
      // Re-measured per candidate: the point of shrinking the context is that
      // the KV cache is what grows while you talk. Every candidate forces mmap,
      // so the weights are file-backed here and only their working set counts.
      measure: candidate =>
        getModelMemoryRequirement(
          model,
          projectionModel,
          {
            ...settings,
            n_ctx: candidate.n_ctx,
            n_ubatch: candidate.n_ubatch,
            cache_type_k: candidate.cache_type_k,
            cache_type_v: candidate.cache_type_v,
            state_cache_budget_mb: candidate.state_cache_budget_mb,
          },
          draftModel,
          {fileBackedWeights: true},
        ),
    };
  };

  /**
   * Where this model would have to live: physical RAM, backing store, or not
   * at all. Decided before any native call, so the app can still say no
   * instead of being closed by the system for asking.
   */
  private buildMemoryPlan = async (
    model: Model,
    projectionModel?: Model,
    draftModel?: Model,
  ): Promise<MemoryPlan> => {
    const input = await this.memoryPlanInput(
      model,
      projectionModel,
      draftModel,
    );
    if (input.budget.physicalBytes <= 0) {
      // Nothing to compare against — load with the user's own parameters
      // rather than refuse a model we are unable to measure.
      return {
        mode: 'normal',
        reason: 'fits_physical',
        budget: input.budget,
        requiredBytes: input.requiredBytes,
      };
    }
    return planModelLoad(input);
  };

  /**
   * The same decision after a load already failed on memory: spill, whatever
   * the forecast said, unless the user has backing store switched off.
   */
  private forcedMemoryPlan = async (
    model: Model,
    projectionModel?: Model,
    draftModel?: Model,
  ): Promise<MemoryPlan | undefined> =>
    forcedExtendedPlan(
      await this.memoryPlanInput(model, projectionModel, draftModel),
    );

  /** Fold an extended-RAM plan into the parameters handed to llama.rn. */
  private applyMemoryPlan = (
    base: Omit<ContextParams, 'model'>,
    plan: MemoryPlan,
  ): Omit<ContextParams, 'model'> =>
    plan.mode === 'extended' && plan.params ? {...base, ...plan.params} : base;

  private markLoadAttempt = async (modelId: string): Promise<void> => {
    try {
      await AsyncStorage.setItem(
        LOAD_ATTEMPT_KEY,
        JSON.stringify({modelId, ts: Date.now()}),
      );
    } catch (error) {
      console.warn('[ModelStore] Could not record the load attempt:', error);
    }
  };

  private clearLoadAttempt = async (): Promise<void> => {
    try {
      await AsyncStorage.removeItem(LOAD_ATTEMPT_KEY);
    } catch (error) {
      console.warn('[ModelStore] Could not clear the load attempt:', error);
    }
  };

  /**
   * At launch: a marker left behind is a load that never reported back, so
   * this model is known to be able to close the app as it is configured now.
   */
  private adoptLoadCrashMarker = async (): Promise<void> => {
    try {
      const raw = await AsyncStorage.getItem(LOAD_ATTEMPT_KEY);
      if (!raw) {
        return;
      }
      await AsyncStorage.removeItem(LOAD_ATTEMPT_KEY);
      const {modelId, ts} = JSON.parse(raw) as {
        modelId?: string;
        ts?: number;
      };
      if (
        !modelId ||
        typeof ts !== 'number' ||
        Date.now() - ts > LOAD_ATTEMPT_FRESH_MS
      ) {
        return;
      }
      runInAction(() => {
        this.lastCrashedModelId = modelId;
      });
      console.warn(
        `[ModelStore] Load of ${modelId} did not report back — it will be loaded from backing store if the phone has any`,
      );
    } catch (error) {
      console.warn('[ModelStore] Could not read the load attempt:', error);
    }
  };

  /**
   * Check memory/capability requirements and show warning alert if needed.
   * Returns true if user confirms or no warning needed, false if cancelled.
   */
  private checkMemoryAndConfirm = async (
    model: Model,
    isMultimodalInit: boolean,
    projectionModel?: Model,
    draftModel?: Model,
  ): Promise<boolean> => {
    let hasMemory = true;
    try {
      hasMemory = await hasEnoughMemory(model, projectionModel, draftModel);
    } catch (error) {
      console.error('Memory check failed:', error);
      return false;
    }

    const isCapable = isMultimodalInit ? await isHighEndDevice() : true;
    const hasMemoryIssue = !hasMemory;
    const hasCapabilityIssue = isMultimodalInit && !isCapable;

    // Decided before asking: "this will not fit in RAM" and "this can run from
    // backing store" are two different conversations with the user. The same
    // verdict carries the parameters the load itself will use.
    const plan = await this.buildMemoryPlanSafely(
      model,
      projectionModel,
      draftModel,
    );
    this.pendingMemoryPlan = plan;

    if (!hasMemoryIssue && !hasCapabilityIssue) {
      return true; // No warning needed
    }

    if (plan?.mode === 'extended') {
      const alerts = uiStore.l10n.memory.alerts;
      if (this.extendedRamSetting === 'on') {
        console.warn(
          `[ModelStore] "${model.name}" exceeds physical RAM; loading from backing store without asking`,
        );
        return true;
      }
      // Two different rescues: pages the phone lends, and pages it never had.
      const borrows = plan.reason === 'virtual_ram';
      return this.confirmAlert(
        alerts.virtualRamTitle,
        t(borrows ? alerts.virtualRamMessage : alerts.storageMessage, {
          needed: formatBytes(plan.requiredBytes, 1),
          physical: formatBytes(plan.budget.physicalBytes, 1),
          ...(borrows
            ? {virtual: formatBytes(plan.budget.virtualBytes, 1)}
            : {}),
        }),
        borrows ? alerts.virtualRamContinue : alerts.storageContinue,
      );
    }

    console.warn(
      `Device performance warning for model: ${model.name} - Memory: ${hasMemoryIssue}, Capability: ${hasCapabilityIssue}`,
    );

    const alerts = uiStore.l10n.memory.alerts;
    let title: string;
    let message: string;
    let continueLabel = alerts.continue;

    if (hasMemoryIssue && hasCapabilityIssue) {
      title = alerts.combinedWarningTitle;
      message = alerts.combinedWarningMessage;
    } else if (hasMemoryIssue) {
      if (plan && OUT_OF_RANGE_REASONS.has(plan.reason)) {
        title = alerts.noRoomTitle;
        message = t(alerts.noRoomMessage, {
          needed: formatBytes(plan.requiredBytes, 1),
          physical: formatBytes(plan.budget.physicalBytes, 1),
        });
        continueLabel = alerts.tryAnyway;
      } else {
        title = alerts.memoryWarningTitle;
        message = alerts.memoryWarningMessage;
      }
    } else {
      title = alerts.multimodalWarningTitle;
      message = alerts.multimodalWarningMessage;
    }

    // Show alert and wait for user decision - this happens OUTSIDE the mutex
    return this.confirmAlert(title, message, continueLabel);
  };

  /** A plan must never block a load by failing; degrade to the old warning. */
  private buildMemoryPlanSafely = async (
    model: Model,
    projectionModel?: Model,
    draftModel?: Model,
  ): Promise<MemoryPlan | undefined> => {
    try {
      return await this.buildMemoryPlan(model, projectionModel, draftModel);
    } catch (error) {
      console.warn('[ModelStore] Memory plan failed:', error);
      return undefined;
    }
  };

  private confirmAlert = (
    title: string,
    message: string,
    continueLabel: string,
  ): Promise<boolean> =>
    new Promise(resolve => {
      Alert.alert(title, message, [
        {
          text: uiStore.l10n.memory.alerts.cancel,
          style: 'cancel',
          onPress: () => resolve(false),
        },
        {
          text: continueLabel,
          onPress: () => resolve(true),
        },
      ]);
    });

  /**
   * Take exclusive ownership of the native context for the e2e benchmark
   * runner. Sets `benchmarkActive` synchronously so any new auto-load is
   * gated, then drains the mutex (in case one is already in flight) and
   * releases whatever context exists. After this resolves, the runner can
   * safely call `initLlama` directly without racing the rest of the app.
   *
   * Pairs with `exitBenchmarkMode()`. The runner MUST call exit even on
   * failure paths or chat / header / sheet inits will stay rejected.
   */
  enterBenchmarkMode = async (): Promise<void> => {
    runInAction(() => {
      this.benchmarkActive = true;
    });

    const op = this.contextOperationMutex.then(async () => {
      // Release any context the rest of the app loaded (e.g. ChatView's
      // auto-load on cold launch). clearActiveModel:true so the queued
      // post-mutex callers see a clean slate if they ever run.
      await this._releaseContextInternal(true);
    });
    this.contextOperationMutex = op.then(() => {}).catch(() => {});
    await op;
  };

  /**
   * Hand context ownership back to the rest of the app. Intentionally
   * trivial — no native work — so it's safe to call from a `finally` block.
   */
  exitBenchmarkMode = (): void => {
    runInAction(() => {
      this.benchmarkActive = false;
    });
  };

  /**
   * Initialize a model context, optionally with multimodal support.
   *
   * Architecture:
   * - Phase 1 (outside mutex): Resolve config, check memory, show alert if needed
   * - Phase 2 (inside mutex): Release old context, load new context
   *
   * The "last-one-wins" pattern uses pendingModelId set at the START, then checked
   * both after the Alert (to skip if superseded) and inside the mutex (final check).
   * Note: "last-one-wins" not always loading the last tapped model, but it's ok, as
   * long as it is not leading the deadlock or mem leak.
   *
   * @param model The main LLM model to initialize
   * @param mmProjPath Optional path to a projection model for multimodal support
   * @returns The initialized LlamaContext, or null if cancelled/skipped
   */
  initContext = async (model: Model, mmProjPath?: string) => {
    // Benchmark mode owns the native context lifecycle end-to-end.
    // Reject synchronously so any racing caller (ChatView auto-load, header,
    // sheet) fails fast instead of silently shadowing the matrix's per-cell
    // devices / n_gpu_layers via the "already loaded → skip" path.
    if (this.benchmarkActive) {
      throw new Error(
        '[ModelStore] initContext rejected: benchmark mode is active',
      );
    }

    // MNN-LLM models (Plus) have their own load path: they are directories
    // run by the native MNN engine, not GGUF files handed to llama.rn.
    if (isMnnModel(model)) {
      return this.initMnnContext(model);
    }

    // MLX models (Plus) have their own load path on iOS: they are directories
    // run by the native MLX Swift engine, not GGUF files handed to llama.rn.
    if (isMlxModel(model)) {
      return this.initMlxContext(model);
    }

    // LiteRT-LM models (Plus) are `.litertlm` files run by the LiteRT-LM
    // engine, not GGUF files handed to llama.rn.
    if (isLitertModel(model)) {
      return this.initLitertContext(model);
    }

    // === Phase 1: Pre-flight checks OUTSIDE mutex ===

    // Mark intent immediately - this is the "last-one-wins" tracking
    // If another model is requested while we're showing an Alert, their
    // pendingModelId will overwrite ours and we'll detect it later
    this.pendingModelId = model.id;

    // Set loading state immediately for UI feedback
    runInAction(() => {
      this.isContextLoading = true;
      this.loadingModel = model;
    });

    try {
      // Resolve multimodal configuration
      const {isMultimodalInit, resolvedMmProjPath, projectionModel} =
        await this.resolveMultimodalConfig(model, mmProjPath);

      const draftConfig = await this.resolveDraftConfig(model);

      // Check memory and get user confirmation if needed (no mutex - UI interaction)
      const shouldProceed = await this.checkMemoryAndConfirm(
        model,
        isMultimodalInit,
        projectionModel,
        pairedDraftModel(draftConfig),
      );

      if (!shouldProceed) {
        throw new Error('Model loading cancelled by user');
      }

      // After Alert (if shown), check if we're still the intended model
      // Another model request might have come in while user was deciding
      if (this.pendingModelId !== model.id) {
        console.log(
          `[ModelStore] Skipping "${model.name}" - user switched to "${this.pendingModelId}" during confirmation`,
        );
        return null;
      }

      // === Phase 2: Execute context operations WITH mutex ===

      const operationPromise = this.contextOperationMutex.then(async () => {
        // A benchmark may have started while this load sat in the mutex
        // queue (cold-launch deep-link race). Bail before doing native work
        // — enterBenchmarkMode will release any context we leave behind.
        if (this.benchmarkActive) {
          console.log(
            `[ModelStore] Skipping queued load for "${model.name}" - benchmark mode is active`,
          );
          return null;
        }

        // Final check if this request is still current (last-one-wins)
        // This catches race conditions where another request queued while we waited
        if (this.pendingModelId !== model.id) {
          console.log(
            `[ModelStore] Skipping outdated load for "${model.name}" - user now wants model "${this.pendingModelId}"`,
          );
          return null;
        }

        // Skip if already loaded
        if (this.activeModelId === model.id && this.context) {
          console.log(
            `[ModelStore] Model "${model.name}" is already loaded, skipping`,
          );
          return this.context;
        }

        // Release existing context
        await this._releaseContextInternal();

        // Small delay for native cleanup before loading next model
        await new Promise(resolve => setTimeout(resolve, 100));

        // Proceed with actual initialization
        return this.proceedWithInitialization(
          model,
          resolvedMmProjPath,
          isMultimodalInit,
          projectionModel,
          draftConfig,
        );
      });

      // Keep mutex chain intact by swallowing errors
      this.contextOperationMutex = operationPromise
        .then(() => {})
        .catch(() => {});

      return await operationPromise;
    } finally {
      runInAction(() => {
        this.isContextLoading = false;
        this.loadingModel = undefined;
      });
    }
  };

  private createLlamaContext = (
    filePath: string,
    settings: Omit<ContextParams, 'model'>,
  ): Promise<LlamaContext> =>
    initLlama(
      {
        model: filePath,
        ...settings, // Use settings without version for llama.rn
        use_progress_callback: true,
      },
      (_progress: number) => {
        //console.log('progress: ', _progress);
      },
    );

  /**
   * One load, and one retry from virtual RAM when that load fails on memory
   * after the forecast claimed the model would fit. A native out-of-memory
   * error that returns instead of killing the process is the case this saves.
   */
  private loadWithMemoryFallback = async (
    filePath: string,
    baseSettings: Omit<ContextParams, 'model'>,
    plan: MemoryPlan,
    model: Model,
    projectionModel?: Model,
    draftModel?: Model,
  ): Promise<{
    ctx: LlamaContext;
    settings: Omit<ContextParams, 'model'>;
    plan: MemoryPlan;
  }> => {
    const settings = this.applyMemoryPlan(baseSettings, plan);
    try {
      const ctx = await this.createLlamaContext(filePath, settings);
      return {ctx, settings, plan};
    } catch (error) {
      if (plan.mode !== 'normal' || !isMemoryError(error)) {
        throw error;
      }
      const fallback = await this.forcedMemoryPlan(
        model,
        projectionModel,
        draftModel,
      );
      if (!fallback?.params) {
        throw error;
      }
      console.warn(
        '[ModelStore] Load ran out of memory — retrying once from virtual RAM',
      );
      const retrySettings = this.applyMemoryPlan(baseSettings, fallback);
      const ctx = await this.createLlamaContext(filePath, retrySettings);
      return {ctx, settings: retrySettings, plan: fallback};
    }
  };

  /**
   * Load an MNN-LLM model directory. Mirrors initContext's last-one-wins
   * mutex flow, without the llama.rn pre-flight (memory plan, GGUF header,
   * projector resolution) that only applies to GGUF files.
   */
  private initMnnContext = async (model: Model) => {
    if (!isPlusUnlocked()) {
      throw new Error(uiStore.l10n.models.mnn.plusRequired);
    }
    this.pendingModelId = model.id;
    runInAction(() => {
      this.isContextLoading = true;
      this.loadingModel = model;
    });
    try {
      const operationPromise = this.contextOperationMutex.then(async () => {
        if (this.benchmarkActive) {
          return null;
        }
        if (this.pendingModelId !== model.id) {
          return null;
        }
        if (this.activeModelId === model.id && this.context) {
          return this.context;
        }
        await this._releaseContextInternal();
        await new Promise(resolve => setTimeout(resolve, 100));
        return this.proceedWithMnnInitialization(model);
      });
      this.contextOperationMutex = operationPromise
        .then(() => {})
        .catch(() => {});
      return await operationPromise;
    } finally {
      runInAction(() => {
        this.isContextLoading = false;
        this.loadingModel = undefined;
      });
    }
  };

  private proceedWithMnnInitialization = async (model: Model) => {
    const configPath = await this.getModelFullPath(model);
    if (!configPath) {
      throw new Error('Model path is undefined');
    }

    // Validate that every file referenced by config.json exists before handing
    // the folder to the native engine. A missing referenced file can crash the
    // native MNN library instead of returning an error.
    const dirPath = configPath.substring(0, configPath.lastIndexOf('/'));
    try {
      const raw = await RNFS.readFile(configPath, 'utf8');
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      const fields = [
        'llm_model',
        'llm_weight',
        'tokenizer_file',
        'visual_model',
        'audio_model',
        'embedding_model',
        'embedding_file',
        'lm_model',
        'llm_config',
      ];
      for (const field of fields) {
        const value = parsed[field];
        if (typeof value !== 'string' || value.length === 0) {
          continue;
        }
        // block_model is a pattern (contains {idx}); skip existence check.
        if (value.includes('{')) {
          continue;
        }
        const relative = value.replace(/^\.\//, '');
        const candidate = `${dirPath}/${relative}`;
        if (!(await RNFS.exists(candidate))) {
          throw new Error(
            `MNN model is missing a referenced file: ${relative}`,
          );
        }
      }
      // Ensure llm_config.json (model structure) exists: default name if absent.
      const llmConfigName =
        typeof parsed.llm_config === 'string' && parsed.llm_config.length > 0
          ? parsed.llm_config.replace(/^\.\//, '')
          : 'llm_config.json';
      if (!llmConfigName.includes('{')) {
        const llmConfigPath = `${dirPath}/${llmConfigName}`;
        if (!(await RNFS.exists(llmConfigPath))) {
          throw new Error(
            `MNN model is missing a referenced file: ${llmConfigName}`,
          );
        }
      }
    } catch (error) {
      if (
        error instanceof Error &&
        error.message.startsWith('MNN model is missing')
      ) {
        throw error;
      }
      // If config cannot be read/parsed, let the native load attempt report it.
    }

    runInAction(() => {
      this.isMultimodalActive = false;
      this.activeProjectionModelId = undefined;
      this.multimodalDevice = undefined;
      this.projectionGap = {kind: 'none'};
    });

    const tmpDir = `${RNFS.CachesDirectoryPath}/mnn_tmp`;
    try {
      if (!(await RNFS.exists(tmpDir))) {
        await RNFS.mkdir(tmpDir);
      }
    } catch (error) {
      console.warn('[ModelStore] Could not create MNN temp dir:', error);
    }

    try {
      await this.markLoadAttempt(model.id);
      const t0 = Date.now();
      let threads = 4;
      try {
        threads = Math.min((await getRecommendedThreadCount()) || 4, 4);
      } catch {
        // keep the safe default
      }
      const ctx = await createMnnContext({
        configPath,
        modelName: model.name,
        modelSize: model.size,
        threads,
        tmpDir,
      });
      console.log('MNN init time: ', Date.now() - t0);
      await this.clearLoadAttempt();

      runInAction(() => {
        this.lastCrashedModelId = undefined;
        this.activeMemoryPlan = undefined;
        this.context = ctx as unknown as LlamaContext;
        this.engine = new LocalCompletionEngine(ctx as unknown as LlamaContext);
        this.activeRemoteBinding = undefined;
        this.activeContextSettings = undefined;
        this.loadedModelBytes = model.size > 0 ? model.size : undefined;
        this.setActiveModel(model.id);
        this.pendingModelId = null;
      });

      return ctx;
    } catch (error) {
      console.error(
        `Failed to initialize MNN model "${model.name}" (${model.id}):`,
        error,
      );
      await this.clearLoadAttempt();
      const errorState = createErrorState(error, 'modelInit', undefined, {
        modelId: model.id,
        modelName: model.name,
        modelUrl: model.hfUrl,
        modelSize: model.size,
        contextParams: undefined,
      });
      runInAction(() => {
        this.modelLoadError = errorState;
      });
      throw error;
    } finally {
      runInAction(() => {
        this.lastUsedModelId = model.id;
      });
    }
  };

  /**
   * Load an MLX model directory on iOS. Mirrors initMnnContext's
   * last-one-wins mutex flow, without the llama.rn pre-flight.
   */
  private initMlxContext = async (model: Model) => {
    if (!isPlusUnlocked()) {
      throw new Error(uiStore.l10n.models.mlx.plusRequired);
    }
    this.pendingModelId = model.id;
    runInAction(() => {
      this.isContextLoading = true;
      this.loadingModel = model;
    });
    try {
      const operationPromise = this.contextOperationMutex.then(async () => {
        if (this.benchmarkActive) {
          return null;
        }
        if (this.pendingModelId !== model.id) {
          return null;
        }
        if (this.activeModelId === model.id && this.context) {
          return this.context;
        }
        await this._releaseContextInternal();
        await new Promise(resolve => setTimeout(resolve, 100));
        return this.proceedWithMlxInitialization(model);
      });
      this.contextOperationMutex = operationPromise
        .then(() => {})
        .catch(() => {});
      return await operationPromise;
    } finally {
      runInAction(() => {
        this.isContextLoading = false;
        this.loadingModel = undefined;
      });
    }
  };

  private proceedWithMlxInitialization = async (model: Model) => {
    const configPath = await this.getModelFullPath(model);
    if (!configPath) {
      throw new Error('Model path is undefined');
    }

    runInAction(() => {
      this.isMultimodalActive = false;
      this.activeProjectionModelId = undefined;
      this.multimodalDevice = undefined;
      this.projectionGap = {kind: 'none'};
    });

    const tmpDir = `${RNFS.CachesDirectoryPath}/mlx_tmp`;
    try {
      if (!(await RNFS.exists(tmpDir))) {
        await RNFS.mkdir(tmpDir);
      }
    } catch (error) {
      console.warn('[ModelStore] Could not create MLX temp dir:', error);
    }

    try {
      await this.markLoadAttempt(model.id);
      const t0 = Date.now();
      const ctx = await createMlxContext({
        configPath,
        modelName: model.name,
        modelSize: model.size,
        tmpDir,
      });
      console.log('MLX init time: ', Date.now() - t0);
      await this.clearLoadAttempt();

      runInAction(() => {
        this.lastCrashedModelId = undefined;
        this.activeMemoryPlan = undefined;
        this.context = ctx as unknown as LlamaContext;
        this.engine = new LocalCompletionEngine(ctx as unknown as LlamaContext);
        this.activeRemoteBinding = undefined;
        this.activeContextSettings = undefined;
        this.loadedModelBytes = model.size > 0 ? model.size : undefined;
        this.setActiveModel(model.id);
        this.pendingModelId = null;
      });

      return ctx;
    } catch (error) {
      console.error(
        `Failed to initialize MLX model "${model.name}" (${model.id}):`,
        error,
      );
      await this.clearLoadAttempt();
      const errorState = createErrorState(error, 'modelInit', undefined, {
        modelId: model.id,
        modelName: model.name,
        modelUrl: model.hfUrl,
        modelSize: model.size,
        contextParams: undefined,
      });
      runInAction(() => {
        this.modelLoadError = errorState;
      });
      throw error;
    } finally {
      runInAction(() => {
        this.lastUsedModelId = model.id;
      });
    }
  };

  /**
   * Load a LiteRT-LM model file on Android. Mirrors initMnnContext's
   * last-one-wins mutex flow, without the llama.rn pre-flight.
   */
  private initLitertContext = async (model: Model) => {
    if (!isPlusUnlocked()) {
      throw new Error(uiStore.l10n.models.litert.plusRequired);
    }
    this.pendingModelId = model.id;
    runInAction(() => {
      this.isContextLoading = true;
      this.loadingModel = model;
    });
    try {
      const operationPromise = this.contextOperationMutex.then(async () => {
        if (this.benchmarkActive) {
          return null;
        }
        if (this.pendingModelId !== model.id) {
          return null;
        }
        if (this.activeModelId === model.id && this.context) {
          return this.context;
        }
        await this._releaseContextInternal();
        await new Promise(resolve => setTimeout(resolve, 100));
        return this.proceedWithLitertInitialization(model);
      });
      this.contextOperationMutex = operationPromise
        .then(() => {})
        .catch(() => {});
      return await operationPromise;
    } finally {
      runInAction(() => {
        this.isContextLoading = false;
        this.loadingModel = undefined;
      });
    }
  };

  private proceedWithLitertInitialization = async (model: Model) => {
    const filePath = await this.getModelFullPath(model);
    if (!filePath) {
      throw new Error('Model path is undefined');
    }

    runInAction(() => {
      this.isMultimodalActive = false;
      this.activeProjectionModelId = undefined;
      this.multimodalDevice = undefined;
      this.projectionGap = {kind: 'none'};
    });

    try {
      await this.markLoadAttempt(model.id);
      const t0 = Date.now();
      const ctx = await createLitertContext({
        filePath,
        modelName: model.name,
        modelSize: model.size,
        backend: 'gpu',
      });
      console.log('LiteRT-LM init time: ', Date.now() - t0);
      await this.clearLoadAttempt();

      runInAction(() => {
        this.lastCrashedModelId = undefined;
        this.activeMemoryPlan = undefined;
        this.context = ctx as unknown as LlamaContext;
        this.engine = new LocalCompletionEngine(ctx as unknown as LlamaContext);
        this.activeRemoteBinding = undefined;
        this.activeContextSettings = undefined;
        this.loadedModelBytes = model.size > 0 ? model.size : undefined;
        this.setActiveModel(model.id);
        this.pendingModelId = null;
        // LiteRT-LM bundles do not expose a thinking channel the way llama.cpp
        // models do. The Qwen3.5-2B bundle shipped with Uchqun emits no thinking
        // tags, so mark it non-reasoning; other bundles stay 'unknown' until a
        // run actually produces reasoning (learn-from-stream flips to 'yes').
        const isQwen35 =
          /qwen3\.5/i.test(model.name || '') ||
          /qwen3\.5/i.test(model.filename || '');
        if (isQwen35) {
          model.reasoning = {
            isReasoning: 'no',
            source: 'detected',
            supportsEffort: false,
            effortValues: [],
            effortSource: 'none',
          };
        } else if (!model.reasoning) {
          model.reasoning = {
            isReasoning: 'unknown',
            source: 'unknown',
            supportsEffort: false,
            effortValues: [],
            effortSource: 'none',
          };
        }
        model.supportsThinking = model.reasoning?.isReasoning !== 'no';
      });

      return ctx;
    } catch (error) {
      console.error(
        `Failed to initialize LiteRT-LM model "${model.name}" (${model.id}):`,
        error,
      );
      await this.clearLoadAttempt();
      const errorState = createErrorState(error, 'modelInit', undefined, {
        modelId: model.id,
        modelName: model.name,
        modelUrl: model.hfUrl,
        modelSize: model.size,
        contextParams: undefined,
      });
      runInAction(() => {
        this.modelLoadError = errorState;
      });
      throw error;
    } finally {
      runInAction(() => {
        this.lastUsedModelId = model.id;
      });
    }
  };

  /**
   * Proceed with the actual model initialization after device capability checks
   */
  private async proceedWithInitialization(
    model: Model,
    mmProjPath?: string,
    isMultimodalInit: boolean = false,
    projectionModel?: Model,
    draftConfig?: DraftConfig,
  ): Promise<LlamaContext> {
    const filePath = await this.getModelFullPath(model);
    if (!filePath) {
      throw new Error('Model path is undefined');
    }

    runInAction(() => {
      this.isMultimodalActive = false; // Reset until we confirm it's enabled
      this.activeProjectionModelId = projectionModel?.id;
      // A new context has not encoded a frame yet, so the device the last one
      // used is not an answer about this one.
      this.multimodalDevice = undefined;
      // Whatever the previous context could not find is not this model's story.
      this.projectionGap = {kind: 'none'};
    });

    // Get all effective initialization settings BEFORE try block
    // so they're available for error reporting if initialization fails
    const effectiveSettings = await this.getEffectiveContextInitParams(
      filePath,
      draftConfig,
    );

    // Where the model is going to live. The pre-flight check hands its verdict
    // down; a load that reaches here without one (an auto-reload after a
    // release, for instance) decides for itself — and a decision that fails
    // must not be the reason the load never started.
    const draftModel = pairedDraftModel(draftConfig);
    const plan: MemoryPlan = this.pendingMemoryPlan ??
      (await this.buildMemoryPlanSafely(
        model,
        projectionModel,
        draftModel,
      )) ?? {
        mode: 'normal',
        reason: 'fits_physical',
        budget: this.memoryBudget ?? memoryBudgetFromStats(null, 0),
        requiredBytes: 0,
      };
    this.pendingMemoryPlan = undefined;

    try {
      // Recorded before the native call: a kernel that takes the process leaves
      // no error here for us to catch, so the next launch reads this instead.
      await this.markLoadAttempt(model.id);

      const t0 = Date.now();
      const loaded = await this.loadWithMemoryFallback(
        filePath,
        effectiveSettings,
        plan,
        model,
        projectionModel,
        draftModel,
      );
      const {ctx, settings: usedSettings, plan: usedPlan} = loaded;
      const t1 = Date.now();
      console.log('init time: ', t1 - t0);

      await this.clearLoadAttempt();
      runInAction(() => {
        this.lastCrashedModelId = undefined;
        this.activeMemoryPlan =
          usedPlan.mode === 'extended' ? usedPlan : undefined;
      });

      // Create properly versioned ContextInitParams
      const contextInitParams = createContextInitParams(usedSettings);

      await this.updateModelStopTokens(ctx, model);

      // Check and update thinking capabilities
      await this.updateModelThinkingCapabilities(ctx, model);

      // Initialize multimodal support if mmproj path was provided
      if (isMultimodalInit && mmProjPath) {
        console.log('Initializing multimodal support with path:', mmProjPath);
        await this.attachMultimodal(ctx, mmProjPath, projectionModel?.id);
      }

      runInAction(() => {
        this.context = ctx;
        this.engine = new LocalCompletionEngine(ctx);
        this.activeRemoteBinding = undefined;
        this.activeContextSettings = contextInitParams;
        this.setActiveModel(model.id);
        this.pendingModelId = null;
      });

      try {
        const loadedBytes = getModelMemoryRequirement(
          model,
          projectionModel,
          this.memoryEstimateSettings,
          draftModel,
        );
        runInAction(() => {
          this.loadedModelBytes = loadedBytes;
        });
      } catch (error) {
        console.warn('[ModelStore] Failed to estimate loaded model:', error);
      }

      // Update largestSuccessfulLoad using GGUF estimator. An extended load is
      // not evidence about physical RAM — it succeeded because the model did
      // not have to fit in it — so it must not raise that ceiling.
      if (usedPlan.mode !== 'extended') {
        try {
          const estimated = getModelMemoryRequirement(
            model,
            projectionModel,
            {...contextInitParams, state_cache_budget_mb: 0},
            draftModel,
          );
          runInAction(() => {
            if (
              this.largestSuccessfulLoad === undefined ||
              estimated > this.largestSuccessfulLoad
            ) {
              this.largestSuccessfulLoad = estimated;
            }
          });
        } catch (error) {
          console.warn(
            '[ModelStore] Failed to update largestSuccessfulLoad:',
            error,
          );
        }
      }

      return ctx;
    } catch (error) {
      console.error(
        `Failed to initialize model context for "${model.name}" (${model.id}):`,
        error,
      );

      // The process survived, so the marker has served its purpose; what is
      // worth remembering is whether memory was the reason.
      await this.clearLoadAttempt();
      if (isMemoryError(error)) {
        runInAction(() => {
          this.lastCrashedModelId = model.id;
        });
      }

      // Set error state for UI feedback - include model info and context params for error reporting
      const errorState = createErrorState(error, 'modelInit', undefined, {
        modelId: model.id,
        modelName: model.name,
        modelUrl: model.hfUrl,
        modelSize: model.size,
        contextParams: effectiveSettings,
      });
      runInAction(() => {
        this.modelLoadError = errorState;
      });

      throw error;
    } finally {
      runInAction(() => {
        this.lastUsedModelId = model.id;
      });
    }
  }

  /** Internal release - caller must already hold the mutex. */
  private _releaseContextInternal = async (
    clearActiveModel: boolean = false,
  ) => {
    console.log('attempt to release');
    chatSessionStore.exitEditMode();
    this.isReleasingContext = true;
    try {
      vtrace('abortActive', {
        by: 'release',
        clearActiveModel,
        app: this.appState,
      });
      await this.generationSlot.abortActive();
      return await this.releaseEngine(clearActiveModel);
    } finally {
      this.isReleasingContext = false;
    }
  };

  private releaseEngine = async (clearActiveModel: boolean) => {
    if (!this.context) {
      // For remote models or deletion scenarios, clear engine and state
      if (this.engine || clearActiveModel) {
        // Stop any active remote completion
        if (this.engine) {
          try {
            await this.engine.stopCompletion();
          } catch {
            // Ignore errors from stopping remote completion
          }
        }
        runInAction(() => {
          this.engine = undefined;
          this.activeRemoteBinding = undefined;
          if (clearActiveModel) {
            this.activeModelId = undefined;
          }
          this.isMultimodalActive = false;
          this.activeProjectionModelId = undefined;
        });
      }
      if (!this.engine && !clearActiveModel) {
        return 'No context to release';
      }
      return 'Remote engine cleared';
    }

    try {
      if (this.isMultimodalActive) {
        console.log('Releasing multimodal context first');
        try {
          await this.context.releaseMultimodal();
          // Immediately clear multimodal state after successful release
          runInAction(() => {
            this.isMultimodalActive = false;
            this.activeProjectionModelId = undefined;
          });
          console.log('Multimodal context released and state cleared');
        } catch (error) {
          console.error('Error releasing multimodal context:', error);
          // Even if release fails, clear the state to prevent blocking deletion
          runInAction(() => {
            this.isMultimodalActive = false;
            this.activeProjectionModelId = undefined;
          });
        }
      }

      // Then release the main context
      await this.context.release();
      console.log('released');
    } catch (error) {
      console.error('Error during context release:', error);
    } finally {
      runInAction(() => {
        this.context = undefined;
        this.engine = undefined;
        this.activeRemoteBinding = undefined;
        this.activeContextSettings = undefined;
        this.loadedModelBytes = undefined;
        this.activeMemoryPlan = undefined;
        // Ensure multimodal state is cleared even if something went wrong above
        this.isMultimodalActive = false;
        this.activeProjectionModelId = undefined;
        // Clear active model if requested (for deletion scenarios)
        if (clearActiveModel) {
          this.activeModelId = undefined;
        }
      });

      // Update availableMemoryCeiling after release (clean state)
      try {
        const availableBytes = await NativeHardwareInfo.getAvailableMemory();
        runInAction(() => {
          if (
            this.availableMemoryCeiling === undefined ||
            availableBytes > this.availableMemoryCeiling
          ) {
            this.availableMemoryCeiling = availableBytes;
          }
        });
      } catch (error) {
        console.warn(
          '[ModelStore] Failed to update availableMemoryCeiling:',
          error,
        );
      }
    }
    return 'Context released successfully';
  };

  /** Acquires mutex before releasing context. */
  releaseContext = async (clearActiveModel: boolean = false) => {
    const operationPromise = this.contextOperationMutex.then(async () => {
      return this._releaseContextInternal(clearActiveModel);
    });

    // Swallow errors to keep mutex chain intact
    this.contextOperationMutex = operationPromise
      .then(() => {})
      .catch(() => {});

    return operationPromise;
  };

  manualReleaseContext = async () => {
    this.pendingModelId = null;
    await this.releaseContext(true); // Clear active model for manual release
  };

  get activeModel(): Model | undefined {
    // Look in local models first, then remote models
    return (
      this.models.find(model => model.id === this.activeModelId) ||
      this.remoteModels.find(model => model.id === this.activeModelId)
    );
  }

  private get capabilityEnv(): CapabilityEnv {
    return {
      remoteCaps: serverStore.remoteCaps,
      listCaps: serverStore.listCaps,
      binding: this.activeRemoteBinding,
      isMultimodalActive: this.isMultimodalActive,
      activeContextSettings: this.activeContextSettings,
      activeModelId: this.activeModelId,
    };
  }

  /**
   * Capabilities of any model, active or not — the model card's entry point.
   * Never annotate it explicitly as `action`: that untracks the observable
   * reads, so every card would freeze on its first value while the suite
   * stayed green.
   */
  capsFor = (model: Model | undefined): ModelCapabilityView =>
    resolveModelCaps(model, this.capabilityEnv);

  /** Capabilities of the live session — chat's entry point. */
  get activeModelCaps(): ModelCapabilityView {
    return this.capsFor(this.activeModel);
  }

  /**
   * What the live session can accept as media. Only an attached projector
   * answers this: a flag on the model record says what the repository claimed,
   * the projector says what is in memory right now.
   */
  get activeMediaSupport(): MediaSupport {
    if (!this.isMultimodalActive) {
      return EMPTY_MEDIA_SUPPORT;
    }
    const model = this.activeModel;
    return model ? mediaSupportOf(model) : EMPTY_MEDIA_SUPPORT;
  }

  /**
   * Whether the live model can voice its own reply. Unlike
   * `activeMediaSupport`, this does not wait for a projector to be attached:
   * `generateSpeech` attaches what it needs itself, and a session that has sent
   * no media yet has nothing attached — which is exactly the state voice mode
   * starts in. Only a scanned record counts as the claim; a legacy model with no
   * `mediaSupport` has never been read and is not assumed to speak.
   */
  get activeModelCanSpeak(): boolean {
    return (
      this.activeModel?.mediaSupport?.audioOutput === true ||
      this.activeMediaSupport.audioOutput
    );
  }

  get activeSamplerDefaults(): Samplers | undefined {
    return samplerDefaultsFor(
      this.activeModel,
      serverStore.remoteCaps,
      this.activeRemoteBinding,
    );
  }

  get lastUsedModel(): Model | undefined {
    return this.lastUsedModelId
      ? this.models.find(m => m.id === this.lastUsedModelId && m.isDownloaded)
      : undefined;
  }

  get memoryEstimateSettings(): MemoryEstimateSettings {
    return {
      ...this.contextInitParams,
      state_cache_budget_mb: stateCacheBudgetMb(this.deviceTier),
    };
  }

  /**
   * Returns a string context identifier for the active model.
   * For local models: the numeric native context ID as a string.
   * For remote models: "remote-{serverId}" string.
   */
  get contextId(): string | undefined {
    if (this.context) {
      return String(this.context.id);
    }
    const model = this.activeModel;
    if (model?.origin === ModelOrigin.REMOTE && model.serverId) {
      return `remote-${model.serverId}`;
    }
    return undefined;
  }

  /**
   * Derived from `serverStore.userSelectedModels` and `serverStore.servers` —
   * not from `serverModels`, so the list a server currently advertises does not
   * change which cards exist. Remote models are never stored in the persisted
   * `models` array.
   */
  get remoteModels(): Model[] {
    const models: Model[] = [];
    for (const selected of serverStore.userSelectedModels) {
      const server = serverStore.servers.find(s => s.id === selected.serverId);
      if (!server) {
        continue;
      }
      // Use the remote model ID as the display name
      models.push(
        createRemoteModel({
          serverId: selected.serverId,
          serverName: server.name,
          remoteModelId: selected.remoteModelId,
          modelName: selected.remoteModelId,
        }),
      );
    }
    return models;
  }

  setActiveModel(modelId: string) {
    this.activeModelId = modelId;
  }

  /**
   * Set a remote model as the active model and create an OpenAI completion engine.
   * Releases any active local context first.
   */
  setRemoteModel = async (model: Model): Promise<void> => {
    if (!model.serverId || !model.remoteModelId) {
      throw new Error('Model is missing remote configuration');
    }

    this.pendingModelId = model.id;

    // Release any existing context (local or remote)
    await this.releaseContext();

    const apiKey = await serverStore.getApiKey(model.serverId);
    const server = serverStore.servers.find(s => s.id === model.serverId);
    if (!server) {
      throw new Error('Server not found');
    }

    const serverType = toServerType(server.serverType);
    const hasRouter = profileFor(serverType).hasRouter;
    const binding = {
      modelId: model.id,
      serverId: model.serverId,
      remoteModelId: model.remoteModelId,
      url: server.url,
      serverType,
    };
    const endpoint = {
      url: server.url,
      remoteModelId: model.remoteModelId,
      apiKey,
      timeoutMs: server.requestTimeoutMs,
      serverType,
    };

    runInAction(() => {
      this.engine = hasRouter
        ? new OpenAICompletionEngine(endpoint, {
            ensureReady: (signal, options) =>
              routerStore.ensureReady(binding, signal, options),
          })
        : new OpenAICompletionEngine(endpoint);
      this.activeRemoteBinding = binding;
      this.setActiveModel(model.id);
      // Do NOT set lastUsedModelId for remote models -- server may be offline on next launch
    });

    serverStore
      .fetchRemoteModelCaps(model.serverId, model.remoteModelId, apiKey)
      .catch(() => {});
    if (hasRouter) {
      routerStore
        .ensureLoaded(model.serverId, model.remoteModelId)
        .catch(() => {});
    }
  };

  /**
   * Public method that routes model selection to the appropriate handler.
   * All callsites should use selectModel() instead of initContext() directly.
   * - Remote models: calls setRemoteModel()
   * - Local models: calls initContext()
   */
  selectModel = async (model: Model): Promise<void> => {
    if (model.origin === ModelOrigin.REMOTE) {
      await this.setRemoteModel(model);
    } else {
      await this.initContext(model);
    }
  };

  downloadHFModel = async (
    hfModel: HuggingFaceModel,
    modelFile: ModelFile,
    options?: {
      enableVision?: boolean;
      projectionModelId?: string; // User-selected projection model
    },
  ) => {
    try {
      const newModel = await this.addHFModel(hfModel, modelFile);
      if (!newModel) {
        throw new Error('Failed to add model to store');
      }

      // Set vision preference based on user choice
      if (newModel.supportsMultimodal && options?.enableVision !== undefined) {
        this.setModelVisionEnabled(newModel.id, options.enableVision);
        // runInAction(() => {
        //   newModel.visionEnabled = options.enableVision;
        // });
      }

      // Override default projection model with user selection if provided
      if (newModel.supportsMultimodal && options?.projectionModelId) {
        // Validate that selected projection model exists in repository
        const mmprojFiles = getMmprojFiles(hfModel.siblings || []);
        const selectedExists = mmprojFiles.some(
          file =>
            `${hfModel.id}/${file.rfilename}` === options.projectionModelId,
        );

        if (selectedExists) {
          runInAction(() => {
            newModel.defaultProjectionModel = options.projectionModelId;
          });
        } else {
          console.warn(
            'Selected projection model not found in repository, using auto-determined default',
          );
        }
      }

      // Wait a bit to ensure the projection model is added to the store
      // This is needed because addHFModel adds mmproj models asynchronously
      await new Promise(resolve => setTimeout(resolve, 200));

      // Use the centralized download method which handles mmproj automatically
      this.checkSpaceAndDownload(newModel.id);

      // The error handling is now done in the downloadManager callbacks
    } catch (error) {
      // Only handle errors related to the initial setup before the download starts
      console.error('Failed to set up HF model download:', error);
      Alert.alert(
        uiStore.l10n.errors.downloadSetupFailedTitle,
        t(uiStore.l10n.errors.downloadSetupFailedMessage, {
          message: (error as Error).message,
        }),
      );
    }
  };

  /**
   * Adds a new HF model to the models list, only if it doesn't exist yet.
   * For multimodal models, ensures all required projection models are also added.
   * @param hfModel - The Hugging Face model to add.
   * @param modelFile - The model file to add.
   * @returns The new model that was added.
   */
  addHFModel = async (hfModel: HuggingFaceModel, modelFile: ModelFile) => {
    const newModel = hfAsModel(hfModel, modelFile);
    const storeModel = this.models.find(m => m.id === newModel.id);

    // For non-multimodal models, return early if the model already exists
    if (storeModel && !newModel.supportsMultimodal) {
      return storeModel;
    }

    // Add the model to the store if it doesn't exist
    let modelToReturn = storeModel;
    if (!storeModel) {
      runInAction(() => {
        this.models.push(newModel);
      });
      modelToReturn = newModel;
    }

    // For multimodal models, always ensure projection models are in the store
    if (
      newModel.supportsMultimodal &&
      newModel.compatibleProjectionModels?.length
    ) {
      // Get the mmproj files from the repository
      const mmprojFiles = getMmprojFiles(hfModel.siblings || []);

      // Add each projection model to the store if it doesn't exist
      for (const mmprojFile of mmprojFiles) {
        const projModelId = `${hfModel.id}/${mmprojFile.rfilename}`;
        const existingProjModel = this.models.find(m => m.id === projModelId);

        if (!existingProjModel) {
          // Create and add the projection model
          const projModel = hfAsModel(hfModel, mmprojFile);
          runInAction(() => {
            this.models.push(projModel);
          });
        }
      }

      // If we're working with an existing model, update its projection model references
      // to ensure they're current with what's now in the store
      if (storeModel) {
        const updatedCompatibleModels = mmprojFiles.map(
          file => `${hfModel.id}/${file.rfilename}`,
        );

        runInAction(() => {
          // Update compatible projection models list
          storeModel.compatibleProjectionModels = updatedCompatibleModels;

          // Ensure default projection model is set if not already set
          if (
            !storeModel.defaultProjectionModel &&
            updatedCompatibleModels.length > 0
          ) {
            // Use the same logic as hfAsModel to determine the default
            const mmprojFilenames = mmprojFiles.map(file => file.rfilename);
            const recommendedFile = getRecommendedProjectionModel(
              modelFile.rfilename,
              mmprojFilenames,
            );
            if (recommendedFile) {
              storeModel.defaultProjectionModel = `${hfModel.id}/${recommendedFile}`;
            }
          }
        });
        this.refreshPairedMediaSupport(storeModel);
      }
    }

    // If this is a projection model, check if we need to update any vision models
    if (newModel.modelType === ModelType.PROJECTION) {
      // Get the repository ID from the model ID
      const repoId = newModel.id.split('/').slice(0, 2).join('/');

      // Find vision models from the same repository
      const visionModels = this.models.filter(
        m =>
          m.supportsMultimodal &&
          m.id.startsWith(repoId) &&
          m.id !== newModel.id,
      );

      // Update the compatible projection models for each vision model
      for (const visionModel of visionModels) {
        if (!visionModel.compatibleProjectionModels?.includes(newModel.id)) {
          runInAction(() => {
            if (!visionModel.compatibleProjectionModels) {
              visionModel.compatibleProjectionModels = [];
            }
            visionModel.compatibleProjectionModels.push(newModel.id);

            // If no default projection model is set, set this one as default
            if (!visionModel.defaultProjectionModel) {
              visionModel.defaultProjectionModel = newModel.id;
            }
          });
          this.refreshPairedMediaSupport(visionModel);
        }
      }
    }

    await this.refreshDownloadStatuses();
    return modelToReturn;
  };

  /**
   * Lazy-register a curated onboarding-pal HF entry into `models`.
   * Single writer for HF-origin onboarding picks; only call site is
   * `useOnboardingHandlers.finish`. Synthesizes the minimal
   * `{hfModel, modelFile}` pair and delegates to `addHFModel`, which
   * provides idempotency. `siblings: []` keeps `isVisionRepo` false so
   * no projection model materializes (text-only by design).
   */
  registerOnboardingPalModel = async (
    entry: OnboardingPalModelEntry,
  ): Promise<Model | undefined> => {
    const modelFile: ModelFile = {
      rfilename: entry.filename,
      url: entry.downloadUrl,
      size: entry.sizeBytes,
    } as ModelFile;
    const hfModel: HuggingFaceModel = {
      id: entry.repo,
      author: entry.author,
      url: `https://huggingface.co/${entry.repo}`,
      specs: {gguf: {total: entry.params}},
      siblings: [] as ModelFile[],
    } as HuggingFaceModel;
    return this.addHFModel(hfModel, modelFile);
  };

  removeModelByFullPath = (fullPath: string) => {
    const index = this.models.findIndex(
      m =>
        (m.isLocal || m.origin === ModelOrigin.LOCAL) &&
        m.fullPath === fullPath,
    );
    if (index !== -1) {
      this.models.splice(index, 1);
    }
  };

  addLocalModel = async (localFilePath: string) => {
    const filename = localFilePath.split('/').pop(); // Extract filename from path
    if (!filename) {
      throw new Error('Invalid local file path');
    }

    // Read file size from disk
    let fileSize = 0;
    try {
      const stat = await RNFS.stat(localFilePath);
      fileSize = Number(stat.size) || 0;
    } catch (e) {
      console.warn('[ModelStore] Failed to read file size:', e);
    }

    const defaultSettings = getLocalModelDefaultSettings();

    const model: Model = {
      id: uuidv4(), // Generate a unique ID
      author: '',
      name: filename,
      size: fileSize,
      params: 0, // Will be updated after GGUF metadata read
      isDownloaded: true,
      downloadUrl: '',
      hfUrl: '',
      progress: 0,
      filename,
      fullPath: localFilePath,
      isLocal: true, // Kept for backward compatibility
      origin: ModelOrigin.LOCAL,
      engine: /\.litertlm$/i.test(filename) ? LITERT_ENGINE : undefined,
      defaultChatTemplate: {...defaultSettings.chatTemplate},
      chatTemplate: {...defaultSettings.chatTemplate},
      defaultStopWords: [...(defaultSettings?.completionParams?.stop || [])],
      stopWords: [...(defaultSettings?.completionParams?.stop || [])],
      defaultCompletionSettings: defaultSettings.completionParams,
      completionSettings: {...defaultSettings.completionParams},
    };

    runInAction(() => {
      this.models.push(model);
      this.refreshDownloadStatuses();
    });

    if (/\.litertlm$/i.test(filename)) {
      return;
    }

    // Get the MobX observable version — the plain `model` object was wrapped
    // in a proxy when pushed into the observable array. We must pass the proxy
    // so that mutations inside fetchAndPersistGGUFMetadata trigger reactivity.
    const observableModel = this.models.find(m => m.id === model.id);
    if (observableModel) {
      await this.fetchAndPersistGGUFMetadata(observableModel);
      // An imported model is only as multimodal as the file sitting beside it.
      await this.linkLocalProjectionModels(observableModel);
    }
  };

  /**
   * Register an imported MNN-LLM model folder (Plus engine). The folder is
   * already copied into app storage and validated; `configPath` is its
   * config.json.
   */
  addMnnModelDirectory = (
    configPath: string,
    name: string,
    size: number,
    repoId?: string,
  ) => {
    const defaultSettings = getLocalModelDefaultSettings();
    const model: Model = {
      id: uuidv4(),
      author: '',
      name,
      size,
      params: 0,
      isDownloaded: true,
      downloadUrl: '',
      hfUrl: repoId ? `https://huggingface.co/${repoId}` : '',
      repo: repoId,
      progress: 0,
      filename: `${name}/config.json`,
      fullPath: configPath,
      isLocal: true,
      origin: ModelOrigin.LOCAL,
      engine: MNN_ENGINE,
      defaultChatTemplate: {...defaultSettings.chatTemplate},
      chatTemplate: {...defaultSettings.chatTemplate},
      defaultStopWords: [...(defaultSettings?.completionParams?.stop || [])],
      stopWords: [...(defaultSettings?.completionParams?.stop || [])],
      defaultCompletionSettings: defaultSettings.completionParams,
      completionSettings: {...defaultSettings.completionParams},
    };
    runInAction(() => {
      // Re-importing the same folder replaces the old record.
      const existingIndex = this.models.findIndex(
        m =>
          (m.isLocal || m.origin === ModelOrigin.LOCAL) &&
          m.fullPath === configPath,
      );
      if (existingIndex !== -1) {
        this.models.splice(existingIndex, 1);
      }
      this.models.push(model);
      this.refreshDownloadStatuses();
    });
    return model;
  };

  /**
   * Register an imported MLX model folder (Plus engine, iOS). The folder is
   * already copied into app storage and validated; `configPath` is its
   * config.json.
   */
  addMlxModelDirectory = (
    configPath: string,
    name: string,
    size: number,
    repoId?: string,
  ) => {
    const defaultSettings = getLocalModelDefaultSettings();
    const model: Model = {
      id: uuidv4(),
      author: '',
      name,
      size,
      params: 0,
      isDownloaded: true,
      downloadUrl: '',
      hfUrl: repoId ? `https://huggingface.co/${repoId}` : '',
      repo: repoId,
      progress: 0,
      filename: `${name}/config.json`,
      fullPath: configPath,
      isLocal: true,
      origin: ModelOrigin.LOCAL,
      engine: MLX_ENGINE,
      defaultChatTemplate: {...defaultSettings.chatTemplate},
      chatTemplate: {...defaultSettings.chatTemplate},
      defaultStopWords: [...(defaultSettings?.completionParams?.stop || [])],
      stopWords: [...(defaultSettings?.completionParams?.stop || [])],
      defaultCompletionSettings: defaultSettings.completionParams,
      completionSettings: {...defaultSettings.completionParams},
    };
    runInAction(() => {
      // Re-importing the same folder replaces the old record.
      const existingIndex = this.models.findIndex(
        m =>
          (m.isLocal || m.origin === ModelOrigin.LOCAL) &&
          m.fullPath === configPath,
      );
      if (existingIndex !== -1) {
        this.models.splice(existingIndex, 1);
      }
      this.models.push(model);
      this.refreshDownloadStatuses();
    });
    return model;
  };

  /**
   * Register an imported LiteRT-LM model file (Plus engine). The `.litertlm`
   * file is already copied into app storage.
   */
  addLitertModel = (
    filePath: string,
    name: string,
    size: number,
    repoId?: string,
  ) => {
    const defaultSettings = getLocalModelDefaultSettings();
    const filename = filePath.split('/').filter(Boolean).pop() || name;
    const model: Model = {
      id: uuidv4(),
      author: '',
      name,
      size,
      params: 0,
      isDownloaded: true,
      downloadUrl: '',
      hfUrl: repoId ? `https://huggingface.co/${repoId}` : '',
      repo: repoId,
      progress: 0,
      filename,
      fullPath: filePath,
      isLocal: true,
      origin: ModelOrigin.LOCAL,
      engine: LITERT_ENGINE,
      defaultChatTemplate: {...defaultSettings.chatTemplate},
      chatTemplate: {...defaultSettings.chatTemplate},
      defaultStopWords: [...(defaultSettings?.completionParams?.stop || [])],
      stopWords: [...(defaultSettings?.completionParams?.stop || [])],
      defaultCompletionSettings: defaultSettings.completionParams,
      completionSettings: {...defaultSettings.completionParams},
    };
    runInAction(() => {
      const existingIndex = this.models.findIndex(
        m =>
          (m.isLocal || m.origin === ModelOrigin.LOCAL) &&
          m.fullPath === filePath,
      );
      if (existingIndex !== -1) {
        this.models.splice(existingIndex, 1);
      }
      this.models.push(model);
      this.refreshDownloadStatuses();
    });
    return model;
  };

  /**
   * Register any .litertlm bundle sitting in the local model folder that is not
   * yet present in the model list. Covers manually copied bundles and bundles
   * left behind by an interrupted import.
   */
  registerOrphanedLitertModels = async () => {
    const permanentDir = `${RNFS.DocumentDirectoryPath}/models/local`;
    let entries: Array<{name: string; path: string; size?: number}> = [];
    try {
      entries = await RNFS.readDir(permanentDir);
    } catch {
      return;
    }
    for (const entry of entries) {
      if (!entry.name.toLowerCase().endsWith('.litertlm')) {
        continue;
      }
      const filePath = entry.path;
      const alreadyRegistered = this.models.some(
        m =>
          (m.isLocal || m.origin === ModelOrigin.LOCAL) &&
          m.fullPath === filePath,
      );
      if (alreadyRegistered) {
        continue;
      }
      const size = typeof entry.size === 'number' ? entry.size : 0;
      const baseName = entry.name.replace(/\.litertlm$/i, '');
      const m = this.addLitertModel(filePath, baseName, size, undefined);
      runInAction(() => {
        m.isDownloaded = true;
        m.fullPath = filePath;
      });
    }
  };

  /**
   * Download a LiteRT-LM `.litertlm` bundle from Hugging Face and register it
   * as a model for the LiteRT-LM engine. Requires Uchqun Plus.
   */
  downloadLitertModelFromHF = async (
    repoId: string,
    fileName: string,
    onProgress?: (progress: number) => void,
  ): Promise<Model> => {
    if (!isPlusUnlocked()) {
      openPlus({});
      throw new Error('Plus required');
    }
    const permanentDir = `${RNFS.DocumentDirectoryPath}/models/local`;
    if (!(await RNFS.exists(permanentDir))) {
      await RNFS.mkdir(permanentDir);
    }
    const destPath = `${permanentDir}/${fileName}`;
    const existing = this.models.find(
      m =>
        m.engine === LITERT_ENGINE &&
        m.isDownloaded &&
        m.fullPath === destPath &&
        (!m.repo || m.repo === repoId),
    );
    if (existing && (await RNFS.exists(destPath))) {
      onProgress?.(100);
      return existing;
    }
    const url = urls.modelDownloadFile(repoId, fileName);
    const tempPath = `${destPath}.part`;
    const authToken = hfStore.shouldUseToken ? hfStore.hfToken : null;
    try {
      const download = RNFS.downloadFile({
        fromUrl: url,
        toFile: tempPath,
        headers: authToken ? {Authorization: `Bearer ${authToken}`} : {},
        progressDivider: 1,
        progress: res => {
          if (res.contentLength > 0) {
            onProgress?.(
              Math.min(100, (res.bytesWritten / res.contentLength) * 100),
            );
          }
        },
      });
      const result = await download.promise;
      if (result.statusCode !== 200 && result.statusCode !== 206) {
        throw new Error(`Download failed (HTTP ${result.statusCode})`);
      }
      if (await RNFS.exists(destPath)) {
        await RNFS.unlink(destPath);
      }
      await RNFS.moveFile(tempPath, destPath);
    } catch (error) {
      try {
        if (await RNFS.exists(tempPath)) {
          await RNFS.unlink(tempPath);
        }
      } catch {
        // best-effort cleanup
      }
      throw error;
    }
    const info = await validateLitertModelFile(destPath);
    const baseName = fileName.replace(/\.litertlm$/i, '');
    const model = this.addLitertModel(
      info.filePath,
      baseName,
      info.size,
      repoId,
    );
    // Thinking bundles declare a thought channel, so mark them as reasoning
    // models up front. Other bundles stay 'unknown' until the engine runs.
    if (/thinking/i.test(baseName)) {
      runInAction(() => {
        model.reasoning = {
          isReasoning: 'yes',
          source: 'detected',
          supportsEffort: false,
          effortValues: [],
          effortSource: 'none',
        };
        model.supportsThinking = true;
      });
    }
    return model;
  };

  /**
   * Download every file of a HuggingFace repository that belongs to an MNN or
   * MLX model, store them in a local folder and register the folder as a model
   * for the given engine. Requires Uchqun Plus.
   */
  downloadEngineModelFromHF = async (
    repoId: string,
    engine: 'mnn' | 'mlx',
    onProgress?: (progress: number) => void,
  ): Promise<void> => {
    if (!isPlusUnlocked()) {
      openPlus({});
      throw new Error('Plus required');
    }
    // Prevent downloading the same repository twice.
    const already = this.models.find(
      m => m.engine === engine && m.repo === repoId && m.isDownloaded,
    );
    if (already) {
      throw new Error('This model is already downloaded.');
    }
    const authToken = hfStore.shouldUseToken ? hfStore.hfToken : null;
    const files = await fetchModelFilesDetails(repoId, authToken);
    // Download the whole repository folder (all files) so MNN/MLX has every
    // file its config.json references. Skipping any referenced file can crash
    // the native engine when loading.
    const relevant = files.filter(file => {
      if (file.type !== 'file') {
        return false;
      }
      const lower = (file.path || '').toLowerCase();
      // Skip git metadata; everything else (including tokenizer/vocab/config)
      // is needed by the engine.
      if (lower.endsWith('.gitattributes') || lower.endsWith('.gitignore')) {
        return false;
      }
      return true;
    });
    if (relevant.length === 0) {
      throw new Error('No model files found in repository');
    }
    const baseName = (repoId.split('/').pop() || 'model')
      .replace(/[^A-Za-z0-9._ -]/g, '_')
      .slice(0, 48);
    const folderName = baseName || `model_${Date.now()}`;
    const permanentDir = `${RNFS.DocumentDirectoryPath}/models/local`;
    if (!(await RNFS.exists(permanentDir))) {
      await RNFS.mkdir(permanentDir);
    }
    let destPath = `${permanentDir}/${folderName}`;
    let counter = 1;
    while (await RNFS.exists(destPath)) {
      destPath = `${permanentDir}/${folderName}_${counter}`;
      counter += 1;
    }
    await RNFS.mkdir(destPath);
    const totalSize = relevant.reduce((sum, file) => sum + (file.size || 0), 0);
    const fileProgress: Record<string, number> = {};
    try {
      for (const file of relevant) {
        const url = urls.modelDownloadFile(repoId, file.path);
        const dest = `${destPath}/${file.path}`;
        const dir = dest.substring(0, dest.lastIndexOf('/'));
        if (dir !== destPath) {
          // Create nested parent directories recursively (HF repos may nest files).
          const relative = dir.substring(destPath.length + 1);
          if (relative) {
            const parts = relative.split('/');
            let current = destPath;
            for (const part of parts) {
              current = `${current}/${part}`;
              if (!(await RNFS.exists(current))) {
                await RNFS.mkdir(current);
              }
            }
          }
        }
        const download = RNFS.downloadFile({
          fromUrl: url,
          toFile: dest,
          headers: authToken ? {Authorization: `Bearer ${authToken}`} : {},
          progressDivider: 1,
          progress: res => {
            fileProgress[file.path] = res.bytesWritten;
            const downloaded = Object.values(fileProgress).reduce(
              (sum, value) => sum + value,
              0,
            );
            if (totalSize > 0) {
              onProgress?.(Math.min(100, (downloaded / totalSize) * 100));
            }
          },
        });
        await download.promise;
        fileProgress[file.path] = file.size || 0;
      }
    } catch (error) {
      // Clean up partial folder so a retry can start fresh.
      try {
        await RNFS.unlink(destPath);
      } catch {
        // best-effort
      }
      throw error;
    }
    const configPath = `${destPath}/config.json`;
    if (engine === 'mnn') {
      this.addMnnModelDirectory(configPath, folderName, totalSize, repoId);
    } else {
      this.addMlxModelDirectory(configPath, folderName, totalSize, repoId);
    }
  };

  updateModelChatTemplate = (
    modelId: string,
    newConfig: ChatTemplateConfig,
  ) => {
    const model = this.models.find(m => m.id === modelId);
    if (model) {
      runInAction(() => {
        model.chatTemplate = newConfig;
      });
    }
  };

  updateModelStopWords = (
    modelId: string,
    newStopWords: CompletionParams['stop'],
  ) => {
    const model = this.models.find(m => m.id === modelId);
    if (model) {
      runInAction(() => {
        model.stopWords = newStopWords;
      });
    }
  };

  updateModelName = (modelId: string, newName: string) => {
    const model = this.models.find(m => m.id === modelId);
    if (model) {
      runInAction(() => {
        model.name = newName;
      });
    }
  };

  resetModels = async () => {
    const localModels = this.models.filter(
      model => model.isLocal || model.origin === ModelOrigin.LOCAL,
    );
    localModels.forEach(model => {
      const defaultSettings = getLocalModelDefaultSettings();
      // We change the default settings as well, in case the app introduces new settings.
      model.defaultChatTemplate = {...defaultSettings.chatTemplate};
      model.defaultStopWords = [
        ...(defaultSettings?.completionParams?.stop || []),
      ];
      model.chatTemplate = {...defaultSettings.chatTemplate};
      model.stopWords = [...(defaultSettings?.completionParams?.stop || [])];

      // Clear GGUF metadata to force re-fetch with correct number types
      model.ggufMetadata = undefined;
    });

    const hfModels = this.models.filter(
      model => model.origin === ModelOrigin.HF,
    );
    hfModels.forEach(model => {
      const defaultSettings = getHFDefaultSettings(
        model.hfModel as HuggingFaceModel,
      );
      // We change the default settings as well, in case the app introduces new settings.
      model.defaultChatTemplate = {...defaultSettings.chatTemplate};
      model.defaultStopWords = [
        ...(defaultSettings?.completionParams?.stop || []),
      ];
      model.chatTemplate = {...defaultSettings.chatTemplate};
      model.stopWords = [...(defaultSettings?.completionParams?.stop || [])];

      // Clear GGUF metadata to force re-fetch with correct number types
      model.ggufMetadata = undefined;
    });

    // Re-resolve the device-appropriate presets so reset repopulates the
    // default rule list synchronously, mirroring initializeStore (rather than
    // leaving it empty until the next launch re-migrates).
    const presets = await this.resolvePresets();

    runInAction(() => {
      // Seed with the kept local/HF models so the preset reconcile dedups
      // against them (a downloaded HF model matching a rule preset is not
      // duplicated).
      this.models = [...localModels, ...hfModels];
      this.version = 0;
      this.mergeModelLists(presets);

      // mergeModelLists appends defaultStopWords onto existing stopWords to
      // preserve user customizations; on the just-reset kept models that
      // duplicates the seeded defaults. Dedup the affected models (distinct
      // entries are preserved).
      [...localModels, ...hfModels].forEach(model => {
        model.stopWords = [...new Set(model.stopWords)];
      });
    });

    // Re-fetch GGUF metadata with correct number types
    this.loadMissingGGUFMetadata();
  };

  resetModelChatTemplate = (modelId: string) => {
    const model = this.models.find(m => m.id === modelId);
    if (model) {
      runInAction(() => {
        model.chatTemplate = {...model.defaultChatTemplate};
      });
    }
  };

  resetModelStopWords = (modelId: string) => {
    const model = this.models.find(m => m.id === modelId);
    if (model) {
      runInAction(() => {
        model.stopWords = [...(model.defaultStopWords || [])];
      });
    }
  };

  resetModelName = (modelId: string) => {
    const model = this.models.find(m => m.id === modelId);
    if (model) {
      runInAction(() => {
        model.name = getOriginalModelName(model);
      });
    }
  };

  private async initializeGpuSettings() {
    const gpuCapabilities = await checkGpuSupport();

    // If GPU is not supported but currently enabled, disable it
    if (
      !gpuCapabilities.isSupported &&
      this.contextInitParams.no_gpu_devices === false
    ) {
      runInAction(() => {
        this.contextInitParams = {
          ...this.contextInitParams,
          no_gpu_devices: true,
          n_gpu_layers: 0,
        };
      });
    }
    // If GPU is supported, the persisted value will be used
  }

  setNoGpuDevices = (no_gpu_devices: boolean) => {
    runInAction(() => {
      this.contextInitParams = {
        ...this.contextInitParams,
        no_gpu_devices,
      };
    });
  };

  // New v2.0 setters
  setDevices = (devices: string[] | undefined) => {
    runInAction(() => {
      this.contextInitParams = {
        ...this.contextInitParams,
        devices,
      };
    });
  };

  setFlashAttnType = (flash_attn_type: 'auto' | 'on' | 'off') => {
    runInAction(() => {
      this.contextInitParams = {
        ...this.contextInitParams,
        flash_attn_type,
        // Reset cache types to F16 if flash attention is disabled
        ...(flash_attn_type !== 'off'
          ? {}
          : {
              cache_type_k: CacheType.F16,
              cache_type_v: CacheType.F16,
            }),
      };
    });
  };

  setKvUnified = (kv_unified: boolean) => {
    runInAction(() => {
      this.contextInitParams = {
        ...this.contextInitParams,
        kv_unified,
      };
    });
  };

  setNParallel = (n_parallel: number) => {
    runInAction(() => {
      this.contextInitParams = {
        ...this.contextInitParams,
        n_parallel,
      };
    });
  };

  updateUseAutoRelease = (useAutoRelease: boolean) => {
    runInAction(() => {
      this.useAutoRelease = useAutoRelease;
    });
  };

  /**
   * Updates stop tokens for a model based on its context and chat template
   * @param ctx - The LlamaContext instance
   * @param model - App model to update stop tokens for
   */
  private async updateModelStopTokens(ctx: LlamaContext, model: Model) {
    const storeModel = this.models.find(m => m.id === model.id);
    if (!storeModel) {
      return;
    }

    const stopTokens: string[] = [];

    try {
      // Get EOS token from model metadata
      const eos_token_id = Number(
        (ctx.model as any)?.metadata?.['tokenizer.ggml.eos_token_id'],
      );

      if (!isNaN(eos_token_id)) {
        const detokenized = await ctx.detokenize([eos_token_id]);
        if (detokenized) {
          stopTokens.push(detokenized);
        }
      }

      // Add relevant stop tokens from chat templates
      // First check model's custom chat template.
      const template = storeModel.chatTemplate?.chatTemplate;
      console.log('template: ', template);
      if (template) {
        const templateStops = stops.filter(stop => template.includes(stop));
        stopTokens.push(...templateStops);
      }

      // Then check context's chat template
      const ctxtTemplate = (ctx.model as any)?.metadata?.[
        'tokenizer.chat_template'
      ];
      if (ctxtTemplate) {
        const contextStops = stops.filter(stop => ctxtTemplate.includes(stop));
        stopTokens.push(...contextStops);
      }

      console.log('stopTokens: ', stopTokens);
      // Only update if we found stop tokens
      if (stopTokens.length > 0) {
        runInAction(() => {
          // Helper function to check and update stop tokens
          const updateStopTokens = (words: CompletionParams['stop']) => {
            const uniqueStops = Array.from(
              new Set([...(words || []), ...stopTokens]),
            ).filter(Boolean); // Remove any null/undefined/empty values
            return uniqueStops;
          };

          // Update both default and current completion settings
          storeModel.defaultStopWords = updateStopTokens(
            storeModel.defaultStopWords,
          );
          storeModel.stopWords = updateStopTokens(storeModel.stopWords);
        });
      }
    } catch (error) {
      console.error('Error updating model stop tokens:', error);
      // Continue execution - stop token update is not critical
    }
  }

  /**
   * Update model thinking capabilities based on the loaded context
   */
  private async updateModelThinkingCapabilities(
    ctx: LlamaContext,
    model: Model,
  ) {
    try {
      const storeModel = this.models.find(m => m.id === model.id);
      if (!storeModel) {
        return;
      }

      // Detection is the 'detected' writer; it must not override a user
      // declaration or a learned flip (precedence: user > learned > detected).
      if (
        storeModel.reasoning?.source === 'user' ||
        storeModel.reasoning?.source === 'learned'
      ) {
        return;
      }

      const result = await detectThinkingCapability(ctx);

      runInAction(() => {
        // Keep the deprecated boolean + tags in sync for back-compat readers.
        storeModel.supportsThinking = result.supported;
        if (result.thinkingStartTag) {
          storeModel.thinkingStartTag = result.thinkingStartTag;
        }
        if (result.thinkingEndTag) {
          storeModel.thinkingEndTag = result.thinkingEndTag;
        }
        storeModel.reasoning = {
          isReasoning: result.supported ? 'yes' : 'no',
          source: 'detected',
          supportsEffort: false,
          effortValues: [],
          effortSource: 'none',
        };
      });
    } catch (error) {
      console.error('Error updating model thinking capabilities:', error);
      // Continue execution - thinking capability detection is not critical
    }
  }

  /**
   * Learn-from-stream entry point. The first time a model actually emits
   * reasoning, flip axis-1 to learned 'yes'. Routes remote ids to ServerStore
   * (one direction). Idempotent and monotonic; never overrides a user
   * declaration (handled by the per-store writers).
   */
  recordReasoningObserved = (modelId: string): void => {
    const localModel = this.models.find(m => m.id === modelId);
    if (!localModel) {
      // Not a persisted local model → remote; delegate to ServerStore.
      serverStore.recordRemoteReasoningObserved(modelId);
      return;
    }
    const existing = localModel.reasoning;
    if (existing?.source === 'user' || existing?.isReasoning === 'yes') {
      return;
    }
    runInAction(() => {
      localModel.reasoning = {
        isReasoning: 'yes',
        source: 'learned',
        supportsEffort: existing?.supportsEffort ?? false,
        effortValues: existing?.effortValues ?? [],
        effortSource: existing?.effortSource ?? 'none',
      };
      localModel.supportsThinking = true;
    });
  };

  /**
   * Manual model-card override. Top of precedence; routes remote ids to
   * ServerStore, local to the persisted Model.
   */
  setReasoningOverride = (modelId: string, cap: ReasoningCapability): void => {
    const localModel = this.models.find(m => m.id === modelId);
    if (!localModel) {
      serverStore.setRemoteReasoningOverride(modelId, cap);
      return;
    }
    runInAction(() => {
      localModel.reasoning = cap;
      localModel.supportsThinking = cap.isReasoning === 'yes';
    });
  };

  /**
   * Returns available (i.e. downloaded models) models with projection models filtered out,
   * plus remote models from configured servers.
   */
  get availableModels(): Model[] {
    const localAvailable = filterProjectionModels(
      this.models.filter(
        model =>
          // Include models that are either local or downloaded
          model.isLocal ||
          model.origin === ModelOrigin.LOCAL ||
          model.isDownloaded,
      ),
    );
    return [...localAvailable, ...this.remoteModels];
  }

  setInferencing(value: boolean) {
    this.inferencing = value;
  }

  setIsStreaming(value: boolean) {
    this.isStreaming = value;
  }

  /**
   * Waits for every earlier generation to end and for any context operation
   * queued by then (a model switch) to finish, then grants a lease on the
   * current engine; null when no model is ready.
   *
   * `holder` says what the right is being taken for, which is what makes a
   * spoken reply and a turn collide in one queue instead of one throwing
   * `Context is busy` on top of the other.
   */
  acquireGeneration = (
    holder: GenerationHolder = 'completion',
  ): Promise<GenerationLease | null> =>
    this.generationSlot.acquire(
      () => this.contextOperationMutex,
      this.grantableEngine,
      holder,
    );

  tryAcquireGeneration = (): GenerationLease | null =>
    this.generationSlot.tryAcquire(this.grantableEngine);

  abortActiveGeneration = (): void => {
    vtrace('abortActive', {by: 'abortActiveGeneration'});
    this.generationSlot.abortActive();
  };

  get isGenerationBusy(): boolean {
    return this.generationSlot.isBusy;
  }

  /** Whose right is in hand now — the claim's owner, or null when it is free. */
  get generationHolder(): GenerationHolder | null {
    return this.generationSlot.holder;
  }

  /** How long the current holder has had the context, in ms. */
  get generationHeldMs(): number {
    return this.generationSlot.holderMs;
  }

  /**
   * Frees the context for a turn that is about to queue behind an utterance.
   *
   * The llama.cpp context hands out one claim, and the bridge answers a second
   * taker with `Context is busy` rather than a wait, so a spoken reply has to
   * hold the same lease a completion takes — and a lease held by a voice
   * nobody is listening to any more should end, not be waited out. The bound
   * is the listener's patience, not the model's: past it the utterance is cut
   * at its next frame and this turn goes first.
   */
  yieldSpeechClaim = async (waitMs: number): Promise<YieldOutcome> => {
    if (this.generationHolder !== 'speech') {
      return 'no-speech';
    }
    // Written before the wait, so the line is there even when the wait is
    // what a turn's whole pause turns out to have been.
    const heldMs = this.generationHeldMs;
    const outcome = await this.generationSlot.yieldSpeech(waitMs);
    logPerf('claim.yield', {outcome, heldMs, waitMs});
    return outcome;
  };

  private grantableEngine = (): CompletionEngine | null =>
    this.isReleasingContext ? null : (this.engine ?? null);

  /**
   * Get compatible projection models for a given LLM
   * @param modelId The ID of the LLM model
   * @returns Array of compatible projection models
   */
  getCompatibleProjectionModels = (modelId: string): Model[] => {
    const model = this.models.find(m => m.id === modelId);
    if (!model || !model.supportsMultimodal) {
      return [];
    }

    // If the model has explicitly defined compatible projection models, use those
    if (
      model.compatibleProjectionModels &&
      model.compatibleProjectionModels.length > 0
    ) {
      return this.models.filter(
        m =>
          m.modelType === ModelType.PROJECTION &&
          model.compatibleProjectionModels?.includes(m.id),
      );
    }

    // Otherwise, try to find projection models from the same repository
    const modelIdParts = model.id.split('/');
    if (modelIdParts.length >= 2) {
      const author = modelIdParts[0];
      const repo = modelIdParts[1];

      return this.models.filter(
        m =>
          m.modelType === ModelType.PROJECTION &&
          m.id.startsWith(`${author}/${repo}/`),
      );
    }

    return [];
  };

  /**
   * Set default projection model for an LLM
   * @param modelId The ID of the LLM model
   * @param projectionModelId The ID of the projection model to set as default
   */
  setDefaultProjectionModel = (modelId: string, projectionModelId: string) => {
    const model = this.models.find(m => m.id === modelId);
    if (model && model.supportsMultimodal) {
      runInAction(() => {
        model.defaultProjectionModel = projectionModelId;
      });
    }
  };

  /**
   * Get the default projection model for an LLM
   * @param modelId The ID of the LLM model
   * @returns The default projection model, or undefined if none is set
   */
  getDefaultProjectionModel = (modelId: string): Model | undefined => {
    const model = this.models.find(m => m.id === modelId);
    if (!model || !model.supportsMultimodal || !model.defaultProjectionModel) {
      return undefined;
    }

    return this.models.find(m => m.id === model.defaultProjectionModel);
  };

  /**
   * Get all LLM models that use a specific projection model as their default
   * @param projectionModelId The ID of the projection model
   * @returns Array of LLM models that use this projection model as default
   */
  getLLMsUsingProjectionModel = (projectionModelId: string): Model[] => {
    return this.models.filter(
      m =>
        m.supportsMultimodal &&
        m.defaultProjectionModel === projectionModelId &&
        m.modelType !== ModelType.PROJECTION,
    );
  };

  /**
   * Get all downloaded LLM models that use a specific projection model as their default
   * @param projectionModelId The ID of the projection model
   * @returns Array of downloaded LLM models that use this projection model as default
   */
  getDownloadedLLMsUsingProjectionModel = (
    projectionModelId: string,
  ): Model[] => {
    return this.getLLMsUsingProjectionModel(projectionModelId).filter(
      m => m.isDownloaded,
    );
  };

  /**
   * Check if a vision model has its required projection model downloaded
   * @param model The vision model to check
   * @returns true if the model doesn't need a projection model or if it has one downloaded
   */
  hasRequiredProjectionModel = (model: Model): boolean => {
    const status = this.getProjectionModelStatus(model);
    return status.isAvailable;
  };

  /**
   * Get detailed status of a vision model's projection model
   * @param model The vision model to check
   * @returns Object with availability status and detailed state information
   */
  getProjectionModelStatus = (
    model: Model,
  ): {
    isAvailable: boolean;
    state: 'not_needed' | 'downloaded' | 'downloading' | 'missing';
    projectionModel?: Model;
  } => {
    // Non-multimodal models don't need projection models
    if (!model.supportsMultimodal || !model.defaultProjectionModel) {
      return {
        isAvailable: true,
        state: 'not_needed',
      };
    }

    // Find the projection model
    const projectionModel = this.models.find(
      m => m.id === model.defaultProjectionModel,
    );

    if (!projectionModel) {
      return {
        isAvailable: false,
        state: 'missing',
      };
    }

    // Check if projection model is downloaded
    if (projectionModel.isDownloaded) {
      return {
        isAvailable: true,
        state: 'downloaded',
        projectionModel,
      };
    }

    // Check if projection model is currently downloading
    if (downloadManager.isDownloading(projectionModel.id)) {
      return {
        isAvailable: true, // Consider it available during download
        state: 'downloading',
        projectionModel,
      };
    }

    // Projection model exists but is not downloaded and not downloading
    return {
      isAvailable: false,
      state: 'missing',
      projectionModel,
    };
  };

  /**
   * Check if a projection model can be safely deleted
   * @param projectionModelId The ID of the projection model to check
   * @returns Object with canDelete flag and reason if deletion is blocked
   */
  canDeleteProjectionModel = (
    projectionModelId: string,
  ): {canDelete: boolean; reason?: string; dependentModels?: Model[]} => {
    const projectionModel = this.models.find(m => m.id === projectionModelId);

    if (
      !projectionModel ||
      projectionModel.modelType !== ModelType.PROJECTION
    ) {
      return {
        canDelete: false,
        reason: 'Model not found or not a projection model',
      };
    }

    // Check if it's currently active - but also verify that we actually have a context
    // This prevents false positives when the context has been released but state hasn't updated
    if (this.activeProjectionModelId === projectionModelId) {
      // Double-check: if we don't have an active context, the projection model isn't really active
      if (!this.context) {
        console.log(
          'Projection model marked as active but no context exists, allowing deletion:',
          projectionModelId,
        );
      } else {
        return {
          canDelete: false,
          reason: 'Projection model is currently active',
        };
      }
    }

    // Get dependent models for warning purposes
    const dependentModels =
      this.getDownloadedLLMsUsingProjectionModel(projectionModelId);

    if (dependentModels.length > 0) {
      console.log(
        'Projection model is used by downloaded LLM models:',
        dependentModels.map(m => m.id),
      );

      // Return true to allow manual deletion with warning
      // Automatic cleanup will check dependencies separately
      return {
        canDelete: true,
        reason: 'Projection model is used by downloaded LLM models',
        dependentModels,
      };
    }

    return {canDelete: true, dependentModels};
  };

  /**
   * Automatically cleanup orphaned projection models
   * @param projectionModelId The ID of the projection model to check for cleanup
   */
  cleanupOrphanedProjectionModel = async (projectionModelId: string) => {
    const projectionModel = this.models.find(m => m.id === projectionModelId);

    if (
      !projectionModel ||
      projectionModel.modelType !== ModelType.PROJECTION
    ) {
      return; // Not a projection model, nothing to cleanup
    }

    if (!projectionModel.isDownloaded) {
      return; // Not downloaded, nothing to cleanup
    }

    // For automatic cleanup, check if there are any dependent models
    const dependentModels =
      this.getDownloadedLLMsUsingProjectionModel(projectionModelId);

    if (dependentModels.length > 0) {
      console.log(
        'Skipping auto-cleanup of projection model - still used by downloaded LLMs:',
        dependentModels.map(m => m.id),
      );
      return;
    }

    console.log(
      'Auto-cleaning up orphaned projection model:',
      projectionModelId,
    );
    try {
      await this.deleteModel(projectionModel);
    } catch (error) {
      console.error('Failed to auto-cleanup orphaned projection model:', error);
    }
  };

  /**
   * Automatically cleanup multiple orphaned projection models
   * @param projectionModelIds Array of projection model IDs to check for cleanup
   */
  cleanupOrphanedProjectionModels = async (projectionModelIds: string[]) => {
    console.log('Checking for orphaned projection models:', projectionModelIds);

    // Process each projection model for potential cleanup
    for (const projectionModelId of projectionModelIds) {
      await this.cleanupOrphanedProjectionModel(projectionModelId);
    }
  };

  /**
   * Set vision preference for a model
   * @param modelId The ID of the model
   * @param enabled Whether vision capabilities should be enabled
   */
  setModelVisionEnabled = async (modelId: string, enabled: boolean) => {
    const model = this.models.find(m => m.id === modelId);
    if (!model || !model.supportsMultimodal) {
      return;
    }

    // Store the previous vision state to detect changes
    const previousVisionEnabled = this.getModelVisionPreference(model);

    runInAction(() => {
      model.visionEnabled = enabled;
    });

    // Check if this model is currently active and if vision state actually changed
    const isActiveModel = this.activeModelId === modelId;
    const visionStateChanged = previousVisionEnabled !== enabled;

    if (isActiveModel && visionStateChanged && this.context) {
      console.log(
        `Vision ${
          enabled ? 'enabled' : 'disabled'
        } for active model, reloading context`,
        {
          modelId,
          previousState: previousVisionEnabled,
          newState: enabled,
          isMultimodalActive: this.isMultimodalActive,
        },
      );

      try {
        // Reload the context with the new vision setting
        await this.initContext(model);
      } catch (error) {
        console.error(
          'Failed to reload context after vision state change:',
          error,
        );

        // Revert the vision setting if context reload failed
        runInAction(() => {
          model.visionEnabled = previousVisionEnabled;
        });

        // Re-throw the error so the UI can handle it appropriately
        throw error;
      }
    }
  };

  /**
   * Get vision preference for a model
   * @param model The model to check
   * @returns true if vision should be enabled (defaults to true for backward compatibility)
   */
  getModelVisionPreference = (model: Model): boolean => {
    // For non-multimodal models, always return false
    if (!model.supportsMultimodal) {
      return false;
    }

    // Default to true for backward compatibility if not explicitly set
    return model.visionEnabled !== false;
  };

  /**
   * Starts a completion with one or more images
   * @param params - Completion parameters including image paths
   * @returns Promise<void>
   */
  startImageCompletion = async (params: {
    prompt: string;
    image_path?: string; // For backward compatibility
    image_paths?: string[]; // New parameter for multiple images
    systemMessage?: string;
    onToken?: (token: string) => void;
    onComplete?: (text: string) => void;
    onError?: (error: Error) => void;
  }): Promise<void> => {
    if (!this.context) {
      throw new Error('No model context available');
    }

    // Check if multimodal is enabled
    if (!this.isMultimodalActive) {
      // The projector can still land on the running context — the model may
      // have been loaded before its pairing was known.
      await this.ensureMultimodalActive();
    }
    if (!this.isMultimodalActive) {
      throw new Error(
        'Multimodal is not enabled for this model: no projection model (mmproj) is loaded with it',
      );
    }

    const lease = this.tryAcquireGeneration();
    if (!lease) {
      return;
    }
    const context = this.context;
    const onAbort = () => stopQuietly(() => context.stopCompletion());

    runInAction(() => {
      this.inferencing = true;
      this.isStreaming = false;
    });

    try {
      // Handle both single image_path and multiple image_paths
      let imagePaths: string[] = [];

      if (params.image_paths && params.image_paths.length > 0) {
        // Use the provided image_paths array
        imagePaths = [...params.image_paths];
      } else if (params.image_path) {
        // Backward compatibility: convert single image_path to array
        imagePaths = [params.image_path];
      }

      if (imagePaths.length === 0) {
        throw new Error('No images provided for multimodal completion');
      }

      // Process all image paths to handle file:// prefix
      const processedImagePaths = imagePaths.map(path =>
        path.startsWith('file://')
          ? Platform.OS === 'ios'
            ? path.substring(7) // iOS: remove 'file://'
            : path // Android: keep as is
          : path,
      );

      // A camera frame is an input modality too, so an omni model answers one
      // in a speech mode a plain text completion has no pipeline for. Same
      // guard the chat turn applies, same reason; a text-only model resolves
      // none of the tokens and keeps the parameters it always had.
      const omniGuard = await omniModeGuardFor(context);

      // Create a system message if provided
      const systemParts = params.systemMessage?.trim()
        ? [params.systemMessage]
        : [];
      const systemMessage =
        !!omniGuard || systemParts.length > 0
          ? {
              role: 'system',
              content: [
                ...systemParts,
                ...(omniGuard ? [TEXT_MODE_INSTRUCTION] : []),
              ].join('\n\n'),
            }
          : undefined;

      // Create a user message with text and all images
      const userMessage = {
        role: 'user',
        content: [
          {
            type: 'text',
            text: params.prompt,
          },
          // Add all images to the content array
          ...processedImagePaths.map(path => ({
            type: 'image_url',
            image_url: {url: path},
          })),
        ],
      };

      // Start the completion
      runInAction(() => {
        this.isStreaming = true;
      });

      const completionParams =
        await chatSessionRepository.getGlobalCompletionSettings();
      if (lease.signal.aborted) {
        return;
      }
      const stopWords = toJS(modelStore.activeModel?.stopWords);

      // Create completion params with app-specific properties
      const messages = systemMessage
        ? [systemMessage, userMessage]
        : [userMessage];
      const completionParamsWithAppProps = {
        ...completionParams,
        messages: messages,
        // Stops as well as banned logits: a mode token that arrives from a stale
        // cache ends the turn there instead of running it to the context limit.
        stop: omniGuard
          ? [...(stopWords ?? []), ...omniGuard.stopWords]
          : stopWords,
        ...(omniGuard ? {logit_bias: omniGuard.logitBias} : {}),
      } as CompletionParams;

      // Strip app-specific properties before passing to llama.rn
      const cleanCompletionParams = toApiCompletionParams(
        completionParamsWithAppProps,
      );

      const completionPromise = context.completion(
        cleanCompletionParams,
        data => {
          if (data.token) {
            params.onToken?.(data.token);
          }
        },
      );
      lease.signal.addEventListener('abort', onAbort, {once: true});
      const result = await completionPromise;

      params.onComplete?.(result.text);
    } catch (error) {
      console.error('Error in multi-image completion:', error);
      params.onError?.(
        error instanceof Error ? error : new Error(String(error)),
      );
    } finally {
      lease.signal.removeEventListener('abort', onAbort);
      runInAction(() => {
        this.inferencing = false;
        this.isStreaming = false;
      });
      lease.end();
    }
  };

  /**
   * Fetches and updates model file details from HuggingFace.
   * This is used when we need to get the lfs.oid for integrity checks.
   * @param model - The model to update
   * @returns Promise<void>
   */
  async fetchAndUpdateModelFileDetails(model: Model): Promise<void> {
    if (!model.hfModel?.id) {
      return;
    }

    try {
      const fileDetails = await fetchModelFilesDetails(model.hfModel.id);
      const matchingFile = fileDetails.find(
        file => file.path === model.hfModelFile?.rfilename,
      );

      if (matchingFile && matchingFile.lfs) {
        runInAction(() => {
          if (model.hfModelFile) {
            model.hfModelFile.lfs = matchingFile.lfs;
          }
        });
      }
    } catch (error) {
      console.error('Failed to fetch model file details:', error);
    }
  }

  // Expensive operation.
  // It will be calculating hash if hash is not set, unless force is true.
  updateModelHash = async (modelId: string, force: boolean = false) => {
    const model = this.models.find(m => m.id === modelId);

    // We only update hash if the model is downloaded and not currently being downloaded.
    if (model?.isDownloaded && !downloadManager.isDownloading(modelId)) {
      // If not forced, we only update hash if it's not already set.
      if (model.hash && !force) {
        return;
      }
      const filePath = await this.getModelFullPath(model);
      const hash = await getSHA256Hash(filePath);
      runInAction(() => {
        model.hash = hash;
      });
    }
  };

  isModelAvailable = (modelId?: string): boolean => {
    if (!modelId) {
      return false;
    }
    return this.availableModels.some(m => m.id === modelId);
  };

  // /**
  //  * Gets localized strings based on the current language from uiStore
  //  */
  // getL10n() {
  //   const language = uiStore.language;
  //   // Import the l10n object from locales
  //   const {l10n} = require('../locales');
  //   // Return the localized strings for the current language
  //   return l10n[language];
  // }

  clearDownloadError = () => {
    this.downloadError = null;
  };

  clearModelLoadError = () => {
    this.modelLoadError = null;
  };

  retryDownload = () => {
    const modelId = this.downloadError?.metadata?.modelId;
    this.clearDownloadError();

    if (modelId) {
      // Find the model and retry download
      const model = this.models.find(m => m.id === modelId);
      if (model) {
        this.checkSpaceAndDownload(model.id);
      }
    }
  };
}

export const modelStore = new ModelStore();
