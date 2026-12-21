export const IPC = {
  getState: 'app:getState',
  activateLicense: 'plus:activate',
  deactivateLicense: 'plus:deactivate',
  addGGUFModel: 'models:addGGUF',
  addMLXModel: 'models:addMLX',
  removeModel: 'models:remove',
  loadModel: 'engine:load',
  unloadModel: 'engine:unload',
  chat: 'chat:send',
  stopChat: 'chat:stop',
} as const;

export const CHAT_TOKEN_EVENT = 'chat:token';
