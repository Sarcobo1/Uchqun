import {ModelOrigin, ModelType} from '../../utils/types';
import type {Model} from '../../utils/types';

/**
 * Model families that Alibaba MNN-LLM officially supports for export and
 * inference. Source: MNN docs / MnnLlmChat README and model market
 * (Qwen, Gemma, Llama + TinyLlama + MobileLLM, Baichuan, Yi, DeepSeek,
 * InternLM, Phi, ReaderLM, SmolLM, plus newer entries such as LFM, MiMo,
 * ERNIE, GLM, Hunyuan, MiniCPM, FastVLM, GPT-OSS).
 */
export interface MnnModelFamily {
  id: string;
  label: string;
  pattern: RegExp;
}

export const MNN_SUPPORTED_FAMILIES: readonly MnnModelFamily[] = [
  {id: 'qwen', label: 'Qwen', pattern: /qwen/i},
  {id: 'llama', label: 'Llama', pattern: /llama|tinyllama|mobilellm/i},
  {id: 'gemma', label: 'Gemma', pattern: /gemma/i},
  {id: 'phi', label: 'Phi', pattern: /\bphi[-_. ]?\d|\bphi\b/i},
  {id: 'deepseek', label: 'DeepSeek', pattern: /deepseek/i},
  {id: 'smol', label: 'SmolLM', pattern: /smol/i},
  {id: 'lfm', label: 'LFM', pattern: /\blfm/i},
  {id: 'fastvlm', label: 'FastVLM', pattern: /fastvlm/i},
  {id: 'mimo', label: 'MiMo', pattern: /\bmimo\b/i},
  {id: 'ernie', label: 'ERNIE', pattern: /ernie/i},
  {id: 'baichuan', label: 'Baichuan', pattern: /baichuan/i},
  {id: 'glm', label: 'GLM', pattern: /thudm|chatglm|\bglm/i},
  {id: 'internlm', label: 'InternLM', pattern: /internlm/i},
  {id: 'yi', label: 'Yi', pattern: /\byi[-_. ]?\d|\byi[-_ ]|01\.ai/i},
  {id: 'hunyuan', label: 'Hunyuan', pattern: /hunyuan/i},
  {id: 'minicpm', label: 'MiniCPM', pattern: /minicpm/i},
  {id: 'lingshu', label: 'Lingshu', pattern: /lingshu/i},
  {id: 'gpt-oss', label: 'GPT-OSS', pattern: /gpt[-_ ]?oss/i},
  {id: 'readerlm', label: 'ReaderLM', pattern: /readerlm/i},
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

/** Returns the MNN-supported family this model belongs to, if any. */
export const mnnFamilyForModel = (model: Model): MnnModelFamily | null => {
  const text = modelSignals(model);
  if (!text) {
    return null;
  }
  return (
    MNN_SUPPORTED_FAMILIES.find(family => family.pattern.test(text)) ?? null
  );
};

/**
 * A model the MNN engine can replace: a local LLM whose family MNN supports.
 * MNN models themselves, projectors, draft models and remote server models
 * are never upsell targets.
 */
export const isMnnCompatibleModel = (model?: Model | null): boolean => {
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
  return mnnFamilyForModel(model) !== null;
};

export interface MnnUpsellCandidate {
  model: Model;
  family: MnnModelFamily;
}

/**
 * Picks the model to base the Plus recommendation on: the active model when it
 * is compatible, otherwise the first downloaded compatible model.
 */
export const findMnnUpsellModel = (
  models: readonly Model[],
  activeModelId?: string,
): MnnUpsellCandidate | null => {
  const active = activeModelId
    ? models.find(model => model.id === activeModelId)
    : undefined;
  if (active && isMnnCompatibleModel(active)) {
    return {model: active, family: mnnFamilyForModel(active)!};
  }
  const downloaded = models.find(
    model => model.isDownloaded && isMnnCompatibleModel(model),
  );
  if (!downloaded) {
    return null;
  }
  return {model: downloaded, family: mnnFamilyForModel(downloaded)!};
};
