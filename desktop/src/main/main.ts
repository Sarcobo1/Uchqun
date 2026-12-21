import * as path from 'node:path';
import {
  app,
  BrowserWindow,
  Menu,
  dialog,
  ipcMain,
  type OpenDialogOptions,
} from 'electron';

import {EngineManager} from './engineManager';
import {ModelStore} from './models';
import {PlusManager, loadPublicKeyPem} from './plus';
import {IPC} from '../shared/ipc';
import type {
  AddModelResult,
  AppState,
  ChatMessage,
  ChatRequest,
  EngineId,
  GenerationParams,
  LoadRequest,
  ModelRecord,
} from '../shared/types';

let mainWindow: BrowserWindow | null = null;
let engineManager: EngineManager;
let modelStore: ModelStore;
let plusManager: PlusManager;
let quitting = false;

const clamp = (value: unknown, min: number, max: number, fallback: number) => {
  const num = typeof value === 'number' && Number.isFinite(value) ? value : fallback;
  return Math.min(max, Math.max(min, num));
};

const sanitizeParams = (params: Partial<GenerationParams> | undefined): GenerationParams => ({
  temperature: clamp(params?.temperature, 0, 2, 0.7),
  topP: clamp(params?.topP, 0.01, 1, 0.95),
  topK: Math.round(clamp(params?.topK, 0, 500, 40)),
  maxTokens: Math.round(clamp(params?.maxTokens, 1, 8192, 1024)),
});

const sanitizeMessages = (messages: unknown): ChatMessage[] => {
  if (!Array.isArray(messages)) {
    throw new Error('INVALID_REQUEST: Messages must be a list.');
  }
  const out: ChatMessage[] = [];
  for (const item of messages) {
    if (!item || typeof item !== 'object') {
      continue;
    }
    const role = (item as {role?: unknown}).role;
    const content = (item as {content?: unknown}).content;
    if (
      (role === 'system' || role === 'user' || role === 'assistant') &&
      typeof content === 'string' &&
      content.length > 0
    ) {
      out.push({role, content});
    }
  }
  if (out.length === 0) {
    throw new Error('INVALID_REQUEST: There is nothing to send.');
  }
  return out;
};

const buildState = async (): Promise<AppState> => {
  const plus = plusManager.status();
  return {
    version: app.getVersion(),
    platform: process.platform,
    arch: process.arch,
    isAppleSilicon: process.platform === 'darwin' && process.arch === 'arm64',
    plus,
    engines: engineManager.listEngines(plus.unlocked),
    models: modelStore.list(),
    loaded: engineManager.getLoaded(),
  };
};

const registerIpc = (): void => {
  ipcMain.handle(IPC.getState, () => buildState());

  ipcMain.handle(IPC.activateLicense, (_event, key: unknown) => {
    if (typeof key !== 'string' || !key.trim()) {
      return {
        ok: false,
        error: 'Enter a license key.',
        plus: plusManager.status(),
      };
    }
    return plusManager.activate(key);
  });

  ipcMain.handle(IPC.deactivateLicense, () => plusManager.deactivate());

  ipcMain.handle(IPC.addGGUFModel, async (event): Promise<AddModelResult> => {
    const window = BrowserWindow.fromWebContents(event.sender);
    const options: OpenDialogOptions = {
      title: 'Add GGUF model',
      properties: ['openFile'],
      filters: [{name: 'GGUF model', extensions: ['gguf']}],
    };
    const result = window
      ? await dialog.showOpenDialog(window, options)
      : await dialog.showOpenDialog(options);
    if (result.canceled || !result.filePaths[0]) {
      return {cancelled: true};
    }
    const model = modelStore.add(result.filePaths[0], 'gguf');
    return {model};
  });

  ipcMain.handle(IPC.addMLXModel, async (event): Promise<AddModelResult> => {
    const window = BrowserWindow.fromWebContents(event.sender);
    const options: OpenDialogOptions = {
      title: 'Add MLX model folder',
      properties: ['openDirectory'],
    };
    const result = window
      ? await dialog.showOpenDialog(window, options)
      : await dialog.showOpenDialog(options);
    if (result.canceled || !result.filePaths[0]) {
      return {cancelled: true};
    }
    const model = modelStore.add(result.filePaths[0], 'mlx');
    return {model};
  });

  ipcMain.handle(IPC.removeModel, async (_event, id: unknown) => {
    if (typeof id !== 'string') {
      throw new Error('INVALID_REQUEST: Model id is missing.');
    }
    const loaded = engineManager.getLoaded();
    if (loaded.loaded && loaded.modelId === id) {
      await engineManager.unloadModel();
    }
    modelStore.remove(id);
    return modelStore.list();
  });

  ipcMain.handle(IPC.loadModel, async (_event, request: unknown) => {
    const data = request as Partial<LoadRequest> | undefined;
    if (
      !data ||
      typeof data.modelId !== 'string' ||
      typeof data.engineId !== 'string'
    ) {
      throw new Error('INVALID_REQUEST: Model and engine are required.');
    }
    const model: ModelRecord | undefined = modelStore.get(data.modelId);
    if (!model) {
      throw new Error('MODEL_MISSING: This model is no longer in the list.');
    }
    await engineManager.loadModel({
      engineId: data.engineId as EngineId,
      model,
    });
    return engineManager.getLoaded();
  });

  ipcMain.handle(IPC.unloadModel, () => engineManager.unloadModel());

  ipcMain.handle(IPC.chat, async (event, request: unknown) => {
    const data = request as Partial<ChatRequest> | undefined;
    const messages = sanitizeMessages(data?.messages);
    const params = sanitizeParams(data?.params);
    const window = BrowserWindow.fromWebContents(event.sender);
    return engineManager.chat({messages, params}, text => {
      if (window && !window.isDestroyed()) {
        window.webContents.send('chat:token', text);
      }
    });
  });

  ipcMain.handle(IPC.stopChat, () => {
    engineManager.stopChat();
  });

};

const createWindow = async (): Promise<void> => {
  mainWindow = new BrowserWindow({
    width: 1180,
    height: 780,
    minWidth: 940,
    minHeight: 620,
    title: 'Uchqun',
    backgroundColor: '#0b120f',
    show: false,
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload', 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  mainWindow.once('ready-to-show', () => {
    mainWindow?.show();
  });
  mainWindow.on('closed', () => {
    mainWindow = null;
  });
  mainWindow.webContents.setWindowOpenHandler(() => ({action: 'deny'}));
  mainWindow.webContents.on('will-navigate', event => event.preventDefault());

  await mainWindow.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
};

const buildMenu = (): void => {
  if (process.platform !== 'darwin') {
    return;
  }
  const template: Electron.MenuItemConstructorOptions[] = [
    {
      label: app.name,
      submenu: [
        {role: 'about'},
        {type: 'separator'},
        {role: 'hide'},
        {role: 'hideOthers'},
        {role: 'unhide'},
        {type: 'separator'},
        {role: 'quit'},
      ],
    },
    {
      label: 'Edit',
      submenu: [
        {role: 'undo'},
        {role: 'redo'},
        {type: 'separator'},
        {role: 'cut'},
        {role: 'copy'},
        {role: 'paste'},
        {role: 'selectAll'},
      ],
    },
    {
      label: 'Window',
      submenu: [{role: 'minimize'}, {role: 'zoom'}, {role: 'close'}],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
};

const bootstrap = (): void => {
  const dataDir = app.getPath('userData');
  const appPath = app.getAppPath();
  const resourcesPath = app.isPackaged ? process.resourcesPath : appPath;
  const engineRoot =
    process.env.UCHQUN_ENGINE_DIR?.trim() ||
    (app.isPackaged
      ? path.join(process.resourcesPath, 'engines')
      : path.join(appPath, 'resources', 'engines'));

  const publicKeyPem = loadPublicKeyPem({
    resourcesPath,
    appPath,
    env: process.env,
  });
  const devUnlock =
    !app.isPackaged && process.env.UCHQUN_PLUS_DEV_UNLOCK === '1';

  plusManager = new PlusManager({
    settingsPath: path.join(dataDir, 'settings.json'),
    publicKeyPem,
    devUnlock,
  });
  modelStore = new ModelStore(path.join(dataDir, 'models.json'));
  engineManager = new EngineManager({
    engineRoot,
    canUseEngine: engine => !engine.premium || plusManager.isUnlocked(),
  });

  registerIpc();
  buildMenu();
};

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) {
        mainWindow.restore();
      }
      mainWindow.focus();
    }
  });

  app.whenReady().then(async () => {
    app.setName('Uchqun');
    bootstrap();
    await createWindow();
    app.on('activate', async () => {
      if (BrowserWindow.getAllWindows().length === 0) {
        await createWindow();
      }
    });
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') {
      app.quit();
    }
  });

  app.on('before-quit', event => {
    if (quitting || !engineManager) {
      return;
    }
    event.preventDefault();
    quitting = true;
    engineManager
      .dispose()
      .catch(() => {})
      .finally(() => app.quit());
  });
}

