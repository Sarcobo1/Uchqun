import {Model, GGUFMetadata, ContextInitParams, CacheType} from './types';
import type {Tier} from '../services/deviceRules/types';

// Guards against corrupted metadata persisted by older app versions.
function isValidGGUFMetadata(metadata: GGUFMetadata): boolean {
  const requiredFields = [
    metadata.n_layers,
    metadata.n_embd,
    metadata.n_head,
    metadata.n_head_kv,
    metadata.n_vocab,
    metadata.n_embd_head_k,
    metadata.n_embd_head_v,
  ];

  return requiredFields.every(
    value => typeof value === 'number' && !isNaN(value) && value > 0,
  );
}

// Sizes mirror llama.cpp's cache types.
export function getKVCacheTypeBytes(cacheType: string): number {
  const typeMap: Record<string, number> = {
    f32: 4.0,
    f16: 2.0,
    bf16: 2.0,
    q8_0: 1.0625, // 34/32
    q4_0: 0.5625, // 18/32
    q4_1: 0.625, // 20/32
    q5_0: 0.6875, // 22/32
    q5_1: 0.75, // 24/32
  };
  return typeMap[cacheType.toLowerCase()] || 2.0; // Default to f16
}

function calculateKVCacheMemory(
  metadata: GGUFMetadata,
  contextSettings: ContextInitParams,
): number {
  // Defensive: Convert to numbers in case metadata was persisted as strings
  const n_layers = Number(metadata.n_layers);
  const n_embd_head_k = Number(metadata.n_embd_head_k);
  const n_embd_head_v = Number(metadata.n_embd_head_v);
  const n_head_kv = Number(metadata.n_head_kv);
  const sliding_window = metadata.sliding_window
    ? Number(metadata.sliding_window)
    : undefined;

  const {n_ctx, cache_type_k, cache_type_v} = contextSettings;
  const arch = (metadata.architecture || '').toLowerCase();

  // Calculate key and value cache separately (may have different quantization)
  const bytesPerK = getKVCacheTypeBytes(cache_type_k || 'f16');
  const bytesPerV = getKVCacheTypeBytes(cache_type_v || 'f16');
  const bytesPerToken = n_embd_head_k * bytesPerK + n_embd_head_v * bytesPerV;

  // LFM3 tri-hybrid architecture:
  // Total 24 layers: 13 short convolutions (0 KV cache), 5 SWA layers (window ~256), 6 global attention layers.
  if (arch.includes('lfm3')) {
    const swaWindow = sliding_window || 256;
    const globalLayers = 6;
    const swaLayers = 5;
    const effectiveSwaCtx = Math.min(n_ctx, swaWindow);

    const totalTokenLayers = globalLayers * n_ctx + swaLayers * effectiveSwaCtx;
    return totalTokenLayers * n_head_kv * bytesPerToken;
  }

  // For pure SWA (Sliding Window Attention) models like Gemma
  const effectiveCtx = sliding_window ? Math.min(n_ctx, sliding_window) : n_ctx;

  const keyCacheSize =
    n_layers * effectiveCtx * n_embd_head_k * n_head_kv * bytesPerK;
  const valueCacheSize =
    n_layers * effectiveCtx * n_embd_head_v * n_head_kv * bytesPerV;

  return keyCacheSize + valueCacheSize;
}

function calculateComputeBuffer(
  metadata: GGUFMetadata,
  contextSettings: ContextInitParams,
): number {
  // Defensive: Convert to numbers in case metadata was persisted as strings
  const n_vocab = Number(metadata.n_vocab);
  const n_embd = Number(metadata.n_embd);
  const {n_ubatch} = contextSettings;

  return (n_vocab + n_embd) * n_ubatch * 4;
}

export function stateCacheBudgetMb(tier: Tier | null): number {
  return tier === null || tier === 'low' ? 64 : 160;
}

export type MemoryEstimateSettings = ContextInitParams & {
  state_cache_budget_mb: number;
};

const RUNTIME_OVERHEAD = 1.1;
const RUNTIME_OVERHEAD_WITHOUT_METADATA = 1.2;

/**
 * With mmap on and mlock off, weights are clean file pages: the kernel reclaims
 * them under pressure instead of handing the process to the low-memory killer,
 * so they do not compete for the same budget as anonymous memory. Some still
 * have to stay resident for generation to be worth doing, and this is the slice
 * we insist on.
 */
const RESIDENT_WEIGHT_FRACTION = 0.25;

export interface MemoryRequirementOptions {
  /** Count weights, the projection and the draft as file-backed. */
  fileBackedWeights?: boolean;
}

export function getModelMemoryRequirement(
  model: Model,
  projectionModel?: Model,
  contextSettings?: MemoryEstimateSettings,
  draftModel?: Model,
  options?: MemoryRequirementOptions,
): number {
  const mmProjSize = projectionModel?.size || 0;
  const draftSize = draftModel?.size || 0;

  // A paired draft runs with its own KV cache, sized by the target's n_ctx —
  // there is no separate draft n_ctx.
  let draftKvCacheSize = 0;
  if (
    draftModel?.ggufMetadata &&
    contextSettings &&
    isValidGGUFMetadata(draftModel.ggufMetadata)
  ) {
    draftKvCacheSize = calculateKVCacheMemory(draftModel.ggufMetadata, {
      ...contextSettings,
      cache_type_k: (contextSettings.spec_draft_cache_type_k ||
        'f16') as CacheType,
      cache_type_v: (contextSettings.spec_draft_cache_type_v ||
        'f16') as CacheType,
    });
  }

  if (
    model.ggufMetadata &&
    contextSettings &&
    isValidGGUFMetadata(model.ggufMetadata)
  ) {
    const metadata = model.ggufMetadata;
    const fileShare = options?.fileBackedWeights ? RESIDENT_WEIGHT_FRACTION : 1;
    const weightsSize = model.size * fileShare;
    const kvCacheSize = calculateKVCacheMemory(metadata, contextSettings);
    const computeBuffer = calculateComputeBuffer(metadata, contextSettings);

    const baseMemory = weightsSize + kvCacheSize + computeBuffer;
    // LFM3 tri-hybrid: checkpoint (state cache) is for conv/SWA layers only,
    // NOT global attention. The UI slider uses state_cache_budget_mb but for
    // LFM3 this is a fixed small overhead, not a function of n_ctx.
    // For pure SWA models (Gemma etc.) the checkpoint grows with context.
    const isLfm3 = (metadata.architecture || '').toLowerCase().includes('lfm3');
    const checkpointBytes =
      !isLfm3 && Number(metadata.sliding_window) > 0
        ? contextSettings.state_cache_budget_mb * 1024 * 1024
        : 0;
    const totalMemory =
      baseMemory * RUNTIME_OVERHEAD +
      mmProjSize * fileShare * RUNTIME_OVERHEAD +
      (draftSize * fileShare + draftKvCacheSize) * RUNTIME_OVERHEAD +
      checkpointBytes;

    return totalMemory;
  }

  const totalSize = model.size + mmProjSize + draftSize;
  const estimated = totalSize * RUNTIME_OVERHEAD_WITHOUT_METADATA;

  return estimated;
}
