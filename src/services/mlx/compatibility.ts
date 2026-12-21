import {ModelOrigin, ModelType} from '../../utils/types';
import type {Model} from '../../utils/types';

import {MLX_ENGINE} from './index';

/**
 * Model families supported by mlx-swift-lm (MLXLLM). Source: mlx-swift-lm
 * supported models and release notes (Llama/Mistral, Qwen, Gemma, Phi,
 * DeepSeek, GLM, SmolLM, InternLM, MiMo, ERNIE, LFM, GPT-OSS, MiniCPM,
 * OLMo, EXAONE, Granite, Cohere, StarCoder, OpenELM, MiniMax, Falcon,
 * Jamba, Nemotron, Mellum, BitNet).
 */
export interface MlxModelFamily {
  id: string;
  label: string;
  pattern: RegExp;
}

export const MLX_SUPPORTED_FAMILIES: readonly MlxModelFamily[] = [
  {id: 'qwen', label: 'Qwen', pattern: /qwen/i},
  {id: 'llama', label: 'Llama', pattern: /llama|tinyllama/i},
  {id: 'mistral', label: 'Mistral', pattern: /mistral|ministral/i},
  {id: 'gemma', label: 'Gemma', pattern: /gemma/i},
  {id: 'phi', label: 'Phi', pattern: /\bphi[-_. ]?\d|\bphi\b/i},
  {id: 'deepseek', label: 'DeepSeek', pattern: /deepseek/i},
  {id: 'glm', label: 'GLM', pattern: /thudm|chatglm|\bglm/i},
  {id: 'smol', label: 'SmolLM', pattern: /smol/i},
  {id: 'internlm', label: 'InternLM', pattern: /internlm/i},
  {id: 'mimo', label: 'MiMo', pattern: /\bmimo\b/i},
  {id: 'ernie', label: 'ERNIE', pattern: /ernie/i},
  {id: 'lfm', label: 'LFM', pattern: /\blfm/i},
  {id: 'gpt-oss', label: 'GPT-OSS', pattern: /gpt[-_ ]?oss/i},
  {id: 'minicpm', label: 'MiniCPM', pattern: /minicpm/i},
  {id: 'olmo', label: 'OLMo', pattern: /\bolmo/i},
  {id: 'falcon', label: 'Falcon', pattern: /falcon/i},
  {id: 'jamba', label: 'Jamba', pattern: /jamba/i},
  {id: 'granite', label: 'Granite', pattern: /granite/i},
  {id: 'cohere', label: 'Cohere', pattern: /cohere|command[-_ ]?r/i},
  {id: 'starcoder', label: 'StarCoder', pattern: /starcoder/i},
  {id: 'openelm', label: 'OpenELM', pattern: /openelm/i},
  {id: 'exaone', label: 'EXAONE', pattern: /exaone/i},
  {id: 'minimax', label: 'MiniMax', pattern: /minimax/i},
  {id: 'nemotron', label: 'Nemotron', pattern: /nemotron/i},
  {id: 'mellum', label: 'Mellum', pattern: /mellum/i},
  {id: 'bitnet', label: 'BitNet', pattern: /bitnet/i},
];

const modelSignals = (model: Model): string =>
  [
    model.name,
    model.repo,
    model.type,
    model.filename,
    model.author,
    model.hfModel?.id,
    model.ggufMetadata?.architecture,
  ]
    .filter((value): value is string => typeof value === 'string' && !!value)
    .join(' ');

/** Returns the MLX-supported family this model belongs to, if any. */
export const mlxFamilyForModel = (model: Model): MlxModelFamily | null => {
  const text = modelSignals(model);
  if (!text) {
    return null;
  }
  return (
    MLX_SUPPORTED_FAMILIES.find(family => family.pattern.test(text)) ?? null
  );
};

/**
 * A model the MLX engine can replace: a local LLM whose family MLX supports.
 * Engine models themselves, projectors, draft models and remote server models
 * are never upsell targets.
 */
export const isMlxCompatibleModel = (model?: Model | null): boolean => {
  if (!model || model.engine) {
    return false;
  }
  if (
    model.modelType === ModelType.PROJECTION ||
    model.modelType === ModelType.DRAFT
  ) {
    return false;
  }
  if (model.origin === ModelOrigin.REMOTE || !!model.serverId) {
    return false;
  }
  return mlxFamilyForModel(model) !== null;
};

export interface MlxUpsellCandidate {
  model: Model;
  family: MlxModelFamily;
}

/**
 * Picks the model to base the Plus recommendation on: the active model when it
 * is compatible, otherwise the first downloaded compatible model.
 */
export const findMlxUpsellModel = (
  models: readonly Model[],
  activeModelId?: string,
): MlxUpsellCandidate | null => {
  const active = activeModelId
    ? models.find(model => model.id === activeModelId)
    : undefined;
  if (active && isMlxCompatibleModel(active)) {
    return {model: active, family: mlxFamilyForModel(active)!};
  }
  const downloaded = models.find(
    model => model.isDownloaded && isMlxCompatibleModel(model),
  );
  if (!downloaded) {
    return null;
  }
  return {model: downloaded, family: mlxFamilyForModel(downloaded)!};
};

export const isMlxEngineModel = (model?: Pick<Model, 'engine'> | null) =>
  model?.engine === MLX_ENGINE;
