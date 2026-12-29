import type {
  AppState,
  ChatMessage,
  DesktopApi,
  EngineId,
  EngineInfo,
  ModelRecord,
} from '../shared/types';

declare global {
  interface Window {
    uchqun: DesktopApi;
  }
}

const SYSTEM_PROMPT =
  'You are Uchqun, a helpful assistant running fully on the user device. Answer clearly and concisely.';

interface UiMessage {
  role: 'user' | 'assistant';
  content: string;
}

const api = window.uchqun;

const byId = <T extends HTMLElement>(id: string): T => {
  const node = document.getElementById(id);
  if (!node) {
    throw new Error(`Missing element #${id}`);
  }
  return node as T;
};

const engineListEl = byId<HTMLDivElement>('engine-list');
const modelListEl = byId<HTMLDivElement>('model-list');
const messagesEl = byId<HTMLDivElement>('messages');
const chatScrollEl = byId<HTMLDivElement>('chat-scroll');
const activeTitleEl = byId<HTMLDivElement>('active-title');
const engineNoteEl = byId<HTMLDivElement>('engine-note');
const plusPillEl = byId<HTMLSpanElement>('plus-pill');
const openPlusBtn = byId<HTMLButtonElement>('open-plus');
const loadBtn = byId<HTMLButtonElement>('load-btn');
const unloadBtn = byId<HTMLButtonElement>('unload-btn');
const addGGUFBtn = byId<HTMLButtonElement>('add-gguf');
const addMLXBtn = byId<HTMLButtonElement>('add-mlx');
const statusEl = byId<HTMLDivElement>('status');
const composerEl = byId<HTMLFormElement>('composer');
const promptEl = byId<HTMLTextAreaElement>('prompt');
const sendBtn = byId<HTMLButtonElement>('send-btn');
const stopBtn = byId<HTMLButtonElement>('stop-btn');
const temperatureEl = byId<HTMLInputElement>('temperature');
const temperatureValEl = byId<HTMLElement>('temp-val');
const maxTokensEl = byId<HTMLInputElement>('max-tokens');
const maxTokensValEl = byId<HTMLElement>('maxtok-val');
const modalEl = byId<HTMLDivElement>('modal');
const modalCloseBtn = byId<HTMLButtonElement>('modal-close');
const modalBodyEl = byId<HTMLDivElement>('plus-modal-body');

let appState: AppState | null = null;
let selectedEngine: EngineId = 'llamacpp';
let selectedModelId: string | null = null;
let messages: UiMessage[] = [];
let streaming = false;
let busy = false;
let initialized = false;
let streamingTextEl: HTMLDivElement | null = null;
let statusTimer: number | undefined;

const mk = <K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] => {
  const node = document.createElement(tag);
  if (className) {
    node.className = className;
  }
  if (text !== undefined) {
    node.textContent = text;
  }
  return node;
};

const formatBytes = (bytes: number): string => {
  if (!bytes) {
    return '0 B';
  }
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const index = Math.min(
    units.length - 1,
    Math.floor(Math.log(bytes) / Math.log(1024)),
  );
  const value = bytes / 1024 ** index;
  return `${value.toFixed(index === 0 ? 0 : 1)} ${units[index]}`;
};

const showStatus = (text: string, kind: 'info' | 'error'): void => {
  if (statusTimer !== undefined) {
    window.clearTimeout(statusTimer);
    statusTimer = undefined;
  }
  statusEl.textContent = text;
  statusEl.className = `status ${kind}`;
  if (kind === 'info') {
    statusTimer = window.setTimeout(() => {
      statusEl.className = 'status hidden';
      statusTimer = undefined;
    }, 6000);
  }
};

const clearStatus = (): void => {
  if (statusTimer !== undefined) {
    window.clearTimeout(statusTimer);
    statusTimer = undefined;
  }
  statusEl.className = 'status hidden';
  statusEl.textContent = '';
};

const friendlyError = (error: unknown): string => {
  let message = error instanceof Error ? error.message : String(error);
  message = message
    .replace(/^Error invoking remote method '[^']+':\s*/i, '')
    .replace(/^(?:Error|UnhandledError):\s*/i, '')
    .trim();
  if (message.includes('PLUS_REQUIRED')) {
    return 'This engine is part of Uchqun Plus. Activate a license key to use it.';
  }
  if (message.includes('ENGINE_START')) {
    return `The engine could not start.\n${message.split('\n').slice(1).join('\n')}`.trim();
  }
  return message || 'Something went wrong.';
};

const selectedModel = (): ModelRecord | undefined =>
  appState?.models.find(model => model.id === selectedModelId);

const selectedEngineInfo = (): EngineInfo | undefined =>
  appState?.engines.find(engine => engine.id === selectedEngine);

const scrollToBottom = (): void => {
  chatScrollEl.scrollTop = chatScrollEl.scrollHeight;
};

const refresh = async (): Promise<void> => {
  appState = await api.getState();
  if (!initialized) {
    initialized = true;
    if (appState.loaded.loaded && appState.loaded.engineId) {
      selectedEngine = appState.loaded.engineId;
      selectedModelId = appState.loaded.modelId ?? null;
    }
  }
  if (
    selectedModelId &&
    !appState.models.some(model => model.id === selectedModelId)
  ) {
    selectedModelId = null;
  }
  renderAll();
};

const renderHeader = (): void => {
  if (!appState) {
    return;
  }
  const {plus} = appState;
  if (plus.unlocked) {
    plusPillEl.textContent = plus.source === 'dev' ? 'Plus · Dev' : 'Plus';
    plusPillEl.className = 'pill plus';
  } else {
    plusPillEl.textContent = 'Free';
    plusPillEl.className = 'pill';
  }
  openPlusBtn.textContent = plus.unlocked ? 'Plus settings' : 'Get Plus';
};

const renderEngines = (): void => {
  engineListEl.replaceChildren();
  if (!appState) {
    return;
  }
  for (const engine of appState.engines) {
    const card = mk('button', 'engine-card');
    card.type = 'button';
    if (engine.id === selectedEngine) {
      card.classList.add('selected');
    }
    const top = mk('div', 'engine-card-top');
    top.appendChild(mk('span', 'engine-radio'));
    top.appendChild(mk('span', 'engine-name', engine.label));
    top.appendChild(
      mk(
        'span',
        engine.premium ? 'badge plus' : 'badge free',
        engine.premium ? 'Plus' : 'Free',
      ),
    );
    card.appendChild(top);

    let note = engine.tagline;
    let warn = false;
    if (engine.locked) {
      note = 'Plus engine. Activate a license key to run it.';
      warn = true;
    } else if (!engine.supported) {
      note = engine.reason ?? 'Not supported on this computer.';
      warn = true;
    } else if (!engine.available) {
      note = `Engine binary not installed (${engine.binaryName}).`;
      warn = true;
    } else if (engine.id === 'ikllamacpp') {
      note = 'Plus engine for GGUF models. CPU tuned; GPU layers default to 0.';
    } else if (engine.id === 'nano') {
      note = 'Plus engine for MLX model folders on Apple silicon (nanoattention).';
    }
    card.appendChild(mk('div', `engine-note${warn ? ' warn' : ''}`, note));
    card.addEventListener('click', () => {
      if (busy || streaming) {
        return;
      }
      selectedEngine = engine.id;
      renderAll();
    });
    engineListEl.appendChild(card);
  }
};

const renderModels = (): void => {
  modelListEl.replaceChildren();
  if (!appState) {
    return;
  }
  if (appState.models.length === 0) {
    modelListEl.appendChild(
      mk(
        'div',
        'model-empty',
        'No models yet. Add a .gguf file for llama.cpp, or (on Apple silicon) an MLX model folder for NanoAttention.',
      ),
    );
    return;
  }
  for (const model of appState.models) {
    const item = mk('div', 'model-item');
    if (model.id === selectedModelId) {
      item.classList.add('selected');
    }
    const info = mk('div', 'model-info');
    info.appendChild(mk('div', 'model-name', model.name));
    const meta = mk('div', 'model-meta');
    meta.appendChild(mk('span', `badge ${model.kind}`, model.kind));
    const details = [formatBytes(model.size)];
    if (model.modelType) {
      details.push(model.modelType);
    }
    meta.appendChild(mk('span', undefined, details.join(' · ')));
    info.appendChild(meta);
    item.appendChild(info);

    const removeBtn = mk('button', 'model-remove', '✕');
    removeBtn.type = 'button';
    removeBtn.title = 'Remove model from the list';
    removeBtn.addEventListener('click', async event => {
      event.stopPropagation();
      if (busy || streaming) {
        return;
      }
      if (!window.confirm(`Remove "${model.name}" from the list?`)) {
        return;
      }
      busy = true;
      updateControls();
      try {
        await api.removeModel(model.id);
        clearStatus();
        await refresh();
      } catch (error) {
        showStatus(friendlyError(error), 'error');
      } finally {
        busy = false;
        updateControls();
      }
    });
    item.appendChild(removeBtn);
    item.addEventListener('click', () => {
      if (busy || streaming) {
        return;
      }
      selectedModelId = model.id;
      renderAll();
    });
    modelListEl.appendChild(item);
  }
};

const renderChatHeader = (): void => {
  if (!appState) {
    return;
  }
  const model = selectedModel();
  const engine = selectedEngineInfo();
  const loaded = appState.loaded;
  if (loaded.loaded) {
    const loadedModel = appState.models.find(m => m.id === loaded.modelId);
    const loadedEngine = appState.engines.find(e => e.id === loaded.engineId);
    activeTitleEl.textContent = loadedModel?.name ?? 'Loaded model';
    engineNoteEl.textContent = loaded.port
      ? `${loadedEngine?.label ?? loaded.engineId} · localhost:${loaded.port}`
      : `${loadedEngine?.label ?? loaded.engineId} · local`;
    return;
  }
  activeTitleEl.textContent = 'No model loaded';
  if (!engine) {
    engineNoteEl.textContent = '';
    return;
  }
  if (!model) {
    engineNoteEl.textContent = `Selected engine: ${engine.label}. Pick a model to load.`;
  } else if (model.kind !== engine.modelKind) {
    engineNoteEl.textContent = `${engine.label} runs ${engine.modelKind.toUpperCase()} models. Select a ${engine.modelKind.toUpperCase()} model or another engine.`;
  } else if (engine.locked) {
    engineNoteEl.textContent = `${engine.label} is part of Uchqun Plus.`;
  } else if (!engine.supported) {
    engineNoteEl.textContent =
      engine.reason ?? 'Not supported on this computer.';
  } else if (!engine.available) {
    engineNoteEl.textContent = `Engine binary not installed (${engine.binaryName}). Build the engines first.`;
  } else {
    engineNoteEl.textContent = `Press Load model to start ${engine.label}.`;
  }
};

const updateControls = (): void => {
  const engine = selectedEngineInfo();
  const model = selectedModel();
  const loaded = appState?.loaded.loaded === true;

  let label = 'Load model';
  let disabled = true;
  let action: 'load' | 'plus' = 'load';
  if (engine && model && model.kind === engine.modelKind) {
    if (!engine.supported) {
      disabled = true;
    } else if (engine.locked) {
      label = 'Unlock Plus';
      disabled = false;
      action = 'plus';
    } else if (!engine.available) {
      disabled = true;
    } else if (
      loaded &&
      appState?.loaded.modelId === model.id &&
      appState?.loaded.engineId === engine.id
    ) {
      label = 'Loaded';
      disabled = true;
    } else {
      disabled = false;
    }
  } else if (engine?.locked && engine.supported && !model) {
    label = 'Unlock Plus';
    disabled = false;
    action = 'plus';
  } else if (!engine) {
    disabled = true;
  }
  loadBtn.textContent = label;
  loadBtn.disabled = busy || streaming || disabled;
  loadBtn.dataset.action = action;

  unloadBtn.classList.toggle('hidden', !loaded);
  unloadBtn.disabled = busy || streaming;
  addGGUFBtn.disabled = busy || streaming;
  addMLXBtn.disabled = busy || streaming;

  const canChat = loaded && !streaming;
  promptEl.disabled = !canChat;
  promptEl.placeholder = loaded
    ? streaming
      ? 'Waiting for the model…'
      : 'Write a message…'
    : 'Load a model to start chatting.';
  sendBtn.classList.toggle('hidden', streaming);
  sendBtn.disabled = !canChat;
  stopBtn.classList.toggle('hidden', !streaming);
  stopBtn.disabled = !streaming;
};

const renderMessages = (): void => {
  messagesEl.replaceChildren();
  streamingTextEl = null;
  if (messages.length === 0) {
    messagesEl.appendChild(
      mk(
        'div',
        'chat-empty',
        'Choose an engine and a model, press Load model, then ask anything. Everything runs locally on your computer.',
      ),
    );
    return;
  }
  messages.forEach((message, index) => {
    const bubble = mk('div', `msg ${message.role}`);
    bubble.appendChild(
      mk('div', 'msg-role', message.role === 'user' ? 'You' : 'Assistant'),
    );
    const text = mk('div', 'msg-text');
    const isStreamingTail =
      streaming && index === messages.length - 1 && message.role === 'assistant';
    if (message.content) {
      text.textContent = message.content;
    } else if (isStreamingTail) {
      text.classList.add('pending');
    }
    bubble.appendChild(text);
    if (isStreamingTail) {
      streamingTextEl = text;
    }
    messagesEl.appendChild(bubble);
  });
  const tailText = streamingTextEl as HTMLDivElement | null;
  if (streaming && tailText) {
    tailText.scrollIntoView({block: 'end'});
  }
};

const appendToken = (token: string): void => {
  const last = messages[messages.length - 1];
  if (!last || last.role !== 'assistant') {
    return;
  }
  last.content += token;
  if (streamingTextEl) {
    streamingTextEl.classList.remove('pending');
    streamingTextEl.appendChild(document.createTextNode(token));
    scrollToBottom();
  }
};

const renderAll = (): void => {
  renderHeader();
  renderEngines();
  renderModels();
  renderChatHeader();
  renderMessages();
  updateControls();
};

const openPlusModal = (upsellMessage?: string): void => {
  renderPlusModal(upsellMessage);
  modalEl.classList.remove('hidden');
  const input = modalBodyEl.querySelector<HTMLTextAreaElement>('textarea');
  if (input) {
    input.focus();
  } else {
    modalCloseBtn.focus();
  }
};

const closePlusModal = (): void => {
  modalEl.classList.add('hidden');
};

const renderPlusModal = (upsellMessage?: string): void => {
  modalBodyEl.replaceChildren();
  if (!appState) {
    return;
  }
  const {plus} = appState;
  const intro = mk(
    'p',
    undefined,
    'Uchqun Plus unlocks the ik_llama.cpp engine for GGUF models and the NanoAttention engine for MLX model folders on Apple silicon. Free llama.cpp stays free forever.',
  );
  modalBodyEl.appendChild(intro);
  if (upsellMessage) {
    modalBodyEl.appendChild(mk('p', 'upsell', upsellMessage));
  }

  if (plus.unlocked) {
    const active = mk('div', 'plus-active');
    if (plus.source === 'dev') {
      active.appendChild(
        mk(
          'p',
          undefined,
          'Developer unlock is active (UCHQUN_PLUS_DEV_UNLOCK=1 in an unpacked build).',
        ),
      );
    } else {
      const who = mk('p');
      who.append('Active license: ');
      who.appendChild(mk('span', 'plus-email', plus.email ?? 'Plus'));
      active.appendChild(who);
      active.appendChild(
        mk(
          'p',
          undefined,
          plus.expires
            ? `Valid until ${new Date(plus.expires).toLocaleString()}.`
            : 'This license does not expire.',
        ),
      );
      const deactivateBtn = mk('button', 'btn btn-ghost', 'Deactivate license');
      deactivateBtn.type = 'button';
      deactivateBtn.addEventListener('click', async () => {
        deactivateBtn.disabled = true;
        try {
          await api.deactivateLicense();
          clearStatus();
          await refresh();
          renderPlusModal();
        } catch (error) {
          showStatus(friendlyError(error), 'error');
          deactivateBtn.disabled = false;
        }
      });
      active.appendChild(deactivateBtn);
    }
    modalBodyEl.appendChild(active);
  } else {
    const form = mk('form', 'license-form');
    const input = mk('textarea');
    input.placeholder = 'Paste your Uchqun Plus license key';
    input.autocomplete = 'off';
    input.spellcheck = false;
    const submitBtn = mk('button', 'btn btn-primary', 'Activate license');
    submitBtn.type = 'submit';
    const errorEl = mk('p', 'error-text');
    errorEl.classList.add('hidden');
    form.append(input, submitBtn, errorEl);
    form.addEventListener('submit', async event => {
      event.preventDefault();
      const key = input.value.trim();
      errorEl.classList.add('hidden');
      if (!key) {
        errorEl.textContent = 'Enter a license key.';
        errorEl.classList.remove('hidden');
        return;
      }
      submitBtn.disabled = true;
      submitBtn.textContent = 'Checking…';
      try {
        const result = await api.activateLicense(key);
        if (!result.ok) {
          errorEl.textContent = result.error ?? 'License key is not valid.';
          errorEl.classList.remove('hidden');
          submitBtn.disabled = false;
          submitBtn.textContent = 'Activate license';
          return;
        }
        clearStatus();
        await refresh();
        showStatus('Uchqun Plus is active. Premium engines are unlocked.', 'info');
        renderPlusModal();
      } catch (error) {
        errorEl.textContent = friendlyError(error);
        errorEl.classList.remove('hidden');
        submitBtn.disabled = false;
        submitBtn.textContent = 'Activate license';
      }
    });
    modalBodyEl.appendChild(form);
  }

  if (!plus.licenseConfigured && plus.source !== 'dev') {
    modalBodyEl.appendChild(
      mk(
        'p',
        'note',
        'This build has no license verification key. Set UCHQUN_PLUS_PUBLIC_KEY or add Resources/config/plus-public-key.pem, then restart the app.',
      ),
    );
  }
};

const loadSelectedModel = async (): Promise<void> => {
  const engine = selectedEngineInfo();
  const model = selectedModel();
  if (!engine || !model || busy || streaming) {
    return;
  }
  if (loadBtn.dataset.action === 'plus' || engine.locked) {
    openPlusModal(
      `${engine.label} is a Uchqun Plus engine. Activate a license key to use it.`,
    );
    return;
  }
  busy = true;
  clearStatus();
  updateControls();
  try {
    await api.loadModel({modelId: model.id, engineId: engine.id});
    await refresh();
    showStatus(`${model.name} is ready on ${engine.label}.`, 'info');
  } catch (error) {
    showStatus(friendlyError(error), 'error');
  } finally {
    busy = false;
    updateControls();
  }
};

const unloadModel = async (): Promise<void> => {
  if (busy || streaming) {
    return;
  }
  busy = true;
  clearStatus();
  updateControls();
  try {
    await api.unloadModel();
    await refresh();
    showStatus('Model unloaded.', 'info');
  } catch (error) {
    showStatus(friendlyError(error), 'error');
  } finally {
    busy = false;
    updateControls();
  }
};

const addModel = async (kind: 'gguf' | 'mlx'): Promise<void> => {
  if (busy || streaming) {
    return;
  }
  busy = true;
  updateControls();
  try {
    const result =
      kind === 'gguf' ? await api.addGGUFModel() : await api.addMLXModel();
    if (result.model) {
      selectedModelId = result.model.id;
      clearStatus();
      await refresh();
      showStatus(`Added ${result.model.name}.`, 'info');
    }
  } catch (error) {
    showStatus(friendlyError(error), 'error');
  } finally {
    busy = false;
    updateControls();
  }
};

const sendMessage = async (): Promise<void> => {
  const prompt = promptEl.value.trim();
  const loaded = appState?.loaded;
  if (!prompt || streaming || !loaded?.loaded) {
    return;
  }
  clearStatus();
  promptEl.value = '';
  messages.push({role: 'user', content: prompt});
  messages.push({role: 'assistant', content: ''});
  streaming = true;
  renderMessages();
  updateControls();
  const tail = messages[messages.length - 1];

  const history: ChatMessage[] = [
    {role: 'system', content: SYSTEM_PROMPT},
    ...messages.slice(0, -1).map(message => ({
      role: message.role,
      content: message.content,
    })),
  ];
  const temperature = Number.parseFloat(temperatureEl.value) || 0.7;
  const maxTokens = Number.parseInt(maxTokensEl.value, 10) || 1024;
  try {
    const result = await api.chat({
      messages: history,
      params: {temperature, topP: 0.95, topK: 40, maxTokens},
    });
    if (result.finishReason === 'stopped') {
      if (!tail.content) {
        tail.content = '(stopped)';
      }
    } else if (!tail.content) {
      tail.content = '(empty response)';
    }
    streaming = false;
    renderMessages();
  } catch (error) {
    const text = friendlyError(error);
    tail.content = tail.content
      ? `${tail.content}\n\n[Error: ${text}]`
      : `Error: ${text}`;
    showStatus(text, 'error');
    streaming = false;
    renderMessages();
  } finally {
    streaming = false;
    updateControls();
    promptEl.focus();
  }
};

const stopChat = async (): Promise<void> => {
  stopBtn.disabled = true;
  try {
    await api.stopChat();
  } catch (error) {
    showStatus(friendlyError(error), 'error');
  }
};

loadBtn.addEventListener('click', () => {
  void loadSelectedModel();
});
unloadBtn.addEventListener('click', () => {
  void unloadModel();
});
addGGUFBtn.addEventListener('click', () => {
  void addModel('gguf');
});
addMLXBtn.addEventListener('click', () => {
  void addModel('mlx');
});
openPlusBtn.addEventListener('click', () => openPlusModal());
modalCloseBtn.addEventListener('click', closePlusModal);
modalEl.addEventListener('click', event => {
  if (event.target === modalEl) {
    closePlusModal();
  }
});
document.addEventListener('keydown', event => {
  if (event.key === 'Escape' && !modalEl.classList.contains('hidden')) {
    closePlusModal();
  }
});
stopBtn.addEventListener('click', () => {
  void stopChat();
});
composerEl.addEventListener('submit', event => {
  event.preventDefault();
  void sendMessage();
});
promptEl.addEventListener('keydown', event => {
  if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
    event.preventDefault();
    if (!streaming && promptEl.value.trim()) {
      void sendMessage();
    }
  }
});
temperatureEl.addEventListener('input', () => {
  temperatureValEl.textContent = Number.parseFloat(
    temperatureEl.value,
  ).toFixed(2);
});
maxTokensEl.addEventListener('input', () => {
  maxTokensValEl.textContent = maxTokensEl.value;
});

api.onToken(appendToken);

refresh().catch(error => {
  showStatus(`Could not load app state: ${friendlyError(error)}`, 'error');
});
