import {contextBridge, ipcRenderer} from 'electron';

import {CHAT_TOKEN_EVENT, IPC} from '../shared/ipc';
import type {
  AddModelResult,
  AppState,
  ChatRequest,
  ChatResult,
  DesktopApi,
  LicenseActivationResult,
  LoadedState,
  LoadRequest,
  ModelRecord,
  PlusStatus,
} from '../shared/types';

const api: DesktopApi = {
  getState: () => ipcRenderer.invoke(IPC.getState) as Promise<AppState>,
  activateLicense: (key: string) =>
    ipcRenderer.invoke(IPC.activateLicense, key) as Promise<LicenseActivationResult>,
  deactivateLicense: () =>
    ipcRenderer.invoke(IPC.deactivateLicense) as Promise<PlusStatus>,
  addGGUFModel: () =>
    ipcRenderer.invoke(IPC.addGGUFModel) as Promise<AddModelResult>,
  addMLXModel: () =>
    ipcRenderer.invoke(IPC.addMLXModel) as Promise<AddModelResult>,
  removeModel: (id: string) =>
    ipcRenderer.invoke(IPC.removeModel, id) as Promise<ModelRecord[]>,
  loadModel: (request: LoadRequest) =>
    ipcRenderer.invoke(IPC.loadModel, request) as Promise<LoadedState>,
  unloadModel: () =>
    ipcRenderer.invoke(IPC.unloadModel) as Promise<LoadedState>,
  chat: (request: ChatRequest) =>
    ipcRenderer.invoke(IPC.chat, request) as Promise<ChatResult>,
  stopChat: () => ipcRenderer.invoke(IPC.stopChat) as Promise<void>,
  onToken: (callback: (text: string) => void) => {
    const listener = (_event: unknown, text: string) => callback(text);
    ipcRenderer.on(CHAT_TOKEN_EVENT, listener);
    return () => {
      ipcRenderer.removeListener(CHAT_TOKEN_EVENT, listener);
    };
  },
};

contextBridge.exposeInMainWorld('uchqun', api);
